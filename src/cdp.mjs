import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { chromium } from 'playwright';

import { deriveMatch, readEndpointFile } from './config.mjs';

export const resolveEndpoint = (config, explicit = null) => {
    if (explicit) {
        return explicit.replace(/\/+$/, '');
    }

    if (config.endpoint) {
        return config.endpoint;
    }

    const session = readEndpointFile(config);

    if (typeof session?.endpoint === 'string' && session.endpoint.length > 0) {
        return session.endpoint.replace(/\/+$/, '');
    }

    return `http://127.0.0.1:${config.debugPort}`;
};

export const resolveMatch = (config, explicit = null) => {
    if (explicit) {
        return explicit;
    }

    if (config.explicit?.match) {
        return config.match;
    }

    const session = readEndpointFile(config);

    if (typeof session?.url === 'string' && session.url.length > 0) {
        return deriveMatch(session.url);
    }

    return config.match;
};

export const writeEndpointFile = (config, payload) => {
    mkdirSync(dirname(config.endpointFile), { recursive: true });
    writeFileSync(config.endpointFile, JSON.stringify(payload, null, 4));
};

/** Poll the CDP version endpoint until the browser answers. */
export const waitForCdp = async (endpoint, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        try {
            const response = await fetch(`${endpoint}/json/version`);

            if (response.ok) {
                return await response.json();
            }
        } catch {
            // browser still starting up
        }

        await new Promise((done) => setTimeout(done, 250));
    }

    throw new Error(`CDP did not answer on ${endpoint} within ${timeoutMs}ms`);
};

/** Best-effort reachability probe for the dev server. */
export const isServerUp = async (url) => {
    try {
        const response = await fetch(url, {
            method: 'GET',
            signal: AbortSignal.timeout(2000),
        });

        return response.status < 500;
    } catch {
        return false;
    }
};

export const findPage = (browser, match) => {
    const pages = browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((page) => page.url().startsWith('http'));

    return pages.find((page) => page.url().includes(match)) ?? null;
};

/**
 * Attach to the already-running browser and locate the project tab.
 *
 * @param {object} options
 * @param {object} options.config
 * @param {string | null} [options.endpoint]
 * @param {string | null} [options.match]
 * @param {number} [options.timeoutMs]
 */
export const connectLive = async ({
    config,
    endpoint = null,
    match = null,
    timeoutMs = 15000,
}) => {
    const resolvedEndpoint = resolveEndpoint(config, endpoint);
    const resolvedMatch = resolveMatch(config, match);

    let browser;

    try {
        browser = await chromium.connectOverCDP(resolvedEndpoint, {
            timeout: timeoutMs,
        });
    } catch (error) {
        throw new Error(
            `cannot attach to ${resolvedEndpoint} - is the live browser running? (mcp-cdp browser)\n${error.message}`,
        );
    }

    const page = findPage(browser, resolvedMatch);

    if (!page) {
        const openPages = browser
            .contexts()
            .flatMap((context) => context.pages())
            .map((item) => item.url())
            .filter((url) => url.startsWith('http'));

        throw new Error(
            `no page matching "${resolvedMatch}" in ${resolvedEndpoint} - open the app tab, pass --match <text>, or set match in live.config.mjs. Open pages: ${
                openPages.length > 0 ? openPages.join(', ') : '(none)'
            }`,
        );
    }

    return { browser, context: page.context(), page, endpoint: resolvedEndpoint };
};

export const ensureOutDir = (dir) => {
    mkdirSync(dir, { recursive: true });

    return dir;
};

export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export const withTimeout = (promise, ms, label) => {
    let timer = null;

    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${label} timed out after ${ms}ms`)),
            ms,
        );
    });

    return Promise.race([promise, timeout]).finally(() => {
        if (timer) {
            clearTimeout(timer);
        }
    });
};

export const waitForBridge = async (page, config, timeoutMs = 30000) => {
    const globalName = config.bridgeGlobal ?? '__live';

    await page.waitForFunction(
        (name) => Boolean(globalThis[name]),
        globalName,
        {
            timeout: timeoutMs,
            polling: 250,
        },
    );
};
