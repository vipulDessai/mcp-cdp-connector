# mcp-cdp-connector

CDP live-debug tooling for a running web app. It launches real Chrome/Edge with
a per-project profile and `--remote-debugging-port`, then lets you read live
state, evaluate expressions, pause on source lines for frame locals, take
screenshots, and record console output — without reloading the app or relaying
values by hand.

Each project gets its own profile, CDP port, endpoint file and dump folder, so
multiple projects can run live sessions side by side.

## Install

In a consuming project:

```bash
npm install -D mcp-cdp-connector
```

## Get Started

### 1. `live.config.mjs`

Create this in the consuming repo (next to `package.json`):

```js
export default {
    id: 'my-game', // profile → %LOCALAPPDATA%\my-game-live
    url: 'http://localhost:5173',
    debugPort: 9222, // make this unique per project
    // match: '5173', // optional; defaults to the url/session port
    // stateDir: '.live', // .cdp.json + out/ live here
    // serve: { command: 'npx', args: ['vite', '--host'] },
};
```

Defaults are derived from `package.json`'s name, `http://localhost:5173`, port
`9222`, and `.live/`. See `examples/live.config.mjs` for all keys.

### 2. npm scripts

```json
"scripts": {
    "live": "mcp-cdp browser",
    "live:clean": "mcp-cdp browser --clean",
    "live:purge": "mcp-cdp browser --fresh",
    "live:q": "mcp-cdp query",
    "live:watch": "mcp-cdp watch"
}
```

Ignore the session folder in `.gitignore`:

```gitignore
.live/
```

### 3. Browser bridge (dev-only)

Install the generic bridge from your app's dev entry point. The CDP tooling
talks to `window.__live` (configurable via `bridgeGlobal`), so your project
only supplies its state readers.

#### Example - Create `src/dev/live-bridge.ts`:

```ts
import { installLiveBridge } from 'mcp-cdp-connector';

installLiveBridge({
    sections: {
        store: () => useGameStore.getState(),
        player: () => playerState,
        enemies: () => enemies,
    },
    evalScope: () => ({
        enemies,
        playerState,
        useGameStore,
    }),
    freeze: () => freezeLoop(),
    unfreeze: () => resumeLoop(),
});
```

The bridge exposes:

| method | purpose |
| --- | --- |
| `sanitize(value, options?)` | JSON-safe conversion with depth, array, key and cycle guards |
| `eval(expression)` | evaluates an expression with the names returned by `evalScope()` in scope |
| `snapshot({ only, maxDepth, ... }?)` | sanitized snapshot of every section |
| `stats()` | optional app stats reader |
| `freeze()` / `unfreeze()` | optional loop control used by `query --freeze/--unfreeze` |
| `<section>(options?)` | each section reader is also exposed directly |
| `extras` | any extra methods merged onto the bridge |

If your state holds custom classes (vectors, engine entities), pass
`specialValues: [{ test, serialize }]` to convert them nicely, or pass your own
`sanitize(value, options)` implementation. If your app already has a global
like `window.__game`, the bridge is also attached as `window.__game.live` by
default (set `gameGlobal: false` to disable).

The bridge is installed only in dev, never in production builds. See
`examples/live-bridge.ts`.

## Usage

```bash
npm run live                 # launch the playing browser
npm run live:watch           # record console + exceptions to .live/out/console.jsonl
npm run live:q               # snapshot to .live/out/live-<stamp>.json
npm run live:q -- --only store,player
npm run live:q -- --eval "enemies.length"
npm run live:q -- --screenshot
npm run live:q -- --break src/player.ts:42
npm run live:q -- --break-fn "() => enemy.update" --when "enemy.hp <= 0"
npm run live:q -- --freeze --screenshot
npm run live:clean           # prune disposable browser caches (browser closed)
npm run live:purge           # wipe the profile, then launch fresh
```

Run any command with `--help` for the full option list.

### Multi-project isolation

- **Chrome executable** is shared: the tool discovers the system Chrome/Edge
  install, or uses `--chrome <path>` / `LIVE_CHROME`.
