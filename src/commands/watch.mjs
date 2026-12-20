import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { connectLive, withTimeout } from '../cdp.mjs';
import { resolveProjectPath } from '../config.mjs';

const MAX_TEXT = 4000;

const USAGE = `Usage: mcp-cdp watch [options]

Attaches once and appends every console message, uncaught exception and
browser log entry to a jsonl file. CDP has no backfill, so start it right
after launching the browser to capture the whole session.

Options:
  --endpoint <url>   CDP endpoint        (default from session file, then config)
  --match <text>     tab url substring   (default from config / opened page url)
  --out <file>       jsonl log           (default <outDir>/console.jsonl)
  --level <l>        all, warn or error  (default all)
  --grep <text>      only write lines containing this text
  --quiet            do not echo to stdout
  --truncate         start the log file empty instead of appending
  --config <file>    path to live.config.mjs
  --help             show this help`;

const parseArgs = (config, argv) => {
    const opts = {
        endpoint: null,
        match: null,
        out: join(config.outDir, 'console.jsonl'),
        level: 'all',
        grep: null,
        quiet: false,
        truncate: false,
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
            case '--out':
                opts.out = resolveProjectPath(argv[++i], config.root);
                break;
            case '--level': {
                const level = argv[++i];

                if (!['all', 'warn', 'error'].includes(level)) {
                    throw new Error('--level expects all, warn or error');
                }

                opts.level = level;
                break;
            }
            case '--grep':
                opts.grep = argv[++i];
                break;
            case '--quiet':
                opts.quiet = true;
                break;
            case '--truncate':
                opts.truncate = true;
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

const formatRemoteObject = (argument) => {
    if (!argument) {
        return '';
    }

    if (argument.value !== undefined) {
        return typeof argument.value === 'string'
            ? argument.value
            : JSON.stringify(argument.value);
    }

    if (argument.unserializableValue !== undefined) {
        return String(argument.unserializableValue);
    }

    if (argument.preview) {
        const preview = argument.preview;
        const fields = (preview.properties ?? []).map(
            (property) => `${property.name}: ${property.value}`,
        );

        return `${preview.description ?? ''} { ${fields.join(', ')} }`;
    }

    return argument.description ?? argument.type ?? '';
};

const formatConsoleEvent = (event) => {
    const text = (event.args ?? []).map(formatRemoteObject).join(' ');

    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text;
};

const groupSeverity = (severity) => {
    if (severity === 'error' || severity === 'assert') {
        return 'error';
    }

    if (severity === 'warning' || severity === 'warn') {
        return 'warn';
    }

    return 'log';
};

export const run = async (config, argv) => {
    const opts = parseArgs(config, argv);

    if (opts.help) {
        console.log(USAGE);
        return;
    }

    mkdirSync(dirname(opts.out), { recursive: true });

    if (opts.truncate) {
        writeFileSync(opts.out, '');
    }

    const { page } = await connectLive({
        config,
        endpoint: opts.endpoint,
        match: opts.match,
    });

    const session = await withTimeout(
        page.context().newCDPSession(page),
        10000,
        'opening a CDP session',
    );

    let stopped = false;
    let written = 0;

    const write = (entry) => {
        if (stopped) {
            return;
        }

        if (opts.level !== 'all') {
            if (opts.level === 'error' && entry.level !== 'error') {
                return;
            }

            if (opts.level === 'warn' && entry.level === 'log') {
                return;
            }
        }

        const line = JSON.stringify(entry);

        if (opts.grep && !line.includes(opts.grep)) {
            return;
        }

        appendFileSync(opts.out, `${line}\n`);
        written++;

        if (!opts.quiet) {
            console.log(
                `[${entry.level}] ${entry.scope ?? ''}${entry.text}`.slice(
                    0,
                    MAX_TEXT,
                ),
            );
        }
    };

    session.on('Runtime.consoleAPICalled', (event) => {
        write({
            at: new Date().toISOString(),
            kind: 'console',
            level: groupSeverity(event.type),
            scope: '',
            text: formatConsoleEvent(event),
        });
    });

    session.on('Runtime.exceptionThrown', (event) => {
        const details = event.exceptionDetails ?? {};
        const description =
            details.exception?.description ??
            details.exception?.value ??
            details.text ??
            'uncaught exception';

        write({
            at: new Date().toISOString(),
            kind: 'exception',
            level: 'error',
            scope: '',
            text: String(description),
            url: details.url ?? null,
            line: details.lineNumber ?? null,
        });
    });

    session.on('Log.entryAdded', (event) => {
        const entry = event.entry ?? {};

        write({
            at: new Date().toISOString(),
            kind: 'log',
            level: groupSeverity(entry.level),
            scope: entry.source ? `${entry.source}:` : '',
            text: entry.text ?? '',
            url: entry.url ?? null,
            line: entry.lineNumber ?? null,
        });
    });

    session.on('Page.frameNavigated', (event) => {
        if (event.frame?.parentId) {
            return;
        }

        write({
            at: new Date().toISOString(),
            kind: 'navigation',
            level: 'log',
            scope: '',
            text: `navigated to ${event.frame?.url ?? ''}`,
        });
    });

    await session.send('Runtime.enable');
    await session.send('Log.enable');
    await session.send('Page.enable');

    console.log(`[live] watching ${page.url()}`);
    console.log(`[live] writing ${opts.out} (level: ${opts.level})`);
    console.log('[live] ctrl+c to stop');

    const shutdown = async () => {
        if (stopped) {
            return;
        }

        stopped = true;

        await session.send('Runtime.disable').catch(() => {});
        await session.send('Log.disable').catch(() => {});
        await session.detach().catch(() => {});

        console.log(
            `\n[live] ${written} entr${written === 1 ? 'y' : 'ies'} written to ${opts.out}`,
        );

        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    page.on('close', () => {
        console.log('[live] page closed, stopping');
        shutdown();
    });
};
