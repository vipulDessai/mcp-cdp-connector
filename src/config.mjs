import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Project config lookup order. The file lives in the consuming repo, not in
// this package, and is evaluated once per CLI invocation.
const CONFIG_FILENAMES = [
    'live.config.mjs',
    'live.config.js',
    'live.config.cjs',
];

const DEFAULT_URL = 'http://localhost:5173';

const DEFAULT_DEBUG_PORT = 9222;

const sanitizeId = (value) =>
    String(value)
        .toLowerCase()
        .replace(/^@[^/]+\//, '')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'app';

const readPackageName = (root) => {
    try {
        const raw = JSON.parse(
            readFileSync(join(root, 'package.json'), 'utf8'),
        );

        return typeof raw.name === 'string' && raw.name.length > 0
            ? raw.name
            : null;
    } catch {
        return null;
    }
};

const expandHome = (value) => {
    if (value === '~') {
        return homedir();
    }

    if (value.startsWith('~/') || value.startsWith('~\\')) {
        return join(homedir(), value.slice(2));
    }

    return value;
};

export const resolveProjectPath = (value, root) =>
    isAbsolute(expandHome(String(value)))
        ? resolve(expandHome(String(value)))
        : resolve(root, expandHome(String(value)));

export const deriveMatch = (url) => {
    try {
        const parsed = new URL(url);

        return parsed.port || parsed.host;
    } catch {
        return url;
    }
};

export const defaultProfileDir = (id, env = process.env) =>
    process.platform === 'win32'
        ? join(env.LOCALAPPDATA ?? tmpdir(), `${id}-live`)
        : join(homedir(), '.cache', `${id}-live`);

export const findConfigFile = (root) => {
    for (const filename of CONFIG_FILENAMES) {
        const candidate = join(root, filename);

        if (existsSync(candidate)) {
            return candidate;
        }
    }

    return null;
};

const defaultServe = () =>
    process.platform === 'win32'
        ? { command: 'npx.cmd', args: ['vite', '--host'] }
        : { command: 'npx', args: ['vite', '--host'] };

const normalizeServe = (raw) => {
    if (raw === false || raw === null) {
        return null;
    }

    if (typeof raw === 'object' && raw !== null) {
        return {
            command: raw.command ?? defaultServe().command,
            args: Array.isArray(raw.args) ? raw.args : ['vite', '--host'],
        };
    }

    return defaultServe();
};

const readEndpointFileRaw = (file) => {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
};

export const readEndpointFile = (config) => readEndpointFileRaw(config.endpointFile);

const readConfigModule = async (filePath, { root, env }) => {
    const mod = await import(pathToFileURL(filePath).href);
    const raw = mod.default ?? {};

    return typeof raw === 'function' ? await raw({ root, env }) : raw;
};

/**
 * Load and finalise the project live config.
 *
 * Precedence: package defaults < live.config.* < LIVE_* env vars. CLI flags
 * are applied by each command afterwards.
 *
 * @param {{ root?: string, configPath?: string | null, env?: NodeJS.ProcessEnv }} options
 */
export const loadConfig = async ({
    root = process.cwd(),
    configPath = null,
    env = process.env,
} = {}) => {
    const resolvedRoot = resolve(root);
    const filePath = configPath
        ? resolveProjectPath(configPath, resolvedRoot)
        : env.LIVE_CONFIG
          ? resolveProjectPath(env.LIVE_CONFIG, resolvedRoot)
          : findConfigFile(resolvedRoot);

    if (configPath && !existsSync(filePath)) {
        throw new Error(`config file not found: ${filePath}`);
    }

    const fileConfig = filePath
        ? await readConfigModule(filePath, { root: resolvedRoot, env })
        : {};

    const raw = { ...fileConfig };

    if (env.LIVE_ID) raw.id = env.LIVE_ID;
    if (env.LIVE_URL) raw.url = env.LIVE_URL;
    if (env.LIVE_DEBUG_PORT) raw.debugPort = Number(env.LIVE_DEBUG_PORT);
    if (env.LIVE_PROFILE) raw.profileDir = env.LIVE_PROFILE;
    if (env.LIVE_CHROME) raw.chrome = env.LIVE_CHROME;
    if (env.LIVE_ENDPOINT) raw.endpoint = env.LIVE_ENDPOINT;
    if (env.LIVE_MATCH) raw.match = env.LIVE_MATCH;
    if (env.LIVE_STATE_DIR) raw.stateDir = env.LIVE_STATE_DIR;

    const packageName = readPackageName(resolvedRoot);
    const id = sanitizeId(raw.id ?? packageName ?? basename(resolvedRoot));
    const url = typeof raw.url === 'string' ? raw.url : DEFAULT_URL;
    const debugPort = Number.isFinite(Number(raw.debugPort))
        ? Number(raw.debugPort)
        : DEFAULT_DEBUG_PORT;
    const stateDir = resolveProjectPath(raw.stateDir ?? '.live', resolvedRoot);
    const explicitEndpoint =
        typeof raw.endpoint === 'string' && raw.endpoint.length > 0
            ? raw.endpoint.replace(/\/+$/, '')
            : null;
    const explicitMatch =
        typeof raw.match === 'string' && raw.match.length > 0
            ? raw.match
            : null;
    const profileDir = raw.profileDir
        ? resolveProjectPath(raw.profileDir, resolvedRoot)
        : defaultProfileDir(id, env);
    const legacyProfileDir = raw.legacyProfileDir
        ? resolveProjectPath(raw.legacyProfileDir, resolvedRoot)
        : null;

    return {
        root: resolvedRoot,
        configFile: filePath,
        id,
        url,
        debugPort,
        profileDir,
        legacyProfileDir,
        chrome: raw.chrome ?? null,
        stateDir,
        endpointFile: raw.endpointFile
            ? resolveProjectPath(raw.endpointFile, resolvedRoot)
            : join(stateDir, '.cdp.json'),
        outDir: raw.outDir
            ? resolveProjectPath(raw.outDir, resolvedRoot)
            : join(stateDir, 'out'),
        match: explicitMatch ?? deriveMatch(url),
        endpoint: explicitEndpoint,
        bridgeGlobal:
            typeof raw.bridgeGlobal === 'string' && raw.bridgeGlobal
                ? raw.bridgeGlobal
                : '__live',
        gameGlobal:
            raw.gameGlobal === false || raw.gameGlobal === null
                ? null
                : typeof raw.gameGlobal === 'string' && raw.gameGlobal
                  ? raw.gameGlobal
                  : '__game',
        serve: normalizeServe(raw.serve),
        explicit: {
            endpoint: explicitEndpoint !== null,
            match: explicitMatch !== null,
        },
    };
};