- **Profile** is per project (`%LOCALAPPDATA%\<id>-live` on Windows,
  `~/.cache/<id>-live` elsewhere). Chrome locks a profile to one running
  browser, so do not point two projects at the same profile.
- **CDP port** is per project (`debugPort`). The launcher reuses a running
  browser only when the session file says it belongs to the same project; if
  the port is owned by another project it fails with a clear message instead
  of attaching to the wrong tab.
- **Tab lookup** matches the configured `url`/`match` and never falls back to
  an unrelated tab.

`mcp-cdp browser --serve` can start your dev server if it is not answering, using the
`serve` command configured in `live.config.mjs` (defaults to `vite --host` in
the project root).

## Optional MCP server mode (Recommended)

`mcp-cdp mcp` runs a stdio MCP server so an MCP client (OpenCode, Claude Code,
etc.) can call the live session as typed tools instead of shelling out. The
CLI commands remain the way to launch the browser and record console output.

Tools exposed:

| tool | purpose |
| --- | --- |
| `live_status` | endpoint reachable, matched tab, and which bridge globals (`__live`, `__game`, `__vfx`) exist and what methods they expose |
| `live_snapshot` | sanitized `snapshot({ only, depth })` |
| `live_eval` | evaluate an expression in the bridge eval scope |
| `live_screenshot` | save a PNG to `<outDir>/<label>-<stamp>.png` |
| `live_breakpoint` | pause at `<file>:<line>`, dump locals or `evalOnFrame`, resume |
| `live_console_tail` | recent entries from `<outDir>/console.jsonl` written by `mcp-cdp watch` |

Every tool accepts an optional `projectRoot` (or `config`) argument, so one
MCP registration can target multiple repos — no per-repo server entries.

Example OpenCode registration (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
    "mcp": {
        "cdp": {
            "type": "local",
            "command": ["npx", "-y", "mcp-cdp-connector", "mcp"],
            "enabled": true
        }
    }
}
```

For local development before publishing, point `command` at the local CLI:
`["node", "C:/path/to/mcp-cdp-connector/bin/mcp-cdp.mjs", "mcp"]`.

Start the browser normally (`npm run live` / `mcp-cdp browser`), then call
tools such as `live_status` and `live_snapshot`. The browser launch and
console watcher stay long-running CLI processes.

## Environment overrides

Useful when running the same tool in CI or on another machine:

| variable | overrides |
| --- | --- |
| `LIVE_ID` | project id / profile name |
| `LIVE_URL` | page url |
| `LIVE_DEBUG_PORT` | CDP port |
| `LIVE_PROFILE` | profile dir |
| `LIVE_CHROME` | Chrome/Edge executable |
| `LIVE_ENDPOINT` | attach endpoint |
| `LIVE_MATCH` | tab url substring |
| `LIVE_STATE_DIR` | session + dump directory |
| `LIVE_CONFIG` | config file path |

Precedence: CLI flags > `LIVE_*` env vars > `live.config.mjs` > defaults.

### Examples

```bash
# use a specific Chrome/Edge binary on this machine
LIVE_CHROME="/usr/bin/google-chrome" npm run live

# run a second isolated session for the same repo on another port
LIVE_ID="my-app-alt" LIVE_DEBUG_PORT=9230 npm run live

# attach to a session started elsewhere
LIVE_ENDPOINT="http://127.0.0.1:9223" npm run live:q -- --eval "typeof window.__live"

# point the CLI at another repo's config when cwd is not that repo
LIVE_CONFIG="/path/to/other-repo/live.config.mjs" npx mcp-cdp query --only store --json
```

On Windows PowerShell:

```powershell
$env:LIVE_CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run live

# second isolated session for the same repo
$env:LIVE_ID = 'my-app-alt'
$env:LIVE_DEBUG_PORT = '9230'
npm run live
```

Inline environment variables are read per command; PowerShell variables persist for the
rest of that terminal session, so `Remove-Item Env:LIVE_ID, Env:LIVE_DEBUG_PORT` when done.
