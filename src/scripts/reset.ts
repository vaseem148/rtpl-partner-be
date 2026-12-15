/** Wipe the database and re-create demo data: `npm run db:reset` */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { openDatabase } from '../db/index.js';
import { migrate } from '../db/schema.js';
import { seedDatabase } from '../db/seed.js';
import { log } from '../lib/logger.js';

async function main() {
  if (env.DATABASE_URL) {
    const database = await openDatabase({ url: env.DATABASE_URL });
    await database.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await database.close();
  } else {
    rmSync(path.resolve(env.PGLITE_DIR), { recursive: true, force: true });
  }
  const database = await openDatabase({ url: env.DATABASE_URL, dir: env.PGLITE_DIR });
  await migrate(database);
  await seedDatabase(database, { bots: env.SIM_BOTS });
  await database.close();
  log.ok('Database reset complete');
}

main().catch((err) => {
  log.error('Reset failed', err);
  process.exit(1);
});
