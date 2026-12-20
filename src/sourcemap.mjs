// Minimal source map reader for the dev server.
//
// Vite serves transformed TypeScript with an inline base64 source map, so a
// line in your .ts file is not the line the debugger executes. This module
// maps an original line to the generated line Chrome will actually break on.

const BASE64_CHARS =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_VALUES = new Map(
    BASE64_CHARS.split('').map((character, index) => [character, index]),
);

// how far forward to search when the requested line is a comment or blank
const MAX_LINE_PROBE = 40;

/**
 * Decode one base64-VLQ segment into signed integers.
 *
 * @param {string} segment
 * @returns {number[]}
 */
export const decodeVlq = (segment) => {
    const values = [];
    let value = 0;
    let shift = 0;

    for (let i = 0; i < segment.length; i++) {
        const digit = BASE64_VALUES.get(segment[i]);

        if (digit === undefined) {
            throw new Error(`invalid vlq character: ${segment[i]}`);
        }

        const hasContinuation = (digit & 32) !== 0;

        value += (digit & 31) << shift;
        shift += 5;

        if (hasContinuation) {
            continue;
        }

        const negative = (value & 1) === 1;

        value >>= 1;
        values.push(negative ? -value : value);
        value = 0;
        shift = 0;
    }

    return values;
};

/**
 * Extract the inline source map of a served script, if it has one.
 *
 * @param {string} source
 * @returns {{ sources: string[], mappings: string, sourcesContent?: string[] } | null}
 */
export const readInlineSourceMap = (source) => {
    const match = source.match(
        /\/\/# sourceMappingURL=data:application\/json[^,]*;base64,([A-Za-z0-9+/=]+)/,
    );

    if (!match) {
        return null;
    }

    try {
        return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    } catch {
        return null;
    }
};

/**
 * Walk the mappings string and index every original line by its generated line.
 *
 * @param {{ sources: string[], mappings: string }} map
 * @returns {Map<string, Map<number, number>>} source suffix -> (original line -> generated line)
 */
export const indexSourceMap = (map) => {
    const index = new Map();

    for (const source of map.sources) {
        index.set(source, new Map());
    }

    let sourceIndex = 0;
    let originalLine = 0;
    let originalColumn = 0;

    const generatedLines = map.mappings.split(';');

    for (
        let generatedLine = 0;
        generatedLine < generatedLines.length;
        generatedLine++
    ) {
        const line = generatedLines[generatedLine];

        if (!line) {
            continue;
        }

        let generatedColumn = 0;

        for (const segment of line.split(',')) {
            if (!segment) {
                continue;
            }

            const fields = decodeVlq(segment);

            generatedColumn += fields[0] ?? 0;

            if (fields.length < 4) {
                continue;
            }

            sourceIndex += fields[1] ?? 0;
            originalLine += fields[2] ?? 0;
            originalColumn += fields[3] ?? 0;

            const source = map.sources[sourceIndex];

            if (!source) {
                continue;
            }

            const lines = index.get(source);

            // first generated line that claims this original line wins: it is
            // the earliest statement, which is what a breakpoint should hit
            if (!lines.has(originalLine)) {
                lines.set(originalLine, generatedLine);
            }
        }
    }

    return index;
};

/**
 * Resolve an original file+line to a generated line inside a served script.
 *
 * @param {string} source           the served (transformed) script text
 * @param {string} originalFile     file name or suffix, e.g. player.move.ts
 * @param {number} originalLine     1-based line in the original file
 * @returns {{ generatedLine: number, originalLine: number, source: string } | null}
 */
export const mapOriginalLine = (source, originalFile, originalLine) => {
    const sourceMap = readInlineSourceMap(source);

    if (!sourceMap) {
        return null;
    }

    const index = indexSourceMap(sourceMap);
    const target = originalLine - 1;
    const requestedBase = originalFile.split('/').pop();

    let best = null;

    for (const [sourceName, lines] of index) {
        // Vite's dev source maps usually name the original by base name only
        // ("player.move.ts"), so match the basename before the full path
        const sourceBase = sourceName.split('/').pop();

        if (
            sourceBase !== requestedBase &&
            !sourceName.endsWith(originalFile)
        ) {
            continue;
        }

        for (let probe = 0; probe < MAX_LINE_PROBE; probe++) {
            const generatedLine = lines.get(target + probe);

            if (generatedLine === undefined) {
                continue;
            }

            if (!best || generatedLine < best.generatedLine) {
                best = {
                    generatedLine,
                    originalLine: target + probe + 1,
                    source: sourceName,
                };
            }

            break;
        }
    }

    return best;
};
