// Example dev-only bridge adapter for a consuming project.
// Install only behind your dev flag, e.g. in main.ts:
//
//   if (import.meta.env.DEV) {
//       const { installLiveBridge } = await import('./live-bridge');
//       installLiveBridge();
//   }

import { installLiveBridge } from 'mcp-cdp-connector';

import { app } from '../src/app';
import { gameScreen } from '../src/engine/screen';
import { useGameStore } from '../src/state/store';
import { enemiesFSMData } from '../src/game/enemies';
import { playerFSMData } from '../src/game/player';

let frozen = false;

/**
 * @file
 * live-bridge.ts
 *
 * @description
 * exposes live state to the CDP tooling in dev only
 */
export const installDevLiveBridge = (): void => {
    installLiveBridge({
        sections: {
            store: () => useGameStore.getState(),
            player: () => playerFSMData ?? '[not spawned]',
            enemies: () => ({
                count: enemiesFSMData.length,
                items: enemiesFSMData,
            }),
            screen: () => ({
                activeScreen: gameScreen.activeScreen,
                isPaused: gameScreen.isPaused,
            }),
        },
        evalScope: () => ({
            store: useGameStore,
            playerFSMData,
            enemiesFSMData,
            gameScreen,
            app,
        }),
        freeze: () => {
            frozen = true;
            app.timeScale = 0;
        },
        unfreeze: () => {
            frozen = false;
            app.timeScale = 1;
        },
        stats: () => ({ frozen }),
    });
};
