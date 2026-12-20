// Optional browser-side helper. Projects install this dev-only module from
// their own entry point and supply the live state readers; the CDP CLI in
// this package then talks to the stable window.__live contract.

export const DEFAULT_SANITIZE_OPTIONS = Object.freeze({
    maxDepth: 6,
    maxArray: 64,
    maxKeys: 80,
});

const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;

const readTypeName = (object) => {
    const proto = Object.getPrototypeOf(object);
    const name = proto?.constructor?.name ?? '';

    return name === 'Object' ? '' : name;
};

const sanitizeNumber = (value) =>
    Number.isFinite(value) ? value : String(value);

const sanitizeArray = (array, depth, seen, options, specialValues) => {
    const limit = Math.min(array.length, options.maxArray);
    const out = [];

    for (let i = 0; i < limit; i++) {
        out.push(
            sanitizeValue(
                array[i],
                depth + 1,
                seen,
                options,
                specialValues,
            ),
        );
    }

    if (array.length > limit) {
        out.push(`[... ${array.length - limit} more]`);
    }

    return out;
};

const sanitizeCollection = (
    collection,
    depth,
    seen,
    options,
    specialValues,
) => {
    const isMap = collection instanceof Map;
    const items = isMap
        ? Array.from(collection.entries())
        : Array.from(collection.values());
    const limit = Math.min(items.length, options.maxArray);
    const out = [];

    for (let i = 0; i < limit; i++) {
        const item = items[i];

        if (isMap) {
            const [key, value] = item;

            out.push([
                sanitizeValue(key, depth + 1, seen, options, specialValues),
                sanitizeValue(value, depth + 1, seen, options, specialValues),
            ]);
            continue;
        }

        out.push(sanitizeValue(item, depth + 1, seen, options, specialValues));
    }

    if (items.length > limit) {
        out.push(`[... ${items.length - limit} more]`);
    }

    return out;
};

const sanitizeObject = (object, depth, seen, options, specialValues) => {
    const typeName = readTypeName(object);
    const keys = Object.keys(object);
    const limit = Math.min(keys.length, options.maxKeys);
    const out = {};

    if (typeName) {
        out.__type = typeName;
    }

    for (let i = 0; i < limit; i++) {
        const key = keys[i];

        try {
            out[key] = sanitizeValue(
                object[key],
                depth + 1,
                seen,
                options,
                specialValues,
            );
        } catch (error) {
            out[key] = `[throws: ${error.message}]`;
        }
    }

    if (keys.length > limit) {
        out.__truncated = `${keys.length - limit} more keys`;
    }

    return out;
};

const sanitizeValue = (value, depth, seen, options, specialValues) => {
    if (value === null) {
        return null;
    }

    switch (typeof value) {
        case 'undefined':
            return '[undefined]';
        case 'string':
        case 'boolean':
            return value;
        case 'number':
            return sanitizeNumber(value);
        case 'bigint':
            return `${value}n`;
        case 'symbol':
            return String(value);
        case 'function':
            return `[Function ${value.name || 'anonymous'}]`;
        default:
            break;
    }

    const object = value;

    if (seen.has(object)) {
        return '[Circular]';
    }

    for (const special of specialValues) {
        try {
            if (special.test(object)) {
                return special.serialize(object);
            }
        } catch (error) {
            return `[throws: ${error.message}]`;
        }
    }

    const typeName = readTypeName(object);

    if (depth >= options.maxDepth) {
        return `[MaxDepth ${typeName || 'Object'}]`;
    }

    if (ArrayBuffer.isView(object) && !(object instanceof DataView)) {
        return {
            __type: object.constructor.name,
            length: object.length,
            preview: Array.from(object).slice(0, 8),
        };
    }

    seen.add(object);

    try {
        if (Array.isArray(object)) {
            return sanitizeArray(
                object,
                depth,
                seen,
                options,
                specialValues,
            );
        }

        if (object instanceof Set || object instanceof Map) {
            return sanitizeCollection(
                object,
                depth,
                seen,
                options,
                specialValues,
            );
        }

        return sanitizeObject(object, depth, seen, options, specialValues);
    } finally {
        seen.delete(object);
    }
};

const mergeSanitizeOptions = (options, defaults) => ({
    maxDepth: options?.maxDepth ?? defaults.maxDepth,
    maxArray: options?.maxArray ?? defaults.maxArray,
    maxKeys: options?.maxKeys ?? defaults.maxKeys,
});

