/**
 * Cash limits must never shut the bots out of cash bookings. A technician over their cash
 * limit gets no cash jobs, so the seed keeps everyone under it and the simulator settles
 * bot cash at the hub on startup and after each job.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Db = { query: (sql: string, params?: unknown[]) => Promise<any[]>; close: () => Promise<void> };
let db: Db;
let simulator: typeof import('../src/services/simulator.js').simulator;
let rankCandidates: typeof import('../src/services/dispatch.js').rankCandidates;

beforeAll(async () => {
  const index = await import('../src/db/index.js');
  const { migrate } = await import('../src/db/schema.js');
  const { seedDatabase } = await import('../src/db/seed.js');
  const { hydratePresence } = await import('../src/services/presence.js');
  const database = await index.openDatabase({ dir: null });
  await migrate(database);
  await seedDatabase(database, { history: true, bots: 4 });
  await hydratePresence();
  db = index.db as unknown as Db;
  simulator = (await import('../src/services/simulator.js')).simulator;
  rankCandidates = (await import('../src/services/dispatch.js')).rankCandidates;
});

afterAll(async () => {
  simulator?.shutdown();
  await db?.close();
});

const CASH = `SELECT p.id, p.is_bot, p.cash_limit,
                     COALESCE((SELECT -SUM(w.amount) FROM wallet_txns w
                                WHERE w.partner_id = p.id AND w.type IN ('cash_collected', 'cash_deposit')), 0)::int AS cash
                FROM partners p`;
const cashOf = async (id: string) => (await db.query(`${CASH} WHERE p.id = $1`, [id]))[0].cash as number;
const cashJobAt = (lat: number, lng: number) => ({
  service_key: 'diagnostics',
  lat,
  lng,
  payment_pref: 'cash',
  device_brand: 'HP',
  labour_price: 299,
  priority: 'normal',
});

describe('cash limits', () => {
  it('seeds every technician under half their cash limit', async () => {
    const rows = await db.query(`${CASH} WHERE p.kyc_status = 'verified'`);
    expect(rows.filter((r) => r.is_bot).length).toBe(4);
    for (const r of rows) expect(r.cash).toBeLessThan(r.cash_limit * 0.5);
    const kinds = await db.query(
      `SELECT DISTINCT type FROM wallet_txns w JOIN partners p ON p.id = w.partner_id
        WHERE p.is_bot = true AND type IN ('cash_collected', 'cash_deposit')`,
    );
    expect(kinds.map((k) => k.type).sort()).toEqual(['cash_collected', 'cash_deposit']);
  });

  it('settles bot cash on startup so bots take cash bookings again', async () => {
    const [bot] = await db.query(
      `SELECT id, last_lat, last_lng FROM partners WHERE is_bot = true AND kyc_status = 'verified' ORDER BY code LIMIT 1`,
    );
    // what the live demo had piled up: far more cash than the limit
    await db.query(`INSERT INTO wallet_txns (partner_id, type, amount, note) VALUES ($1, 'cash_collected', -30000, 'test')`, [bot.id]);
    await db.query(`UPDATE partners SET duty = 'online' WHERE id = $1`, [bot.id]);
    const job = cashJobAt(bot.last_lat, bot.last_lng);

    const before = await rankCandidates(job, { radiusKm: 20 });
    expect(before.map((c) => c.partnerId)).not.toContain(bot.id);

    await simulator.init();
    expect(await cashOf(bot.id)).toBe(0);
    const after = await rankCandidates(job, { radiusKm: 20 });
    expect(after.map((c) => c.partnerId)).toContain(bot.id);
  });

  it('lets a bot keep small amounts of cash', async () => {
    const [bot] = await db.query(`SELECT id FROM partners WHERE is_bot = true AND kyc_status = 'verified' ORDER BY code LIMIT 1`);
    const start = await cashOf(bot.id);
    await db.query(`INSERT INTO wallet_txns (partner_id, type, amount, note) VALUES ($1, 'cash_collected', -1000, 'test')`, [bot.id]);
    await simulator.depositBotCash(bot.id);
    expect(await cashOf(bot.id)).toBe(start + 1000);
  });
});
