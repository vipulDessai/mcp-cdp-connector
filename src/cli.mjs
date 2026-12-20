import { readFileSync } from 'node:fs';

import { loadConfig } from './config.mjs';

const COMMANDS = ['browser', 'query', 'watch', 'mcp'];

const readPackage = () => {
    try {
        return JSON.parse(
            readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
        );
    } catch {
        return { name: 'mcp-cdp', version: '0.0.0' };
    }
};

const USAGE = `mcp-cdp - CDP live-debug tooling for a running web app

Usage:
  mcp-cdp <command> [options] [--config <file>]

Commands:
  browser   launch Chrome/Edge with this project's CDP port and profile
  query     snapshot, eval, breakpoint locals or screenshot of the live tab
  watch     record console output, exceptions and navigations to jsonl
  mcp       run a stdio MCP server exposing the live session as tools

Global options:
  --config <file>   path to live.config.mjs (default: <cwd>/live.config.mjs)
  --version         print the package version
  --help            show this help

Run "mcp-cdp <command> --help" for command options.

Per-project configuration lives in live.config.mjs in the consuming repo:
  id          profile name and session owner (default: package.json name)
  url         dev server url to open (default: http://localhost:5173)
  debugPort   CDP port (default: 9222)
  match       tab url substring (default: derived from url/session)
  stateDir    session file + dumps dir (default: .live)
  profileDir  user-data-dir override
  chrome      chrome/edge executable override
  bridgeGlobal global name of the live bridge (default: __live)
  gameGlobal  optional app API global to attach live onto (default: __game)
  serve       { command, args } used by "browser --serve" (false to disable)
  legacyProfileDir  one-time profile migration source`;

const extractConfigArg = (args) => {
    let configPath = null;
    const rest = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === '--config') {
            configPath = args[++i];

            if (!configPath) {
                throw new Error('--config expects a file path');
            }

            continue;
        }

        if (arg.startsWith('--config=')) {
            configPath = arg.slice('--config='.length);

            if (!configPath) {
                throw new Error('--config expects a file path');
            }

            continue;
        }

        rest.push(arg);
    }

    return { configPath, rest };
};

export const run = async (argv) => {
    const pkg = readPackage();

    if (argv.includes('--version') || argv.includes('-v')) {
        console.log(pkg.version);
        return;
    }

    const [command, ...commandArgs] = argv;

    if (!command || command === '--help' || command === '-h' || command === 'help') {
        console.log(USAGE);
        return;
    }

    if (!COMMANDS.includes(command)) {
        throw new Error(
            `unknown command "${command}". Run "mcp-cdp --help" for usage.`,
        );
    }

    const { configPath, rest } = extractConfigArg(commandArgs);

    if (command === 'mcp') {
        const { run: runMcp } = await import('./mcp/server.mjs');

        await runMcp({ defaultConfigPath: configPath, argv: rest });
        return;
    }

    const config = await loadConfig({
        root: process.cwd(),
        configPath,
    });

    if (command === 'browser') {
        const { run: runBrowser } = await import('./commands/browser.mjs');

        await runBrowser(config, rest);
        return;
    }

    if (command === 'query') {
        const { run: runQuery } = await import('./commands/query.mjs');

        await runQuery(config, rest);
        return;
    }

    const { run: runWatch } = await import('./commands/watch.mjs');

    await runWatch(config, rest);
};
