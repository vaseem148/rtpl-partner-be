import { createServer } from 'node:http';
import os from 'node:os';
import { corsOrigins, createApp } from './app.js';
import { BRAND } from './config/catalog.js';
import { env } from './config/env.js';
import { db, openDatabase } from './db/index.js';
import { migrate } from './db/schema.js';
import { DEMO, seedDatabase } from './db/seed.js';
import { log } from './lib/logger.js';
import { initRealtime, onPartnerLocation, onPartnerPresence } from './realtime/io.js';
import { startDispatchLoop, stopDispatchLoop } from './services/dispatch.js';
import { hydratePresence, isValidPosition, touch, updatePosition } from './services/presence.js';
import { ensureFirstAdmin } from './services/onboarding.js';
import { simulator } from './services/simulator.js';
import { ensureSlots } from './services/slots.js';

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => !!i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

async function main() {
  const database = await openDatabase({ url: env.DATABASE_URL, dir: env.PGLITE_DIR });
  log.ok(database.kind === 'pglite' ? `Database: embedded Postgres (PGlite) → ${env.PGLITE_DIR}` : 'Database: Postgres');
  const applied = await migrate(database);
  if (applied.length) log.ok(`Migrations applied: ${applied.join(', ')}`);
  if (env.SEED_DEMO) {
    const seeded = await seedDatabase(database, { bots: env.SIM_BOTS });
    if (seeded) log.ok('Demo data created');
  } else {
    await ensureFirstAdmin(database, env.ADMIN_PHONE, env.ADMIN_NAME);
  }
  if (env.isProd && env.SMS_PROVIDER === 'log') {
    log.warn('SMS_PROVIDER=log: login codes are only written to this log, so technicians cannot sign in. Configure an SMS gateway (see .env.example).');
  }
  await ensureSlots();
  await hydratePresence();

  const app = createApp();
  const server = createServer(app);
  initRealtime(server, corsOrigins());
  onPartnerLocation((partnerId, payload) => {
    if (isValidPosition(payload)) void updatePosition(partnerId, payload).catch((err) => log.error('location update failed', err));
  });
  onPartnerPresence((partnerId, connected) => {
    if (connected) void touch(partnerId).catch(() => undefined);
  });

  startDispatchLoop();
  await simulator.init();
  if (env.SIMULATOR) await simulator.start();
  else await simulator.stop();

  server.listen(env.PORT, env.HOST, () => {
    const lan = lanAddresses();
    log.ok(`${BRAND.partnerApp} API listening on http://localhost:${env.PORT}`);
    for (const ip of lan) log.info(`  on your network: http://${ip}:${env.PORT}  (use this in the mobile app)`);
    if (env.DEV_HINTS && env.SEED_DEMO) {
      log.info(`  demo logins (OTP 123456): technician ${DEMO.partnerPhone} · ops admin ${DEMO.adminPhone} · pending KYC ${DEMO.pendingPartnerPhone}`);
    }
    if (env.WEB_DIST_DIR) log.info(`  web app: served from ${env.WEB_DIST_DIR}`);
    log.info(`  simulator: ${env.SIMULATOR ? `on (${env.SIM_BOTS} bots, ${env.SIM_JOBS_PER_MIN} bookings/min)` : 'off'}`);
  });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info(`${signal} received, shutting down…`);
    simulator.shutdown();
    stopDispatchLoop();
    server.close();
    await db.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('Fatal start-up error', err);
  if (!env.DATABASE_URL && /PGlite failed to initialize/i.test(String(err?.message ?? err))) {
    // Happens when the dev server was killed hard (Task Manager, kill -9) in the middle of a write.
    log.info(`The embedded dev database in ${env.PGLITE_DIR} is damaged. Run "npm run db:reset" to recreate the demo data.`);
  }
  process.exit(1);
});
