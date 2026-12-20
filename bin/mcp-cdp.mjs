#!/usr/bin/env node

import { run } from '../src/cli.mjs';

run(process.argv.slice(2)).catch((error) => {
    console.error('[live] failed:', error.message);
    process.exit(1);
});
