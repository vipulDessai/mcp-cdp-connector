import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/mcp-cdp.mjs', import.meta.url));

test('prints version and help without a project config', () => {
    const version = spawnSync(process.execPath, [bin, '--version'], {
        encoding: 'utf8',
    });

    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), '1.1.0');

    const help = spawnSync(process.execPath, [bin, '--help'], {
        encoding: 'utf8',
    });

    assert.equal(help.status, 0);
    assert.match(help.stdout, /browser/);
    assert.match(help.stdout, /query/);
    assert.match(help.stdout, /watch/);
});

test('fails clearly on unknown commands', () => {
    const result = spawnSync(process.execPath, [bin, 'nope'], {
        encoding: 'utf8',
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unknown command/);
});
