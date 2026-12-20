import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createMcpServer } from '../src/mcp/server.mjs';

const connectPair = async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'mcp-cdp-test', version: '1.0.0' });
    const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();

    await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
    ]);

    return { server, client };
};

test('registers the live CDP tools', async () => {
    const { server, client } = await connectPair();

    try {
        const { tools } = await client.listTools();
        const names = tools.map((tool) => tool.name).sort();

        assert.deepEqual(names, [
            'live_breakpoint',
            'live_console_tail',
            'live_eval',
            'live_screenshot',
            'live_snapshot',
            'live_status',
        ]);

        for (const tool of tools) {
            assert.ok(tool.description?.length > 0);
            assert.ok(tool.inputSchema);
        }
    } finally {
        await client.close();
        await server.close();
    }
});

test('live_console_tail reports a missing log for a project root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-cdp-mcp-'));
    const { server, client } = await connectPair();

    try {
        writeFileSync(
            join(root, 'live.config.mjs'),
            `export default { id: 'mcp-test', stateDir: '.live' };`,
        );

        const result = await client.callTool({
            name: 'live_console_tail',
            arguments: { projectRoot: root },
        });

        assert.equal(result.isError, undefined);
        const payload = JSON.parse(result.content[0].text);

        assert.equal(payload.exists, false);
        assert.deepEqual(payload.entries, []);
        assert.match(payload.path, /mcp-cdp-mcp-/);
    } finally {
        await client.close();
        await server.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('live_console_tail returns trailing filtered entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-cdp-mcp-'));
    const { server, client } = await connectPair();

    try {
        writeFileSync(
            join(root, 'live.config.mjs'),
            `export default { id: 'mcp-test', stateDir: 'state' };`,
        );

        const stateDir = join(root, 'state');
        const { mkdirSync } = await import('node:fs');

        mkdirSync(join(stateDir, 'out'), { recursive: true });
        writeFileSync(
            join(stateDir, 'out', 'console.jsonl'),
            [
                JSON.stringify({ level: 'log', text: 'hello' }),
                JSON.stringify({ level: 'error', text: 'boom' }),
                JSON.stringify({ level: 'warn', text: 'careful' }),
            ].join('\n'),
        );

        const result = await client.callTool({
            name: 'live_console_tail',
            arguments: { projectRoot: root, lines: 2, level: 'warn' },
        });
        const payload = JSON.parse(result.content[0].text);

        assert.equal(payload.exists, true);
        assert.equal(payload.total, 3);
        assert.deepEqual(
            payload.entries.map((entry) => entry.text),
            ['boom', 'careful'],
        );
    } finally {
        await client.close();
        await server.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('live_status reports an unreachable endpoint cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mcp-cdp-mcp-'));
    const { server, client } = await connectPair();

    try {
        // an almost certainly unused port; live_status must not throw
        writeFileSync(
            join(root, 'live.config.mjs'),
            `export default { id: 'mcp-test', debugPort: 59321, stateDir: '.live' };`,
        );

        const result = await client.callTool({
            name: 'live_status',
            arguments: { projectRoot: root },
        });

        assert.equal(result.isError, undefined);
        const payload = JSON.parse(result.content[0].text);

        assert.equal(payload.reachable, false);
        assert.equal(payload.project.id, 'mcp-test');
        assert.match(payload.error, /no CDP endpoint/);
    } finally {
        await client.close();
        await server.close();
        rmSync(root, { recursive: true, force: true });
    }
});
