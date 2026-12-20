import { spawn } from 'node:child_process';
import {
    cpSync,
    existsSync,
    readdirSync,
    rmSync,
    statSync,
} from 'node:fs';
import { join } from 'node:path';

const CHROME_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(
        process.env.LOCALAPPDATA ?? '',
        'Google\\Chrome\\Application\\chrome.exe',
    ),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

// only these survive a prune and get migrated - the save, the extension and
// its state
const PRESERVED_PATHS = [
    join('Default', 'Local Storage'),
    join('Default', 'Storage'),
    join('Default', 'Extensions'),
    join('Default', 'Local Extension Settings'),
    join('Default', 'Preferences'),
    'Local State',
];

// disposable caches; stopped at the source by launch flags where possible
const PRUNE_PATHS = [
    'Crashpad',
    'BrowserMetrics',
    'GrShaderCache',
    'GPUPersistentCache',
    'ShaderCache',
    'GraphiteDawnCache',
    'component_crx_cache',
    'optimization_guide_model_store',
    'OnDeviceHeadSuggestModel',
    'Safe Browsing',
    'WasmTtsEngine',
    'ActorSafetyLists',
    'CertificateRevocation',
    join('Default', 'Cache'),
    join('Default', 'Code Cache'),
    join('Default', 'GPUCache'),
    join('Default', 'DawnGraphiteCache'),
    join('Default', 'DawnWebGPUCache'),
    join('Default', 'Service Worker'),
    join('Default', 'Shared Dictionary'),
    join('Default', 'Sessions'),
];

// stopped at the source: no component downloads, no ML model fetches, no
// crash reports, no background sync
export const chromeArgs = (port, profile) => [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-breakpad',
    '--disable-domain-reliability',
    '--no-service-autorun',
    '--disable-gpu-shader-disk-cache',
    '--disable-features=Translate,OptimizationHints,OptimizationGuideModelDownloading,OnDeviceHeadSuggest',
];

export const pathSize = (path) => {
    try {
        const stats = statSync(path);

        if (stats.isFile()) {
            return stats.size;
        }

        let total = 0;

        for (const entry of readdirSync(path, { withFileTypes: true })) {
            total += pathSize(join(path, entry.name));
        }

        return total;
    } catch {
        return 0;
    }
};

export const toMb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)}MB`;

export const pruneProfile = (profileDir) => {
    if (!existsSync(profileDir)) {
        return { removed: 0, freed: 0 };
    }

    let removed = 0;
    let freed = 0;

    for (const relativePath of PRUNE_PATHS) {
        const target = join(profileDir, relativePath);

        if (!existsSync(target)) {
            continue;
        }

        freed += pathSize(target);
        rmSync(target, { recursive: true, force: true });
        removed++;
    }

    return { removed, freed };
};

export const migrateLegacyProfile = (profileDir, legacyProfileDir) => {
    if (!legacyProfileDir || !existsSync(legacyProfileDir)) {
        return false;
    }

    // only migrate into a profile that has never been used
    if (existsSync(join(profileDir, 'Default', 'Storage'))) {
        return false;
    }

    let migrated = false;

    for (const relativePath of PRESERVED_PATHS) {
        const source = join(legacyProfileDir, relativePath);

        if (!existsSync(source)) {
            continue;
        }

        try {
            cpSync(source, join(profileDir, relativePath), {
                recursive: true,
                force: true,
            });
            migrated = true;
        } catch (error) {
            console.warn(
                `[live] could not migrate ${relativePath}: ${error.message}`,
            );
        }
    }

    return migrated;
};

export const resolveChrome = (explicit, env = process.env) => {
    if (explicit) {
        if (!existsSync(explicit)) {
            throw new Error(`chrome executable not found: ${explicit}`);
        }

        return explicit;
    }

    const candidates = [env.LIVE_CHROME, ...CHROME_CANDIDATES].filter(Boolean);

    return candidates.find((candidate) => existsSync(candidate)) ?? null;
};

export const startDevServer = (config) => {
    const serve = config.serve ?? {
        command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
        args: ['vite', '--host'],
    };
    const child = spawn(serve.command, serve.args, {
        cwd: config.root,
        detached: true,
        stdio: 'ignore',
        shell: process.platform === 'win32',
    });

    child.unref();

    console.log(
        `[live] started dev server: ${serve.command} ${serve.args.join(' ')}`,
    );
};
