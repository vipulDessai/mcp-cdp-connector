import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    decodeVlq,
    mapOriginalLine,
    readInlineSourceMap,
} from '../src/sourcemap.mjs';

test('decodes base64 VLQ segments', () => {
    assert.deepEqual(decodeVlq('AAAA'), [0, 0, 0, 0]);
    assert.deepEqual(decodeVlq('UAAU'), [10, 0, 0, 10]);
});

test('maps an original line through an inline source map', () => {
    const map = {
        version: 3,
        sources: ['src/example.ts'],
        names: [],
        // generated lines 0 and 1 have no segments; line 2 maps to original
        // line index 3 (fourth line, one-based) in src/example.ts
        mappings: ';;AAGA',
    };
    const base64 = Buffer.from(JSON.stringify(map)).toString('base64');
    const source = [
        'const a = 1;',
        'const b = 2;',
        'const c = 3; // transformed',
        '//# sourceMappingURL=data:application/json;charset=utf-8;base64,' +
            base64,
    ].join('\n');

    assert.equal(readInlineSourceMap(source)?.sources[0], 'src/example.ts');

    const mapped = mapOriginalLine(source, 'example.ts', 4);

    assert.deepEqual(mapped, {
        generatedLine: 2,
        originalLine: 4,
        source: 'src/example.ts',
    });
});

test('returns null when there is no inline source map', () => {
    assert.equal(mapOriginalLine('const a = 1;', 'example.ts', 1), null);
});
