import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    connectLive,
    ensureOutDir,
    stamp,
    waitForBridge,
    withTimeout,
} from '../cdp.mjs';
import { resolveProjectPath } from '../config.mjs';
import { mapOriginalLine } from '../sourcemap.mjs';

const MAX_LOCALS = 60;

const MAX_PAUSES = 200;

const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;

const RESERVED_WORDS = new Set([
    'this',
    'default',
    'class',
    'function',
    'return',
    'new',
    'delete',
    'typeof',
    'instanceof',
    'void',
    'var',
    'let',
    'const',
    'if',
    'else',
    'do',
    'while',
    'for',
    'in',
    'of',
    'switch',
    'case',
    'break',
    'continue',
    'try',
    'catch',
    'finally',
    'throw',
    'yield',
    'await',
    'super',
    'import',
    'export',
]);

const USAGE = `Usage: mcp-cdp query [options]

One-shot reader for the running app: attaches to the browser started by
\`mcp-cdp browser\` and pulls a sanitised snapshot, a single expression,
a screenshot, or the locals at a breakpoint.

Options:
  --endpoint <url>          CDP endpoint        (default from session file, then config)
  --match <text>            tab url substring   (default from config / opened page url)
  --only <a,b,c>            snapshot sections defined by your bridge
  --depth <n>               max serialise depth (default 6)
  --eval "<expr>"           evaluate in the live eval scope
  --break <file>:<line>     pause at a source line, then dump call frame locals
  --break-fn "<expr>"       pause on calls to the function the expression returns
  --when "<expr>"           only capture a pause when this is truthy at that frame
  --eval-on-frame "<expr>"  evaluate this instead of dumping locals
  --skip <n>                ignore the first n pauses           (default 0)
  --screenshot              also write a png of the current frame
  --freeze                  freeze the app loop before reading (bridge.freeze)
  --unfreeze                resume the app loop before reading (bridge.unfreeze)
  --timeout <ms>            how long to wait for a pause        (default 15000)
  --out <dir>               output root         (default <outDir>)
  --label <name>            output file prefix  (default live)
  --json                    print the result json to stdout as well
  --config <file>           path to live.config.mjs
  --help                    show this help

The bridge (\`window.__live\` by default) must expose sanitize, eval and
snapshot; freeze/unfreeze are optional. See the package README.`;

const parseArgs = (config, argv) => {
    const opts = {
        endpoint: null,
        match: null,
        only: [],
        depth: undefined,
        evalExpr: null,
        breakSpec: null,
        breakFn: null,
        when: null,
        evalOnFrame: null,
        skip: 0,
        screenshot: false,
        freeze: false,
        unfreeze: false,
        timeout: 15000,
        out: config.outDir,
        label: 'live',
        json: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case '--endpoint':
                opts.endpoint = argv[++i];
                break;
            case '--match':
                opts.match = argv[++i];
                break;
            case '--only':
                opts.only = argv[++i]
                    .split(',')
                    .map((value) => value.trim())
                    .filter(Boolean);
                break;
            case '--depth':
                opts.depth = Number(argv[++i]);
                break;
            case '--eval':
                opts.evalExpr = argv[++i];
                break;
            case '--break':
                opts.breakSpec = argv[++i];
                break;
            case '--break-fn':
                opts.breakFn = argv[++i];
                break;
            case '--when':
                opts.when = argv[++i];
                break;
            case '--eval-on-frame':
                opts.evalOnFrame = argv[++i];
                break;
            case '--skip':
                opts.skip = Number(argv[++i]);
                break;
            case '--screenshot':
                opts.screenshot = true;
                break;
            case '--freeze':
                opts.freeze = true;
                break;
            case '--unfreeze':
                opts.unfreeze = true;
                break;
            case '--timeout':
                opts.timeout = Number(argv[++i]);
                break;
            case '--out':
                opts.out = resolveProjectPath(argv[++i], config.root);
                break;
            case '--label':
                opts.label = argv[++i];
                break;
            case '--json':
                opts.json = true;
                break;
            case '--help':
            case '-h':
                opts.help = true;
                break;
            default:
                throw new Error(`unknown argument: ${argv[i]}`);
        }
    }

    return opts;
};

/**
 * Parse "<file>:<line>" into a url regex and a zero-based line number.
 */
