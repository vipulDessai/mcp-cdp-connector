import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
    deriveMatch,
    findConfigFile,
    loadConfig,
} from '../src/config.mjs';

const makeRoot = () => mkdtempSync(join(tmpdir(), 'mcp-cdp-config-'));

test('derives a project id and paths from package.json defaults', async () => {
    const root = makeRoot();

    try {
        writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({ name: '@me/My Game' }),
        );

        const config = await loadConfig({ root, env: {} });

        assert.equal(config.id, 'my-game');
        assert.equal(config.url, 'http://localhost:5173');
        assert.equal(config.debugPort, 9222);
        assert.equal(config.match, '5173');
        assert.equal(config.stateDir, join(root, '.live'));
        assert.equal(config.endpointFile, join(root, '.live', '.cdp.json'));
        assert.equal(config.outDir, join(root, '.live', 'out'));
        assert.match(config.profileDir, /my-game-live$/);
        assert.equal(config.bridgeGlobal, '__live');
        assert.equal(config.gameGlobal, '__game');
        assert.equal(config.configFile, null);
        assert.equal(config.explicit.match, false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('loads live.config.mjs and applies env overrides', async () => {
    const root = makeRoot();

    try {
        writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({ name: 'ignored-name' }),
        );
        writeFileSync(
            join(root, 'live.config.mjs'),
            `export default {
                id: 'file-id',
                url: 'http://localhost:6100/app',
                debugPort: 9333,
                match: 'custom-tab',
                stateDir: 'tmp-state',
                serve: { command: 'npm', args: ['run', 'dev'] },
                bridgeGlobal: '__state',
                gameGlobal: false,
                legacyProfileDir: 'old-profile',
            };`,
        );

        const config = await loadConfig({
            root,
            env: {
                LIVE_ID: 'env-id',
                LIVE_DEBUG_PORT: '9444',
                LIVE_URL: 'http://localhost:7000',
            },
        });

        assert.equal(config.id, 'env-id');
        assert.equal(config.debugPort, 9444);
        assert.equal(config.url, 'http://localhost:7000');
        assert.equal(config.match, 'custom-tab');
        assert.equal(config.explicit.match, true);
        assert.equal(config.stateDir, join(root, 'tmp-state'));
        assert.equal(config.outDir, join(root, 'tmp-state', 'out'));
        assert.equal(config.endpointFile, join(root, 'tmp-state', '.cdp.json'));
        assert.equal(config.bridgeGlobal, '__state');
        assert.equal(config.gameGlobal, null);
        assert.deepEqual(config.serve, {
            command: 'npm',
            args: ['run', 'dev'],
        });
        assert.equal(config.legacyProfileDir, join(root, 'old-profile'));
        assert.match(config.configFile, /live\.config\.mjs$/);
        assert.equal(findConfigFile(root), config.configFile);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('explicit config path and function config are supported', async () => {
    const root = makeRoot();

    try {
        writeFileSync(
            join(root, 'custom.config.mjs'),
            `export default ({ root }) => ({
                id: 'from-function',
                url: 'http://127.0.0.1:4321',
                outDir: root + '/custom-out',
            });`,
        );

        const config = await loadConfig({
            root,
            configPath: 'custom.config.mjs',
            env: {},
        });

        assert.equal(config.id, 'from-function');
        assert.equal(config.match, '4321');
        assert.equal(config.outDir, join(root, 'custom-out'));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('deriveMatch uses the port, falling back to the host', () => {
    assert.equal(deriveMatch('http://localhost:5173/foo'), '5173');
    assert.equal(deriveMatch('https://example.com/app'), 'example.com');
    assert.equal(deriveMatch('not a url'), 'not a url');
});
