import { config } from './config.js';
import { state, logActivity } from './store.js';
import { startBot, notifyOwner } from './telegram.js';
import { runAutoCycle } from './service.js';
import { sleep } from './util.js';

process.on('unhandledRejection', (error) => {
  console.error('[unhandledRejection]', error);
});
process.on('uncaughtException', (error) => {
  console.error('[uncaughtException]', error);
});

async function schedulerLoop() {
  for (;;) {
    if (state.auto) {
      try {
        await runAutoCycle({ notify: (text) => notifyOwner(text) });
      } catch (error) {
        logActivity(`scheduler error: ${error.stack || error.message}`);
      }
    }
    await sleep(config.pollIntervalSec * 1000);
  }
}

console.log(`[auto-absen] start ${new Date().toISOString()} auto=${state.auto} interval=${config.pollIntervalSec}s`);
startBot().catch((error) => {
  console.error('[telegram] fatal:', error);
  process.exit(1);
});
schedulerLoop();