const parseBreakSpec = (spec) => {
    const separator = spec.lastIndexOf(':');
    const line = Number(spec.slice(separator + 1));
    const file = spec.slice(0, separator);

    if (separator === -1 || !Number.isFinite(line) || line < 1) {
        throw new Error(`--break expects <file>:<line>, got "${spec}"`);
    }

    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return {
        file,
        line,
        urlRegex: escaped,
        source: `${file}:${line}`,
    };
};

const createPauseQueue = () => {
    const pending = [];
    const waiters = [];

    return {
        push: (event) => {
            const waiter = waiters.shift();

            if (waiter) {
                waiter(event);
                return;
            }

            pending.push(event);
        },

        next: (ms) => {
            if (pending.length > 0) {
                return Promise.resolve(pending.shift());
            }

            return withTimeout(
                new Promise((done) => waiters.push(done)),
                ms,
                'waiting for a breakpoint hit',
            );
        },
    };
};

const collectScripts = async (session, urlRegex, timeoutMs) => {
    const pattern = new RegExp(urlRegex, 'i');
    const scripts = [];

    session.on('Debugger.scriptParsed', (event) => scripts.push(event));

    await session.send('Debugger.enable');

    const deadline = Date.now() + timeoutMs;
    const current = () => scripts.filter((item) => pattern.test(item.url));

    while (Date.now() < deadline) {
        if (current().length > 0) {
            return current();
        }

        await new Promise((done) => setTimeout(done, 100));
    }

    throw new Error(
        `no loaded script matches ${urlRegex} - is the file part of the running app?`,
    );
};

const setSourceBreakpoint = async (session, spec, timeoutMs) => {
    const scripts = await collectScripts(session, spec.urlRegex, timeoutMs);

    for (const script of scripts) {
        const { scriptSource } = await session.send(
            'Debugger.getScriptSource',
            {
                scriptId: script.scriptId,
            },
        );

        const mapped = mapOriginalLine(scriptSource, spec.file, spec.line);

        if (!mapped) {
            continue;
        }

        const result = await session.send('Debugger.setBreakpoint', {
            location: {
                scriptId: script.scriptId,
                lineNumber: mapped.generatedLine,
                columnNumber: 0,
            },
        });

        const lines = scriptSource.split('\n');
        const text = (lines[mapped.generatedLine] ?? '').trim();

        return {
            breakpointId: result.breakpointId,
            at: `${spec.source} -> ${script.url}:${mapped.generatedLine + 1}`,
            text,
        };
    }

    // no source map: last resort, break on the raw line in the served file
    const result = await session.send('Debugger.setBreakpointByUrl', {
        urlRegex: spec.urlRegex,
        lineNumber: spec.line - 1,
        columnNumber: 0,
    });

    return {
        breakpointId: result.breakpointId,
        at: `${spec.source} (could not map the line, used the served line directly)`,
        text: '',
    };
};

const bridgeReference = (globalName) =>
    `globalThis[${JSON.stringify(globalName)}]`;

const readFrameLocals = async (session, frame, globalName) => {
    const scope =
        frame.scopeChain.find((item) => item.type === 'local') ??
        frame.scopeChain[0];

    if (!scope?.object?.objectId) {
        return { '[error]': 'no local scope on this frame' };
    }

    const properties = await session.send('Runtime.getProperties', {
        objectId: scope.object.objectId,
        ownProperties: true,
        generatePreview: false,
    });

    const names = properties.result
        .map((property) => property.name)
        .filter(
            (name) =>
                IDENTIFIER_PATTERN.test(name) && !RESERVED_WORDS.has(name),
        )
        .slice(0, MAX_LOCALS);

    if (names.length === 0) {
        return {};
    }

    const bridge = bridgeReference(globalName);
    const fields = names.map((name) => `${name}: ${name}`).join(', ');
    const expression = `${bridge}.sanitize({ ${fields} })`;

    try {
        const result = await session.send('Debugger.evaluateOnCallFrame', {
            callFrameId: frame.callFrameId,
            expression,
            returnByValue: true,
            silent: true,
        });

        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.text);
        }

        return result.result.value ?? {};
    } catch {
        // a name that cannot be read in one object literal - fall back to
        // reading them one at a time so a single bad binding cannot hide the
        // rest of the frame
        const out = {};

        for (const name of names) {
            const single = await session.send('Debugger.evaluateOnCallFrame', {
                callFrameId: frame.callFrameId,
                expression: `${bridge}.sanitize(${name})`,
                returnByValue: true,
                silent: true,
            });

            // a const/let that the paused line has not reached yet is in the
            // temporal dead zone; Chrome throws instead of returning it
            if (single.exceptionDetails) {
                out[name] = '[not initialized]';
                continue;
            }

            out[name] = single.result?.value ?? single.result?.description;
        }

        return out;
    }
};

