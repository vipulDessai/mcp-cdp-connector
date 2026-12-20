// Copy this file to the consuming repo as live.config.mjs.
// Every field is optional; the values below are the defaults unless noted.

export default {
    // Used for the profile directory name and to tell sessions apart.
    // Default: package.json name (or the repo folder name).
    id: 'my-game',

    // Dev server page to open and match the tab against.
    url: 'http://localhost:5173',

    // CDP port; give every project its own port so they can run side by side.
    debugPort: 9222,

    // Tab url substring; default is derived from url (or the session url).
    // match: '5173',

    // Session file (.cdp.json) and out/ dumps directory.
    // stateDir: '.live',

    // Browser profile; default is %LOCALAPPDATA%\<id>-live on Windows,
    // ~/.cache/<id>-live elsewhere. Keep it outside the repo.
    // profileDir: 'C:/Users/me/AppData/Local/my-game-live',

    // Chrome/Edge executable; default discovers the system install.
    // chrome: 'C:/Program Files/Google/Chrome/Application/chrome.exe',

    // Global names on the page.
    // bridgeGlobal: '__live',
    // gameGlobal: '__game', // false disables attaching window.__game.live

    // Command used by `mcp-cdp browser --serve`. Set to false to disable.
    // serve: { command: 'npx', args: ['vite', '--host'] },

    // One-time migration source for saves/extensions from an older profile.
    // legacyProfileDir: null,
};
