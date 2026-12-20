import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { connectLive, resolveEndpoint, resolveMatch, waitForCdp } from '../cdp.mjs';
import { loadConfig } from '../config.mjs';
import {
    capturePauseOnPage,
    openLivePage,
    readSnapshot,
    runEval,
    writeScreenshot,
} from '../commands/query.mjs';

const BRIDGE_GLOBALS = ['__live', '__game', '__vfx'];

const USAGE = `Usage: mcp-cdp mcp [options]

Starts a stdio MCP server exposing the live CDP session as tools:
  live_status, live_snapshot, live_eval, live_screenshot,
  live_breakpoint, live_console_tail

Every tool accepts an optional projectRoot (or config path) so one
registration can serve multiple repos. The project is resolved from its
live.config.mjs; the browser session still has to be started with
"mcp-cdp browser" (or npm run live).

Options:
  --config <file>   default config file when a tool omits projectRoot
  --help            show this help`;

const connections = new Map();

const getConnection = async (config, endpoint = null, match = null) => {
    const resolvedEndpoint = resolveEndpoint(config, endpoint);
    const resolvedMatch = resolveMatch(config, match);
    const key = `${config.root}|${resolvedEndpoint}|${resolvedMatch}`;
    const cached = connections.get(key);

    if (cached && cached.browser.isConnected() && !cached.page.isClosed()) {
        return cached;
    }

    const connection = await connectLive({
        config,
        endpoint: resolvedEndpoint,
        match: resolvedMatch,
    });

    connections.set(key, connection);

    return connection;
};

const resolveConfig = async (args, defaultConfigPath) => {
    const root = args?.projectRoot
        ? resolve(process.cwd(), args.projectRoot)
        : process.cwd();

    if (args?.config) {
        return loadConfig({
            root,
            configPath: resolve(process.cwd(), args.config),
        });
    }

    if (defaultConfigPath) {
        return loadConfig({
            root,
            configPath: resolve(process.cwd(), defaultConfigPath),
        });
    }

    return loadConfig({ root });
};

const textResult = (value) => ({
    content: [
        {
            type: 'text',
            text:
                typeof value === 'string'
                    ? value
                    : JSON.stringify(value, null, 2),
        },
    ],
});

const safe = (handler) => async (args) => {
    try {
        return textResult(await handler(args ?? {}));
    } catch (error) {
        return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
        };
    }
};

const projectShape = {
    projectRoot: z
        .string()
        .optional()
        .describe(
            'Path to the project root containing live.config.mjs (default: server cwd)',
        ),
    config: z
        .string()
        .optional()
        .describe('Explicit path to live.config.mjs'),
};

export const getLiveStatus = async (config) => {
    const endpoint = resolveEndpoint(config);
    const status = {
        project: {
            id: config.id,
            url: config.url,
            debugPort: config.debugPort,
            match: resolveMatch(config),
            profileDir: config.profileDir,
            stateDir: config.stateDir,
            configFile: config.configFile,
        },
        endpoint,
        reachable: false,
        browser: null,
        page: null,
        bridges: null,
        anyBridge: false,
    };

    let version;

    try {
        version = await waitForCdp(endpoint, 500);
    } catch {
        status.error = `no CDP endpoint answering on ${endpoint} - run "mcp-cdp browser" (or npm run live) first`;
        return status;
    }

    status.reachable = true;
    status.browser = {
        name: version.Browser ?? null,
        userAgent: version['User-Agent'] ?? null,
    };

    let connection;

    try {
        connection = await getConnection(config);
    } catch (error) {
        status.error = error.message;
        return status;
    }

    status.page = { url: connection.page.url(), match: resolveMatch(config) };

    try {
        const bridges = await connection.page.evaluate((names) => {
            const readValue = (name) => {
                const value = globalThis[name];

                if (!value) {
                    return { present: false };
                }

                const methods =
                    typeof value === 'object'
                        ? Object.keys(value).filter(
                              (key) => typeof value[key] === 'function',
                          )
                        : [];

                return {
                    present: true,
                    isBridge: value.__liveBridge === true,
                    hasBridgeAlias: Boolean(value.live?.__liveBridge),
                    methods: methods.slice(0, 40),
                };
            };

            return Object.fromEntries(names.map((name) => [name, readValue(name)]));
        }, BRIDGE_GLOBALS);

        status.bridges = bridges;
        status.anyBridge = Object.values(bridges).some(
            (bridge) => bridge.isBridge || bridge.hasBridgeAlias,
        );
    } catch (error) {
        status.error = `could not inspect page globals: ${error.message}`;
    }

    return status;
};

const readConsoleTail = (config, { lines = 50, level = 'all', grep = null } = {}) => {
    const file = join(config.outDir, 'console.jsonl');

    if (!existsSync(file)) {
        return {
            path: file,
            exists: false,
            total: 0,
            entries: [],
            hint: 'start "mcp-cdp watch" in the project to record console output',
        };
    }

    const entries = [];

    for (const raw of readFileSync(file, 'utf8').split('\n')) {
        if (!raw.trim()) {
            continue;
        }

        try {
            entries.push(JSON.parse(raw));
        } catch {
            // ignore a partial line while watch is writing
        }
    }

    const filtered = entries.filter((entry) => {
        if (level === 'error' && entry.level !== 'error') {
            return false;
        }

        if (level === 'warn' && entry.level === 'log') {
            return false;
        }

        if (grep && !JSON.stringify(entry).includes(grep)) {
            return false;
        }

        return true;
    });

    return {
        path: file,
        exists: true,
        total: entries.length,
        entries: filtered.slice(-lines),
    };
};