const evaluateOnFrame = async (session, frame, expression) => {
    const result = await session.send('Debugger.evaluateOnCallFrame', {
        callFrameId: frame.callFrameId,
        expression,
        returnByValue: true,
        silent: true,
    });

    if (result.exceptionDetails) {
        return `[throws: ${result.exceptionDetails.text}]`;
    }

    return result.result.value;
};

const capturePause = async (page, opts, config, log = console.log) => {
    const context = page.context();
    const session = await context.newCDPSession(page);
    const queue = createPauseQueue();
    const scriptUrls = new Map();
    const globalName = config.bridgeGlobal ?? '__live';

    session.on('Debugger.scriptParsed', (event) => {
        scriptUrls.set(event.scriptId, event.url);
    });

    session.on('Debugger.paused', (event) => queue.push(event));

    let breakpointId = null;
    let paused = false;

    try {
        if (opts.breakSpec) {
            const spec = parseBreakSpec(opts.breakSpec);
            const breakpoint = await setSourceBreakpoint(
                session,
                spec,
                opts.timeout,
            );

            breakpointId = breakpoint.breakpointId;

            log(`[live] breakpoint ${breakpoint.at}`);

            if (breakpoint.text) {
                log(`[live]   ${breakpoint.text}`);
            }
        } else {
            await session.send('Debugger.enable');

            const handle = await session.send('Runtime.evaluate', {
                expression: `${bridgeReference(globalName)}.eval(${JSON.stringify(opts.breakFn)})`,
                returnByValue: false,
                silent: true,
            });

            if (!handle.result?.objectId) {
                throw new Error(
                    `--break-fn expression did not return a function: ${opts.breakFn}`,
                );
            }

            await session.send('Debugger.setBreakpointOnFunctionCall', {
                objectId: handle.result.objectId,
            });
        }

        log('[live] waiting for a pause...');

        let skipped = 0;

        for (let attempt = 0; attempt < MAX_PAUSES; attempt++) {
            const event = await queue.next(opts.timeout);
            const frame = event.callFrames[0];

            paused = true;

            if (opts.when) {
                const condition = await evaluateOnFrame(
                    session,
                    frame,
                    opts.when,
                );

                if (!condition) {
                    paused = false;
                    await session.send('Debugger.resume');
                    continue;
                }
            }

            if (skipped < opts.skip) {
                skipped++;
                paused = false;
                await session.send('Debugger.resume');
                continue;
            }

            const frameUrl =
                frame.url || scriptUrls.get(frame.location.scriptId) || '';

            const payload = {
                reason: event.reason,
                at: {
                    functionName: frame.functionName || '(anonymous)',
                    url: frameUrl,
                    line: frame.location.lineNumber + 1,
                    column: frame.location.columnNumber + 1,
                },
                callStack: event.callFrames.slice(1, 6).map((item) => ({
                    functionName: item.functionName || '(anonymous)',
                    url:
                        item.url ||
                        scriptUrls.get(item.location.scriptId) ||
                        '',
                    line: item.location.lineNumber + 1,
                })),
            };

            if (opts.evalOnFrame) {
                payload.result = await evaluateOnFrame(
                    session,
                    frame,
                    opts.evalOnFrame,
                );
            } else {
                payload.locals = await readFrameLocals(
                    session,
                    frame,
                    globalName,
                );
            }

            paused = false;
            await session.send('Debugger.resume');

            return payload;
        }

        throw new Error(`gave up after ${MAX_PAUSES} pauses without a match`);
    } finally {
        if (paused) {
            await session.send('Debugger.resume').catch(() => {});
        }

        if (breakpointId) {
            await session
                .send('Debugger.removeBreakpoint', { breakpointId })
                .catch(() => {});
        }

        await session.send('Debugger.disable').catch(() => {});
        await session.detach().catch(() => {});
    }
};

