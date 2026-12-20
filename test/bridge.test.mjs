import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    installLiveBridge,
    sanitizeLiveValue,
} from '../src/bridge.mjs';

test('sanitizes primitives, collections, cycles and truncation', () => {
    const cyclic = { name: 'root' };

    cyclic.self = cyclic;

    const value = sanitizeLiveValue(
        {
            missing: undefined,
            nan: Number.NaN,
            big: 12n,
            fn: function named() {},
            items: [1, 2, 3],
            map: new Map([['a', 1]]),
            set: new Set(['x']),
            cyclic,
        },
        { maxArray: 2, maxDepth: 5, maxKeys: 20 },
    );

    assert.equal(value.missing, '[undefined]');
    assert.equal(value.nan, 'NaN');
    assert.equal(value.big, '12n');
    assert.equal(value.fn, '[Function named]');
    assert.deepEqual(value.items, [1, 2, '[... 1 more]']);
    assert.deepEqual(value.map, [['a', 1]]);
    assert.deepEqual(value.set, ['x']);
    assert.equal(value.cyclic.self, '[Circular]');
});

test('supports special value serializers and depth caps', () => {
    class Point {
        constructor(x, y) {
            this.x = x;
            this.y = y;
        }
    }

    const result = sanitizeLiveValue(
        { point: new Point(1, 2), deep: { a: { b: { c: 1 } } } },
        { maxDepth: 2 },
        [
            {
                test: (value) => value instanceof Point,
                serialize: (point) => `Point(${point.x},${point.y})`,
            },
        ],
    );

    assert.equal(result.point, 'Point(1,2)');
    assert.equal(result.deep.a, '[MaxDepth Object]');
});

test('installLiveBridge exposes snapshot, eval, sections and hooks', () => {
    globalThis.__testGame = {};
    globalThis.__testState = undefined;

    try {
        let frozen = false;
        const api = installLiveBridge({
            globalName: '__testState',
            gameGlobal: '__testGame',
            sections: {
                counter: () => ({ value: 2 }),
                hidden: () => 'secret',
            },
            snapshotBase: () => ({ screen: 'fight', paused: false }),
            evalScope: () => ({ x: 41, helper: 'ok' }),
            freeze: () => {
                frozen = true;
            },
            unfreeze: () => {
                frozen = false;
            },
            stats: () => ({ frozen }),
            extras: { ping: () => 'pong' },
        });

        assert.equal(globalThis.__testState, api);
        assert.equal(globalThis.__testGame.live, api);
        assert.equal(api.__liveBridge, true);
        assert.equal(api.ping(), 'pong');
        assert.equal(api.eval('x + 1'), 42);
        assert.equal(api.eval('helper'), 'ok');
        assert.deepEqual(api.eval('sanitize({ x })'), { x: 41 });
        assert.deepEqual(api.counter(), { value: 2 });
        assert.deepEqual(api.stats(), { frozen: false });
        assert.equal(api.snapshot({ only: ['counter'] }).counter.value, 2);
        assert.equal(api.snapshot({ only: ['counter'] }).screen, 'fight');
        assert.equal(api.snapshot({ only: ['counter'] }).paused, false);
        assert.equal('hidden' in api.snapshot({ only: ['counter'] }), false);
        assert.equal(api.snapshot({ only: ['hidden'] }).hidden, 'secret');

        api.freeze();
        assert.equal(api.stats().frozen, true);
        api.unfreeze();
        assert.equal(api.stats().frozen, false);

        const thrown = installLiveBridge({
            globalName: '__testThrowing',
            gameGlobal: false,
            sections: {
                broken: () => {
                    throw new Error('boom');
                },
            },
        });

        try {
            assert.equal(
                thrown.snapshot().broken,
                '[throws: boom]',
            );
        } finally {
            delete globalThis.__testThrowing;
        }
    } finally {
        delete globalThis.__testState;
        delete globalThis.__testGame;
    }
});
