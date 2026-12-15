/**
 * Shift slots (Zepto-style): technicians book time blocks in a zone and earn a per-job
 * bonus for jobs completed inside a booked slot.
 */
import { ZONES, ZONE_MAP } from '../config/catalog.js';
import { db, type Queryable } from '../db/index.js';
import { conflict, notFound } from '../lib/http.js';
import { addDays, iso, istAt, istDayKey, istDayStart } from '../lib/util.js';

const BLOCKS = [
  { key: 'morning', label: 'Morning', start: 9, end: 13, bonus: 15, demand: 'medium' },
  { key: 'afternoon', label: 'Afternoon', start: 13, end: 17, bonus: 10, demand: 'low' },
  { key: 'evening', label: 'Evening rush', start: 17, end: 21, bonus: 30, demand: 'high' },
] as const;

/** Make sure slots exist for today + the next 6 days (idempotent). */
export async function ensureSlots(q: Queryable = db) {
  const today = istDayStart();
  const values: unknown[] = [];
  const tuples: string[] = [];
  let i = 0;
  for (let d = 0; d < 7; d++) {
    const day = addDays(today, d);
    const key = istDayKey(day);
    for (const zone of ZONES) {
      for (const b of BLOCKS) {
        const weekend = [0, 6].includes(new Date(day.getTime() + 330 * 60_000).getUTCDay());
        const boost = zone.demand >= 1.2 ? 1.5 : zone.demand < 0.9 ? 0.7 : 1;
        const demand = zone.demand >= 1.3 && b.key === 'evening' ? 'very_high' : b.demand;
        tuples.push(`($${++i}, $${++i}, $${++i}, $${++i}, $${++i}, $${++i}, $${++i})`);
        values.push(
          `${zone.key}-${key}-${b.key}`,
          zone.key,
          istAt(day, b.start).toISOString(),
          istAt(day, b.end).toISOString(),
          Math.max(3, Math.round(6 * zone.demand)),
          Math.round(b.bonus * boost * (weekend ? 1.3 : 1)),
          demand,
        );
      }
    }
  }
  await q.query(
    `INSERT INTO slots (id, zone, starts_at, ends_at, capacity, bonus_per_job, demand) VALUES ${tuples.join(', ')}
     ON CONFLICT (id) DO NOTHING`,
    values,
  );
}

export async function listSlots(partnerId: string, zone?: string) {
  await ensureSlots();
  const rows = await db.query(
    `SELECT s.*,
            (SELECT count(*)::int FROM slot_bookings b WHERE b.slot_id = s.id) AS booked,
            EXISTS (SELECT 1 FROM slot_bookings b WHERE b.slot_id = s.id AND b.partner_id = $1) AS mine
       FROM slots s
      WHERE s.ends_at > now() AND s.starts_at < now() + interval '7 days'
        ${zone ? 'AND s.zone = $2' : ''}
      ORDER BY s.starts_at, s.zone`,
    zone ? [partnerId, zone] : [partnerId],
  );
  return rows.map((s) => ({
    id: s.id,
    zone: s.zone,
    zoneName: ZONE_MAP.get(s.zone)?.name ?? s.zone,
    day: istDayKey(new Date(s.starts_at)),
    startsAt: iso(s.starts_at),
    endsAt: iso(s.ends_at),
    capacity: s.capacity,
    booked: s.booked,
    mine: s.mine,
    full: s.booked >= s.capacity,
    bonusPerJob: s.bonus_per_job,
    demand: s.demand,
    live: new Date(s.starts_at) <= new Date() && new Date(s.ends_at) > new Date(),
  }));
}

export async function bookSlot(partnerId: string, slotId: string) {
  await db.tx(async (q) => {
    const s = await q.one(`SELECT * FROM slots WHERE id = $1 FOR UPDATE`, [slotId]);
    if (!s) throw notFound('Slot not found');
    if (new Date(s.ends_at) < new Date()) throw conflict('This slot has already ended');
    const booked = await q.one(`SELECT count(*)::int AS n FROM slot_bookings WHERE slot_id = $1`, [slotId]);
    if ((booked?.n ?? 0) >= s.capacity) throw conflict('Slot is full, try another zone or time', 'slot_full');
    const overlap = await q.one(
      `SELECT 1 FROM slot_bookings b JOIN slots x ON x.id = b.slot_id
        WHERE b.partner_id = $1 AND x.starts_at < $3 AND x.ends_at > $2 LIMIT 1`,
      [partnerId, new Date(s.starts_at).toISOString(), new Date(s.ends_at).toISOString()],
    );
    if (overlap) throw conflict('You already have a slot booked at this time', 'slot_overlap');
    await q.query(`INSERT INTO slot_bookings (slot_id, partner_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [slotId, partnerId]);
  });
}

export async function cancelSlot(partnerId: string, slotId: string) {
  await db.query(`DELETE FROM slot_bookings WHERE slot_id = $1 AND partner_id = $2`, [slotId, partnerId]);
}

export async function nextBookedSlot(partnerId: string) {
  const s = await db.one(
    `SELECT s.* FROM slot_bookings b JOIN slots s ON s.id = b.slot_id
      WHERE b.partner_id = $1 AND s.ends_at > now() ORDER BY s.starts_at LIMIT 1`,
    [partnerId],
  );
  if (!s) return null;
  return {
    id: s.id,
    zone: s.zone,
    zoneName: ZONE_MAP.get(s.zone)?.name ?? s.zone,
    startsAt: iso(s.starts_at),
    endsAt: iso(s.ends_at),
    bonusPerJob: s.bonus_per_job,
    live: new Date(s.starts_at) <= new Date(),
  };
}

/** Bonus per job for a slot the technician booked that covers `at` (0 if none). */
export async function activeSlotBonus(q: Queryable, partnerId: string, at = new Date()) {
  const s = await q.one(
    `SELECT s.bonus_per_job FROM slot_bookings b JOIN slots s ON s.id = b.slot_id
      WHERE b.partner_id = $1 AND s.starts_at <= $2 AND s.ends_at > $2
      ORDER BY s.bonus_per_job DESC LIMIT 1`,
    [partnerId, at.toISOString()],
  );
  return (s?.bonus_per_job as number) ?? 0;
}