export const runEval = (page, expression, config) =>
    page.evaluate(
        ({ expr, globalName }) => {
            const bridge = globalThis[globalName];

            return bridge.sanitize(bridge.eval(expr));
        },
        { expr: expression, globalName: config.bridgeGlobal ?? '__live' },
    );

const callOptionalMethod = async (page, method, config) => {
    const called = await page.evaluate(
        ({ globalName, gameGlobal, methodName }) => {
            const bridge = globalThis[globalName];

            if (typeof bridge?.[methodName] === 'function') {
                bridge[methodName]();
                return true;
            }

            const game = gameGlobal ? globalThis[gameGlobal] : null;

            if (typeof game?.[methodName] === 'function') {
                game[methodName]();
                return true;
            }

            return false;
        },
        {
            globalName: config.bridgeGlobal ?? '__live',
            gameGlobal: config.gameGlobal,
            methodName: method,
        },
    );

    if (!called) {
        console.log(
            `[live] warning: no ${method}() on the bridge or app global`,
        );
    }

    return called;
};

export const openLivePage = async (
    config,
    { endpoint = null, match = null, timeoutMs = 30000 } = {},
) => {
    const { page } = await connectLive({ config, endpoint, match });

    await waitForBridge(page, config, timeoutMs);

    return page;
};

export const readSnapshot = (page, config, { only = [], depth } = {}) =>
    page.evaluate(
        ({ snapshotOptions, globalName }) =>
            globalThis[globalName].snapshot(snapshotOptions),
        {
            snapshotOptions: { only, maxDepth: depth },
            globalName: config.bridgeGlobal ?? '__live',
        },
    );

export const capturePauseOnPage = (page, config, opts = {}) =>
    capturePause(
        page,
        {
            breakSpec: null,
            breakFn: null,
            when: null,
            evalOnFrame: null,
            skip: 0,
            timeout: 15000,
            ...opts,
        },
        config,
        () => {},
    );

export const writeScreenshot = async (page, outDir, label = 'live') => {
    const dir = ensureOutDir(outDir);
    const pngPath = join(dir, `${label}-${stamp()}.png`);

    await page.screenshot({ path: pngPath });

    return pngPath;
};

const summarize = (payload) => {
    if (!payload || typeof payload !== 'object') {
        return String(payload);
    }

    const record = payload;

    if (record.locals) {
        return `${record.at?.functionName} @ ${record.at?.url}:${record.at?.line} - ${
            Object.keys(record.locals).length
        } locals`;
    }

    if ('result' in record) {
        return `result: ${JSON.stringify(record.result)?.slice(0, 200)}`;
    }

    const keys = Object.keys(record);

    return keys.length > 0 ? `sections: ${keys.join(', ')}` : '';
};

export const run = async (config, argv) => {
    const opts = parseArgs(config, argv);

    if (opts.help) {
        console.log(USAGE);
        return;
    }

    const { page } = await connectLive({
        config,
        endpoint: opts.endpoint,
        match: opts.match,
    });

    await waitForBridge(page, config);

    if (opts.freeze) {
        await callOptionalMethod(page, 'freeze', config);
        console.log('[live] frozen');
    }

    if (opts.unfreeze) {
        await callOptionalMethod(page, 'unfreeze', config);
        console.log('[live] unfrozen');
    }

    let payload;

    if (opts.breakSpec || opts.breakFn) {
        payload = await capturePause(page, opts, config, console.log);
    } else if (opts.evalExpr) {
        payload = { result: await runEval(page, opts.evalExpr, config) };
    } else {
        payload = await readSnapshot(page, config, {
            only: opts.only,
            depth: opts.depth,
        });
    }

    const outDir = ensureOutDir(opts.out);
    const base = join(outDir, `${opts.label}-${stamp()}`);

    writeFileSync(`${base}.json`, JSON.stringify(payload, null, 2));

    console.log(`[live] wrote ${base}.json`);

    if (opts.screenshot) {
        const pngPath = `${base}.png`;

        await page.screenshot({ path: pngPath });

        console.log(`[live] wrote ${pngPath}`);
    }

    if (opts.json) {
        console.log(JSON.stringify(payload, null, 2));
    } else {
        const summary = summarize(payload);

        if (summary) {
            console.log(`[live] ${summary}`);
        }
    }

    // deliberately not closing the browser: this is a CDP passenger on your
    // playing session, and closing it would terminate your app. exit hard so
    // the Playwright connection does not keep this process alive
    process.exit(0);
};
