import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

import {
    chromeArgs,
    migrateLegacyProfile,
    pathSize,
    pruneProfile,
    resolveChrome,
    startDevServer,
    toMb,
} from '../chrome.mjs';
import {
    isServerUp,
    waitForCdp,
    writeEndpointFile,
} from '../cdp.mjs';
import { readEndpointFile, resolveProjectPath } from '../config.mjs';

const USAGE = `Usage: mcp-cdp browser [options]

Launches real Chrome/Edge with a CDP port open, using this project's own
profile and endpoint file, then prints the session details.

Options:
  --url <url>        page to open             (default from live.config.mjs)
  --port <n>         remote debugging port    (default from live.config.mjs)
  --profile <dir>    user-data-dir            (default %LOCALAPPDATA%/<id>-live)
  --chrome <path>    chrome/edge executable
  --serve            start the dev server if --url is not answering
  --fresh            wipe the profile before launching
  --clean            prune disposable caches and exit
  --headless         run without a window (self-testing the tooling only)
  --config <file>    path to live.config.mjs
  --help             show this help

Notes:
  - Chrome 136+ ignores --remote-debugging-port on the default profile, so
    this always launches with its own --user-data-dir.
  - The profile lives outside the repo; each project gets its own profile and
    port so two projects can run side by side.`;

export const parseBrowserArgs = (config, argv) => {
    const opts = {
        url: config.url,
        port: config.debugPort,
        profile: config.profileDir,
        chrome: config.chrome,
        serve: false,
        fresh: false,
        clean: false,
        headless: false,
    };

    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case '--url':
                opts.url = argv[++i];
                break;
            case '--port': {
                const port = Number(argv[++i]);

                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    throw new Error('--port expects an integer between 1 and 65535');
                }

                opts.port = port;
                break;
            }
            case '--profile':
                opts.profile = resolveProjectPath(argv[++i], config.root);
                break;
            case '--chrome':
                opts.chrome = resolveProjectPath(argv[++i], config.root);
                break;
            case '--serve':
                opts.serve = true;
                break;
            case '--fresh':
                opts.fresh = true;
                break;
            case '--clean':
                opts.clean = true;
                break;
            case '--headless':
                opts.headless = true;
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

const isSameProjectSession = (recorded, config, opts) => {
    if (!recorded) {
        return false;
    }

    if (recorded.id === config.id) {
        return true;
    }

    // older session files predate the id field; fall back to the profile path
    return (
        !recorded.id &&
        typeof recorded.profile === 'string' &&
        resolve(recorded.profile) === resolve(opts.profile)
    );
};

export const runPageServer = async (opts, config) => {
    if (await isServerUp(opts.url)) {
        return;
    }

    if (!opts.serve) {
        console.log(
            `[live] warning: ${opts.url} is not answering - start your dev server or pass --serve`,
        );
        return;
    }

    if (!config.serve) {
        console.log(
            '[live] warning: --serve was passed but serve is disabled in live.config.mjs',
        );
        return;
    }

    startDevServer(config);

    const deadline = Date.now() + 30000;

    while (Date.now() < deadline && !(await isServerUp(opts.url))) {
        await new Promise((done) => setTimeout(done, 500));
    }

    if (!(await isServerUp(opts.url))) {
        console.log(
            `[live] warning: dev server still not answering on ${opts.url} after 30s`,
        );
    }
};

export const run = async (config, argv) => {
    const opts = parseBrowserArgs(config, argv);

    if (opts.help) {
        console.log(USAGE);
        return;
    }

    const endpoint = `http://127.0.0.1:${opts.port}`;
    const existing = await waitForCdp(endpoint, 300).catch(() => null);

    if (existing) {
        const recorded = readEndpointFile(config);

        if (!isSameProjectSession(recorded, config, opts)) {
            const owner = recorded?.id ?? 'an untracked browser';

            throw new Error(
                `port ${opts.port} already has a CDP endpoint (${endpoint}) owned by ${owner}, not ${config.id}. ` +
                    'Pick a different debugPort in live.config.mjs or pass --port <n>.',
            );
        }

        writeEndpointFile(config, {
            id: config.id,
            endpoint,
            url: opts.url,
            profile: opts.profile,
            reused: true,
            attachedAt: new Date().toISOString(),
        });

        console.log(`[live] reusing browser already open on ${endpoint}`);
        console.log(`[live] ${existing.Browser} ${existing['User-Agent']}`);

        if (opts.clean) {
            console.log(
                '[live] profile is in use by that browser - close it before --clean',
            );
        }

        return;
    }

    if (opts.clean) {
        const { removed, freed } = pruneProfile(opts.profile);

        console.log(
            `[live] pruned ${removed} cache dir(s), freed ${toMb(freed)} in ${opts.profile}`,
        );
        console.log(`[live] profile size now ${toMb(pathSize(opts.profile))}`);

        return;
    }

    if (opts.fresh && existsSync(opts.profile)) {
        rmSync(opts.profile, { recursive: true, force: true });
        console.log(`[live] wiped profile ${opts.profile}`);
    }

    mkdirSync(opts.profile, { recursive: true });

    if (
        !opts.fresh &&
        migrateLegacyProfile(opts.profile, config.legacyProfileDir)
    ) {
        console.log(
            `[live] migrated save + extension state from ${config.legacyProfileDir}`,
        );
    }

    // the browser is not running past this point, so the caches are free to reap
    const { removed, freed } = pruneProfile(opts.profile);

    if (removed > 0) {
        console.log(
            `[live] pruned ${removed} cache dir(s), freed ${toMb(freed)}`,
        );
    }

    await runPageServer(opts, config);

    const chrome = resolveChrome(opts.chrome);

    if (!chrome) {
        throw new Error(
            'no Chrome/Edge executable found - pass --chrome <path> or set LIVE_CHROME',
        );
    }

    const extraArgs = opts.headless
        ? ['--headless=new', '--enable-unsafe-swiftshader']
        : [];

    const child = spawn(
        chrome,
        [...chromeArgs(opts.port, opts.profile), ...extraArgs, opts.url],
        { detached: true, stdio: 'ignore' },
    );

    let exitCode = null;

    child.once('exit', (code) => {
        exitCode = code;
    });
    child.once('error', (error) => {
        exitCode = error.message;
    });
    child.unref();

    let version;

    try {
        version = await waitForCdp(endpoint);
    } catch (error) {
        if (exitCode !== null) {
            throw new Error(
                `browser exited (${exitCode}) before CDP came up on ${endpoint} - profile ${opts.profile} is probably already open in another browser window`,
            );
        }

        throw new Error(
            `browser did not expose CDP on ${endpoint} - profile ${opts.profile} may already be open in another browser window, or another process owns port ${opts.port} (${error.message})`,
        );
    }

    writeEndpointFile(config, {
        id: config.id,
        endpoint,
        url: opts.url,
        profile: opts.profile,
        chrome,
        pid: child.pid,
        launchedAt: new Date().toISOString(),
    });

    console.log(`[live] ${version.Browser}`);
    console.log(`[live] project  ${config.id}`);
    console.log(`[live] endpoint ${endpoint}`);
    console.log(`[live] profile  ${opts.profile}`);
    console.log(`[live] page     ${opts.url}`);
    console.log('');
    console.log(
        '[live] play. when something breaks, leave the app paused and run:',
    );
    console.log('         mcp-cdp query --screenshot');
    console.log(
        '[live] install browser extensions once from the Web Store in this window; they persist in the profile',
    );
};