const readPackageVersion = () => {
    try {
        return JSON.parse(
            readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
        ).version;
    } catch {
        return '0.0.0';
    }
};

export const createMcpServer = ({ defaultConfigPath = null } = {}) => {
    const server = new McpServer({
        name: 'mcp-cdp-connector',
        version: readPackageVersion(),
    });

    server.registerTool(
        'live_status',
        {
            title: 'Live CDP status',
            description:
                'Check whether the project live CDP session is reachable, which tab matched, and whether the app bridge globals (__live, __game, __vfx) are present. Use projectRoot to target another repo.',
            inputSchema: { ...projectShape },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);

            return getLiveStatus(config);
        }),
    );

    server.registerTool(
        'live_snapshot',
        {
            title: 'Live state snapshot',
            description:
                'Read a sanitized snapshot from the running app through window.__live.snapshot(). Optionally restrict to named sections and set depth.',
            inputSchema: {
                ...projectShape,
                only: z
                    .array(z.string())
                    .optional()
                    .describe('Snapshot section names to include'),
                depth: z
                    .number()
                    .int()
                    .min(1)
                    .max(20)
                    .optional()
                    .describe('Maximum serialization depth'),
            },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);
            const page = await openLivePage(config);

            return readSnapshot(page, config, {
                only: args.only ?? [],
                depth: args.depth,
            });
        }),
    );

    server.registerTool(
        'live_eval',
        {
            title: 'Evaluate in live scope',
            description:
                'Evaluate a single JavaScript expression in the running app with the bridge evalScope bindings in scope, returning the sanitized result.',
            inputSchema: {
                ...projectShape,
                expression: z
                    .string()
                    .min(1)
                    .describe('Single JavaScript expression, e.g. "enemies.length"'),
            },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);
            const page = await openLivePage(config);
            const result = await runEval(page, args.expression, config);

            return { result };
        }),
    );

    server.registerTool(
        'live_screenshot',
        {
            title: 'Live page screenshot',
            description:
                'Capture a PNG of the matched live tab into the project out directory and return its path.',
            inputSchema: {
                ...projectShape,
                label: z
                    .string()
                    .optional()
                    .describe('Output file prefix (default: live)'),
            },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);
            const page = await openLivePage(config);
            const path = await writeScreenshot(
                page,
                config.outDir,
                args.label ?? 'live',
            );

            return { path, url: page.url() };
        }),
    );

    server.registerTool(
        'live_breakpoint',
        {
            title: 'Live breakpoint locals',
            description:
                'Pause the running app at an original source file:line (Vite sourcemaps), dump call-frame locals or evaluate an expression on the frame, then resume. The debugger is always resumed.',
            inputSchema: {
                ...projectShape,
                file: z
                    .string()
                    .min(1)
                    .describe('Original source file or suffix, e.g. src/player.ts'),
                line: z.number().int().min(1).describe('1-based original line'),
                when: z
                    .string()
                    .optional()
                    .describe('Only capture when this frame expression is truthy'),
                evalOnFrame: z
                    .string()
                    .optional()
                    .describe('Evaluate this on the paused frame instead of dumping locals'),
                skip: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('Ignore the first N pauses (default 0)'),
                timeout: z
                    .number()
                    .int()
                    .min(100)
                    .max(120000)
                    .optional()
                    .describe('Wait timeout in ms (default 15000)'),
            },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);
            const page = await openLivePage(config);

            return capturePauseOnPage(page, config, {
                breakSpec: `${args.file}:${args.line}`,
                when: args.when ?? null,
                evalOnFrame: args.evalOnFrame ?? null,
                skip: args.skip ?? 0,
                timeout: args.timeout ?? 15000,
            });
        }),
    );

    server.registerTool(
        'live_console_tail',
        {
            title: 'Live console tail',
            description:
                'Read recent entries from the project console.jsonl recorded by "mcp-cdp watch".',
            inputSchema: {
                ...projectShape,
                lines: z
                    .number()
                    .int()
                    .min(1)
                    .max(500)
                    .optional()
                    .describe('Number of trailing entries (default 50)'),
                level: z
                    .enum(['all', 'warn', 'error'])
                    .optional()
                    .describe('Minimum severity filter (default all)'),
                grep: z
                    .string()
                    .optional()
                    .describe('Only entries whose JSON contains this text'),
            },
        },
        safe(async (args) => {
            const config = await resolveConfig(args, defaultConfigPath);

            return readConsoleTail(config, {
                lines: args.lines ?? 50,
                level: args.level ?? 'all',
                grep: args.grep ?? null,
            });
        }),
    );

    return server;
};

export const run = async ({ defaultConfigPath = null, argv = [] } = {}) => {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log(USAGE);
        return;
    }

    const server = createMcpServer({ defaultConfigPath });
    const transport = new StdioServerTransport();

    await server.connect(transport);
    console.error('[mcp-cdp] stdio MCP server ready');
};
