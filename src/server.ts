import { app } from './app.js';
import { env, pool } from './db/index.js';
import { reclaimStaleReservations } from './services/budget.service.js';

async function sweep(label: string) {
  try {
    const { reclaimedCount, restoredMicroUsd } = await reclaimStaleReservations();
    if (reclaimedCount > 0) console.log(`[${label}] Reclaimed ${reclaimedCount} stale reservations, restored ${restoredMicroUsd} µUSD.`);
  } catch (err) {
    console.error(`${label} reservation sweep failed:`, err);
  }
}

const server = app.listen(env.PORT, () => {
  console.log(`LLM Gateway listening on port ${env.PORT} (${env.NODE_ENV}, fallback=${env.FALLBACK_MODE})`);
  void sweep('RECOVERY');
});

const sweeperInterval = setInterval(() => void sweep('SWEEPER'), 30_000);

function gracefulShutdown(signal: string) {
  console.log(`Received ${signal}. Shutting down...`);
  clearInterval(sweeperInterval);
  server.close(async () => {
    try { await pool.end(); process.exit(0); }
    catch (err) { console.error('Database teardown error:', err); process.exit(1); }
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