/**
 * Convert any live value into a JSON-safe tree with depth and cycle guards.
 *
 * @param {unknown} value
 * @param {object} [options]
 * @param {Array<{ test: (value: unknown) => boolean, serialize: (value: unknown) => unknown }>} [specialValues]
 */
export const sanitizeLiveValue = (
    value,
    options,
    specialValues = [],
) =>
    sanitizeValue(
        value,
        0,
        new WeakSet(),
        mergeSanitizeOptions(options, DEFAULT_SANITIZE_OPTIONS),
        specialValues,
    );

const createScopeEvaluator = (evalScope, getExtraScope) => (expression) => {
    const scope = {
        ...(getExtraScope?.() ?? {}),
        ...((typeof evalScope === 'function' ? evalScope() : {}) ?? {}),
    };
    const names = Object.keys(scope).filter((name) =>
        IDENTIFIER_PATTERN.test(name),
    );

    // Function constructor keeps unrelated globals out of scope while still
    // letting an expression reference the supplied module bindings by name.
    const evaluator = new Function(
        ...names,
        `return (${expression});`,
    );

    return evaluator(...names.map((name) => scope[name]));
};

/**
 * Install the generic live bridge on globalThis (window in the browser).
 *
 * @param {object} [options]
 */
export const installLiveBridge = (options = {}) => {
    const {
        globalName = '__live',
        gameGlobal = '__game',
        sections = {},
        snapshotBase = null,
        evalScope = () => ({}),
        sanitize = null,
        specialValues = [],
        sanitizeDefaults = {},
        freeze = null,
        unfreeze = null,
        stats = null,
        extras = {},
    } = options;

    const defaults = { ...DEFAULT_SANITIZE_OPTIONS, ...sanitizeDefaults };
    const customSanitize = typeof sanitize === 'function' ? sanitize : null;

    const doSanitize = (value, sanitizeOptions) => {
        const merged = mergeSanitizeOptions(sanitizeOptions, defaults);

        if (customSanitize) {
            return customSanitize(value, merged);
        }

        return sanitizeLiveValue(value, merged, specialValues);
    };

    const sectionReaders = { ...sections };

    if (typeof stats === 'function' && !('stats' in sectionReaders)) {
        sectionReaders.stats = stats;
    }

    const buildSnapshot = (snapshotOptions) => {
        const only =
            Array.isArray(snapshotOptions?.only) &&
            snapshotOptions.only.length > 0
                ? snapshotOptions.only
                : null;
        const snapshot = { capturedAt: new Date().toISOString() };

        if (typeof snapshotBase === 'function') {
            const base = snapshotBase() ?? {};

            for (const [name, value] of Object.entries(base)) {
                snapshot[name] = doSanitize(value, snapshotOptions);
            }
        }

        for (const [name, reader] of Object.entries(sectionReaders)) {
            if (only && !only.includes(name)) {
                continue;
            }

            try {
                snapshot[name] = doSanitize(
                    typeof reader === 'function' ? reader() : reader,
                    snapshotOptions,
                );
            } catch (error) {
                snapshot[name] = `[throws: ${error.message}]`;
            }
        }

        return snapshot;
    };

    let api = null;
    const evaluate = createScopeEvaluator(evalScope, () => ({
        sanitize: api?.sanitize,
    }));

    api = {
        ...extras,
        __liveBridge: true,
        sanitize: doSanitize,
        eval: (expression) => evaluate(expression),
        snapshot: buildSnapshot,
        stats: typeof stats === 'function' ? stats : () => null,
    };

    if (typeof freeze === 'function') {
        api.freeze = freeze;
    }

    if (typeof unfreeze === 'function') {
        api.unfreeze = unfreeze;
    }

    for (const [name, reader] of Object.entries(sectionReaders)) {
        if (
            !IDENTIFIER_PATTERN.test(name) ||
            name === 'sanitize' ||
            name === 'eval' ||
            name === 'snapshot' ||
            name === 'stats' ||
            name in api
        ) {
            continue;
        }

        api[name] = (sanitizeOptions) =>
            doSanitize(
                typeof reader === 'function' ? reader() : reader,
                sanitizeOptions,
            );
    }

    globalThis[globalName] = api;

    if (gameGlobal) {
        const game = globalThis[gameGlobal];

        if (game) {
            game.live = api;
        }
    }

    return api;
};
