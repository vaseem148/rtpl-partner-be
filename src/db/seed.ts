/**
 * Demo data: an ops admin, a hero technician with 30 days of realistic history,
 * a technician awaiting KYC, and bot technicians that the simulator drives.
 */
import {
  CUSTOMER_NAMES,
  DEVICE_BRANDS,
  PART_MAP,
  SERVICES,
  SKILLS,
  STARTER_KIT,
  STREETS,
  ZONES,
  ZONE_MAP,
  type ServiceDef,
  type ZoneDef,
} from '../config/catalog.js';
import type { Database, Queryable } from './index.js';
import { log } from '../lib/logger.js';
import { etaMinutes, randomPointNear } from '../lib/geo.js';
import {
  addDays,
  addMinutes,
  addSeconds,
  chance,
  istAt,
  istDayKey,
  istDayStart,
  istHour,
  istWeekStart,
  numericCode,
  pick,
  rand,
  randInt,
  uid,
  urlToken,
  weightedPick,
} from '../lib/util.js';
import { partnerEarning } from '../services/pricing.js';
import { ensureSlots } from '../services/slots.js';

export const DEMO = {
  adminPhone: '9000000001',
  partnerPhone: '9876543210',
  pendingPartnerPhone: '9876500000',
};

const BOT_NAMES = [
  'Arun Prakash',
  'Suresh Kumar',
  'Priya Dharshini',
  'Vignesh Ramesh',
  'Lokesh Babu',
  'Sathish Kannan',
  'Naveen Raj',
  'Deepak Selvam',
  'Fathima Begum',
  'Imran Sheriff',
  'Ganesh Murthy',
  'Saravanan Pandian',
  'Yogesh Anand',
  'Mohan Das',
  'Rahul Varma',
  'Ajay Krishnan',
  'Bharath Sekar',
  'Kishore Balan',
  'Nandhini Ravi',
  'Joseph Antony',
];

const ALL_SKILLS = SKILLS.map((s) => s.key);
/** Bots carry more cash than people before the hub asks for it. */
const cashLimitFor = (p: { isBot: boolean }) => (p.isBot ? 8000 : 5000);
/** Seeded technicians deposit once their cash passes this share of the limit. */
const CASH_DEPOSIT_SHARE = 0.5;

async function bulkInsert(q: Queryable, table: string, columns: string[], rows: unknown[][], chunk = 150) {
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const tuples = slice.map((row) => {
      const ph = row.map((v) => {
        params.push(v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) ? JSON.stringify(v) : v);
        return `$${params.length}`;
      });
      return `(${ph.join(', ')})`;
    });
    await q.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}`, params);
  }
}

interface PartnerSeed {
  id: string;
  name: string;
  phone: string;
  code: string;
  zone: ZoneDef;
  skills: string[];
  brands: string[];
  tier: string;
  rating: number;
  isBot: boolean;
  kyc: string;
  vehicle: string;
}

interface HistJob {
  id: string;
  partnerId: string;
  customerId: string;
  service: ServiceDef;
  createdAt: Date;
  status: 'completed' | 'cancelled';
  row: unknown[];
  events: unknown[][];
  completedAt: Date | null;
  earning: number;
  total: number;
  method: string;
  tip: number;
  rating: number | null;
}

export async function seedDatabase(database: Database, opts: { history?: boolean; bots?: number } = {}) {
  const existing = await database.one<{ n: number }>(`SELECT count(*)::int AS n FROM users`);
  if ((existing?.n ?? 0) > 0) return false;
  const started = Date.now();
  const history = opts.history ?? true;
  const botCount = Math.min(BOT_NAMES.length, opts.bots ?? 14);

  await database.tx(async (q) => {
    // ── people ────────────────────────────────────────────────────────────
    const adminId = uid();
    await q.query(`INSERT INTO users (id, role, phone, name, email) VALUES ($1, 'admin', $2, 'Ops Control', 'ops@fixgo.dev')`, [
      adminId,
      DEMO.adminPhone,
    ]);

    const guindy = ZONE_MAP.get('guindy')!;
    const partners: PartnerSeed[] = [
      {
        id: uid(),
        name: 'Karthik Raja',
        phone: DEMO.partnerPhone,
        code: 'FGP-1001',
        zone: guindy,
        skills: ALL_SKILLS,
        brands: ['HP', 'Dell', 'Lenovo', 'ASUS', 'Acer'],
        tier: 'gold',
        rating: 4.84,
        isBot: false,
        kyc: 'verified',
        vehicle: 'TN 09 BX 4821',
      },
      {
        id: uid(),
        name: 'Sanjay Mani',
        phone: DEMO.pendingPartnerPhone,
        code: 'FGP-1002',
        zone: ZONE_MAP.get('velachery')!,
        skills: ['diagnostics', 'upgrade', 'software', 'keyboard'],
        brands: ['HP', 'Lenovo'],
        tier: 'bronze',
        rating: 5,
        isBot: false,
        kyc: 'pending',
        vehicle: 'TN 22 CK 1180',
      },
    ];
    for (let i = 0; i < botCount; i++) {
      const zone = ZONES[i % ZONES.length];
      const extra = [...ALL_SKILLS].filter((s) => s !== 'diagnostics').sort(() => Math.random() - 0.5);
      partners.push({
        id: uid(),
        name: BOT_NAMES[i],
        phone: `98400000${String(i + 10).padStart(2, '0')}`,
        code: `FGP-${2001 + i}`,
        zone,
        skills: ['diagnostics', ...extra.slice(0, randInt(4, 8))],
        brands: [...DEVICE_BRANDS].sort(() => Math.random() - 0.5).slice(0, randInt(2, 5)).map((b) => b.name),
        tier: pick(['silver', 'silver', 'gold', 'gold', 'platinum', 'bronze']),
        rating: Math.round(rand(4.3, 4.95) * 100) / 100,
        isBot: true,
        kyc: 'verified',
        vehicle: `TN ${randInt(1, 22).toString().padStart(2, '0')} ${pick(['AB', 'BK', 'CJ', 'DM', 'EZ'])} ${randInt(1000, 9999)}`,
      });
    }

    await bulkInsert(
      q,
      'users',
      ['id', 'role', 'phone', 'name', 'email', 'created_at'],
      partners.map((p) => [
        p.id,
        'partner',
        p.phone,
        p.name,
        p.isBot ? null : `${p.name.split(' ')[0].toLowerCase()}@fixgo.dev`,
        addDays(new Date(), -randInt(120, 400)).toISOString(),
      ]),
    );
    await bulkInsert(
      q,
      'partners',
      [
        'id', 'code', 'home_zone', 'vehicle_type', 'vehicle_number', 'skills', 'brands', 'languages', 'kyc_status', 'tier',
        'rating_avg', 'rating_count', 'last_lat', 'last_lng', 'last_seen_at', 'settings', 'bank', 'is_bot', 'joined_at', 'cash_limit',
      ],
      partners.map((p) => {
        const pos = randomPointNear(p.zone, 0.2, 1.2);
        return [
          p.id,
          p.code,
          p.zone.key,
          chance(0.85) ? 'bike' : 'scooter',
          p.vehicle,
          p.skills,
          p.brands,
          p.isBot ? ['Tamil', 'English'] : ['Tamil', 'English', 'Hindi'],
          p.kyc,
          p.tier,
          p.rating,
          0,
          pos.lat,
          pos.lng,
          new Date().toISOString(),
          {
            sound: true,
            vibration: true,
            navigationApp: 'google',
            language: 'en',
            shareLiveLocation: true,
            promoNotifications: false,
            privacyMode: false,
            autoNavigate: true,
            darkMode: true,
          },
          p.isBot
            ? null
            : {
                accountName: p.name,
                bankName: 'HDFC Bank',
                accountMasked: `XXXX${randInt(1000, 9999)}`,
                ifsc: 'HDFC0001234',
                upi: `${p.name.split(' ')[0].toLowerCase()}.${p.name.split(' ')[1]?.toLowerCase() ?? 'fix'}@okhdfc`,
              },
          p.isBot,
          addDays(new Date(), -randInt(150, 420)).toISOString(),
          cashLimitFor(p),
        ];
      }),
    );

    // documents for humans
    const docs: unknown[][] = [];
    for (const p of partners.filter((x) => !x.isBot)) {
      const status = p.kyc === 'verified' ? 'verified' : 'pending';
      docs.push(
        [uid(), p.id, 'aadhaar', 'Aadhaar card', `XXXX XXXX ${randInt(1000, 9999)}`, status],
        [uid(), p.id, 'pan', 'PAN card', `XXXXX${randInt(1000, 9999)}X`, status],
        [uid(), p.id, 'license', 'Driving licence', `TN09 2019000${randInt(1000, 9999)}`, status],
        [uid(), p.id, 'bank', 'Bank account proof', 'HDFC ••••', status],
      );
      if (p.kyc === 'verified') {
        docs.push(
          [uid(), p.id, 'certification', 'HP Certified Field Engineer', 'HPCFE-2024-1182', 'verified'],
          [uid(), p.id, 'certification', 'Dell Hardware Technician L2', 'DHT2-77812', 'verified'],
        );
      }
    }
    await bulkInsert(q, 'partner_documents', ['id', 'partner_id', 'type', 'label', 'number_masked', 'status'], docs);

    // kits
    const kitRows: unknown[][] = [];
    for (const p of partners) {
      for (const [sku, qty] of Object.entries(STARTER_KIT)) {
        const n = p.isBot ? randInt(1, qty + 1) : qty;
        kitRows.push([p.id, sku, n]);
      }
    }
    await bulkInsert(q, 'partner_inventory', ['partner_id', 'sku', 'qty'], kitRows, 300);

    // customers
    const customers = CUSTOMER_NAMES.flatMap((name, i) => [
      [uid(), name, `9${String(800000000 + i * 7919).padStart(9, '0')}`],
      [uid(), name.split(' ').reverse().join(' '), `8${String(700000000 + i * 104729).slice(0, 9)}`],
    ]);
    await bulkInsert(q, 'customers', ['id', 'name', 'phone'], customers);

    await ensureSlots(q);

    if (history) await seedHistory(q, partners, customers.map((c) => c[0] as string));

    // book a couple of slots for the hero technician
    const hero = partners[0];
    const todayKey = istDayKey();
    const tomorrowKey = istDayKey(addDays(new Date(), 1));
    for (const id of [`guindy-${todayKey}-evening`, `velachery-${tomorrowKey}-morning`, `guindy-${tomorrowKey}-evening`]) {
      await q.query(`INSERT INTO slot_bookings (slot_id, partner_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, hero.id]);
    }

    // inbox
    const inbox: unknown[][] = [
      [hero.id, 'system', 'Welcome back, Karthik 👋', 'Go online to start receiving repair requests near Guindy.', addMinutes(new Date(), -5)],
      [hero.id, 'incentive', 'Evening rush is live tonight 🔥', 'Complete 2 jobs between 6 PM and 10 PM to earn ₹200 extra.', addMinutes(new Date(), -90)],
      [hero.id, 'shift', 'Slot confirmed', 'Your Evening rush slot in Guindy is confirmed. Bonus per job applies.', addMinutes(new Date(), -240)],
      [hero.id, 'system', 'New: Doorstep data recovery', 'Data recovery jobs now pay 78% labour share for Gold partners.', addDays(new Date(), -2)],
    ];
    await bulkInsert(
      q,
      'notifications',
      ['user_id', 'type', 'title', 'body', 'created_at'],
      inbox.map((n) => [n[0], n[1], n[2], n[3], (n[4] as Date).toISOString()]),
    );
  });

  log.ok(`Seeded demo data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return true;
}

async function seedHistory(q: Queryable, partners: PartnerSeed[], customerIds: string[]) {
  const now = new Date();
  const today = istDayStart(now);
  const jobs: HistJob[] = [];
  const offers: unknown[][] = [];
  const txns: unknown[][] = [];
  const sessions: unknown[][] = [];
  const awards: unknown[][] = [];
  const payouts: unknown[][] = [];

  const workers = partners.filter((p) => p.kyc === 'verified');
  for (const p of workers) {
    const hero = !p.isBot;
    const span = hero ? 30 : 21;
    for (let d = span; d >= 0; d--) {
      const day = addDays(today, -d);
      if (d > 0 && chance(hero ? 0.12 : 0.2)) continue; // day off
      const start = istAt(day, randInt(8, 10), randInt(0, 50));
      let end = istAt(day, randInt(18, 21), randInt(0, 59));
      if (d === 0) {
        // today: only history that already happened
        const cutoff = addMinutes(now, -40);
        if (cutoff <= addMinutes(start, 60)) continue;
        if (end > cutoff) end = cutoff;
      }
      sessions.push([p.id, start.toISOString(), end.toISOString()]);

      const target = d === 0 ? randInt(1, 3) : hero ? weightedPick([3, 4, 5, 6, 7, 8, 9], (n) => ({ 3: 1, 4: 2, 5: 3, 6: 3, 7: 2, 8: 1.5, 9: 0.6 })[n] ?? 1) : randInt(2, 6);
      let cursor = addMinutes(start, randInt(5, 40));
      for (let k = 0; k < target; k++) {
        const service = weightedPick(SERVICES, (s) => (p.skills.includes(s.skill) || s.skill === 'diagnostics' ? s.demandWeight : 0));
        const duration = service.durationMin + randInt(-10, 25);
        const eta = randInt(8, 26);
        const created = cursor;
        const accepted = addSeconds(created, randInt(12, 70));
        const tripStart = addSeconds(accepted, randInt(40, 200));
        const arrived = addMinutes(tripStart, eta);
        const workStart = addMinutes(arrived, randInt(2, 5));
        const finished = addMinutes(workStart, Math.max(15, duration));
        const completed = addMinutes(finished, randInt(2, 6));
        if (completed > end) break;
        cursor = addMinutes(completed, randInt(10, 55));

        const zone = hero ? weightedPick(ZONES, (z) => (['guindy', 'velachery', 'tnagar', 'adyar', 'perungudi', 'porur', 'nungambakkam'].includes(z.key) ? z.demand : 0.05)) : p.zone;
        const point = randomPointNear(zone, 0.2, 2);
        const brand = weightedPick(DEVICE_BRANDS, (b) => b.weight);
        const surge = chance(0.25) ? pick([1.1, 1.2, 1.2, 1.3, 1.4]) : 1;
        const labour = Math.round(service.labour * surge);
        const visit = Math.round(199 * surge);
        const express = chance(0.1);
        const withPart = service.suggestedParts.length > 0 && chance(0.72);
        const partSku = withPart ? pick(service.suggestedParts) : null;
        const part = partSku ? PART_MAP.get(partSku)! : null;
        const partsTotal = part?.price ?? 0;
        const total = labour + partsTotal + (express ? 149 : 0);
        const tripKm = Math.round(rand(0.8, 6.5) * 10) / 10;
        const cancelled = chance(hero ? 0.04 : 0.07);
        const breakdown = partnerEarning({ labour, partsTotal, tripKm, tier: p.tier, priority: express ? 'express' : 'normal' });
        const method = weightedPick(['cash', 'upi', 'online'], (m) => ({ cash: 38, upi: 27, online: 35 })[m] ?? 1);
        const rating = cancelled ? null : weightedPick([5, 4, 3], (r) => ({ 5: hero ? 80 : 70, 4: hero ? 17 : 24, 3: 3 })[r] ?? 1);
        const tip = !cancelled && chance(hero ? 0.22 : 0.12) ? pick([20, 30, 50, 50, 100]) : 0;
        const id = uid();
        const customerId = pick(customerIds);
        const quote = part
          ? {
              version: 1,
              items: [{ sku: part.sku, name: part.name, qty: 1, unitPrice: part.price, amount: part.price, inKit: true }],
              labour,
              partsTotal,
              total,
              status: 'approved',
              sentAt: addMinutes(workStart, 8).toISOString(),
              decidedAt: addMinutes(workStart, 11).toISOString(),
              decidedBy: 'customer',
            }
          : null;
        const feedback = rating && rating >= 5 && chance(0.35) ? pick(['Excellent service!', 'Very quick and polite', 'Fixed it in no time 👍', 'Explained everything clearly']) : rating === 3 ? 'Took longer than expected' : null;
        const status = cancelled ? 'cancelled' : 'completed';
        const cancelAt = addMinutes(accepted, randInt(2, 8));

        jobs.push({
          id,
          partnerId: p.id,
          customerId,
          service,
          createdAt: created,
          status,
          completedAt: cancelled ? null : completed,
          earning: cancelled ? 0 : breakdown.total,
          total: cancelled ? 0 : total,
          method,
          tip,
          rating,
          row: [
            id,
            '', // code filled later
            urlToken(12),
            customerId,
            service.key,
            brand.name,
            pick(brand.models),
            pick(service.issues),
            `${randInt(1, 220)}, ${pick(STREETS)}, ${zone.name}, Chennai ${zone.pincode}`,
            zone.key,
            point.lat,
            point.lng,
            express ? 'express' : 'normal',
            method === 'online' ? 'online' : 'cash',
            status,
            p.id,
            surge,
            labour,
            visit,
            cancelled ? 0 : partsTotal,
            cancelled ? 0 : total,
            cancelled ? 0 : breakdown.total,
            cancelled ? null : breakdown,
            tripKm,
            numericCode(4),
            numericCode(4),
            addMinutes(accepted, eta + 10).toISOString(),
            cancelled ? null : { checks: { power: 'ok', display: service.skill === 'display' ? 'issue' : 'ok', battery: service.skill === 'power' ? 'issue' : 'ok' }, notes: '', serial: `5CD${randInt(1000000, 9999999)}`, updatedAt: workStart.toISOString() },
            cancelled ? null : quote,
            cancelled ? null : method,
            cancelled ? 'pending' : 'paid',
            rating,
            feedback,
            tip,
            cancelled ? null : rating && rating >= 4 ? 5 : 4,
            cancelled ? pick(['Customer not reachable', 'Customer cancelled: fixed it myself', 'Customer rescheduled']) : null,
            cancelled ? 'customer' : null,
            1,
            'simulator',
            created.toISOString(),
            accepted.toISOString(),
            cancelled ? null : tripStart.toISOString(),
            cancelled ? null : arrived.toISOString(),
            cancelled ? null : workStart.toISOString(),
            cancelled || !quote ? null : quote.sentAt,
            cancelled || !quote ? null : quote.decidedAt,
            cancelled ? null : finished.toISOString(),
            cancelled ? null : completed.toISOString(),
            cancelled ? cancelAt.toISOString() : null,
            (cancelled ? cancelAt : completed).toISOString(),
          ],
          events: cancelled
            ? [
                [id, 'created', 'Booking confirmed, finding the nearest technician', 'customer', created.toISOString()],
                [id, 'accepted', `${p.name} accepted the job`, 'partner', accepted.toISOString()],
                [id, 'cancelled', 'Booking cancelled by customer', 'customer', cancelAt.toISOString()],
              ]
            : [
                [id, 'created', 'Booking confirmed, finding the nearest technician', 'customer', created.toISOString()],
                [id, 'accepted', `${p.name} accepted the job (${tripKm} km away)`, 'partner', accepted.toISOString()],
                [id, 'arrived', 'Technician arrived', 'partner', arrived.toISOString()],
                ...(quote ? [[id, 'quote_approved', `Quote approved (₹${total.toLocaleString('en-IN')}), repair started`, 'customer', quote.decidedAt]] : []),
                [id, 'completed', `Payment received via ${method === 'cash' ? 'cash' : method === 'upi' ? 'UPI' : 'online payment'} (₹${total.toLocaleString('en-IN')}), job completed 🎉`, 'partner', completed.toISOString()],
              ],
        });

        offers.push([uid(), id, p.id, 1, rand(0.55, 0.92), null, tripKm, etaMinutes(tripKm), breakdown.total, cancelled ? 'cancelled' : 'accepted', created.toISOString(), addSeconds(created, 30).toISOString(), accepted.toISOString()]);
        // occasional declined / missed offers before this one (for acceptance stats)
        if (chance(hero ? 0.12 : 0.15)) {
          offers.push([uid(), id, p.id, 1, rand(0.4, 0.7), null, tripKm + 2, etaMinutes(tripKm + 2), breakdown.total - 20, chance(0.6) ? 'rejected' : 'expired', addMinutes(created, -3).toISOString(), addMinutes(created, -2.5).toISOString(), addMinutes(created, -2.6).toISOString()]);
        }

        if (!cancelled) {
          txns.push([p.id, 'job_earning', breakdown.total, id, `${service.name}`, completed.toISOString()]);
          if (method === 'cash') txns.push([p.id, 'cash_collected', -total, id, 'Cash collected', completed.toISOString()]);
          if (tip) txns.push([p.id, 'tip', tip, id, 'Tip from customer', addMinutes(completed, 9).toISOString()]);
        }
      }

      // daily incentives (hero only – keeps bots light)
      if (hero) {
        const done = jobs.filter((j) => j.partnerId === p.id && j.status === 'completed' && j.completedAt && istDayKey(j.completedAt) === istDayKey(day));
        const rules: [string, number, number, string][] = [
          ['daily_3', 3, 150, 'Warm-up bonus'],
          ['daily_6', 6, 400, 'Pro run bonus'],
          ['daily_9', 9, 800, 'Legend day bonus'],
        ];
        for (const [rule, target, reward, note] of rules) {
          if (done.length >= target) {
            const at = done[target - 1].completedAt!;
            awards.push([p.id, rule, istDayKey(day), reward, at.toISOString()]);
            txns.push([p.id, 'incentive', reward, null, note, at.toISOString()]);
          }
        }
        const peak = done.filter((j) => {
          const h = istHour(j.completedAt!);
          return h >= 18 && h < 22;
        });
        if (peak.length >= 2) {
          awards.push([p.id, 'peak_2', istDayKey(day), 200, peak[1].completedAt!.toISOString()]);
          txns.push([p.id, 'incentive', 200, null, 'Evening rush bonus', peak[1].completedAt!.toISOString()]);
        }
      }
    }

    {
      // Cash goes to the hub every 2-3 days, or sooner once it passes half the cash limit,
      // so nobody starts the demo blocked from cash jobs. Weekly payouts on Mondays (hero only).
      const limit = cashLimitFor(p);
      const mine = txns.filter((t) => t[0] === p.id).sort((a, b) => String(a[5]).localeCompare(String(b[5])));
      let cash = 0;
      let balance = 0;
      let lastDeposit = addDays(today, -31);
      const extra: unknown[][] = [];
      for (let d = 30; d >= 1; d--) {
        const dayEnd = addDays(today, -d + 1);
        const dayTx = mine.filter((t) => new Date(String(t[5])) < dayEnd && new Date(String(t[5])) >= addDays(dayEnd, -1));
        for (const t of dayTx) {
          balance += t[2] as number;
          if (t[1] === 'cash_collected') cash += -(t[2] as number);
        }
        const at = addMinutes(dayEnd, -150); // ~21:30 IST
        const due = (dayEnd.getTime() - lastDeposit.getTime()) / 86_400_000 >= randInt(2, 3);
        if (cash > 0 && (due || cash >= limit * CASH_DEPOSIT_SHARE)) {
          extra.push([p.id, 'cash_deposit', cash, null, 'Cash deposited at hub', at.toISOString()]);
          balance += cash;
          cash = 0;
          lastDeposit = dayEnd;
        }
        const weekday = new Date(dayEnd.getTime() - 86_400_000 + 330 * 60_000).getUTCDay();
        if (hero && weekday === 1 && balance > 500) {
          const payAt = addMinutes(addDays(dayEnd, -1), 11 * 60);
          const id = uid();
          payouts.push([id, p.id, balance, 'bank', 'paid', `UTR${randInt(100000000, 999999999)}`, payAt.toISOString(), addMinutes(payAt, 3).toISOString()]);
          extra.push([p.id, 'payout', -balance, null, 'Weekly payout · Bank', payAt.toISOString()]);
          balance = 0;
        }
      }
      // today's jobs are not covered above: settle them too if they pushed cash past half the limit
      for (const t of mine) if (new Date(String(t[5])) >= today && t[1] === 'cash_collected') cash += -(t[2] as number);
      if (cash > 0 && cash >= limit * CASH_DEPOSIT_SHARE) {
        const last = mine.length ? new Date(String(mine[mine.length - 1][5])).getTime() : now.getTime();
        const at = new Date(Math.min(now.getTime() - 60_000, last + 10 * 60_000));
        extra.push([p.id, 'cash_deposit', cash, null, 'Cash deposited at hub', at.toISOString()]);
      }
      txns.push(...extra);
    }
  }

  // job codes in chronological order
  jobs.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const codes = await q.query<{ n: number }>(`SELECT nextval('job_code_seq')::int AS n FROM generate_series(1, $1)`, [jobs.length]);
  jobs.forEach((j, i) => (j.row[1] = `FG${codes[i].n}`));

  await bulkInsert(
    q,
    'jobs',
    [
      'id', 'code', 'tracking_token', 'customer_id', 'service_key', 'device_brand', 'device_model', 'issue', 'address', 'zone',
      'lat', 'lng', 'priority', 'payment_pref', 'status', 'partner_id', 'surge', 'labour_price', 'visit_fee', 'parts_total',
      'total_amount', 'partner_earning', 'earning_breakdown', 'trip_km', 'start_otp', 'end_otp', 'promised_eta_at', 'diagnosis',
      'quote', 'payment_method', 'payment_status', 'customer_rating', 'customer_feedback', 'tip', 'partner_rating', 'cancel_reason',
      'cancelled_by', 'dispatch_attempts', 'source', 'created_at', 'accepted_at', 'trip_started_at', 'arrived_at', 'work_started_at',
      'quote_sent_at', 'quote_decided_at', 'finished_at', 'completed_at', 'cancelled_at', 'updated_at',
    ],
    jobs.map((j) => j.row),
    80,
  );
  await bulkInsert(q, 'job_events', ['job_id', 'type', 'message', 'actor', 'created_at'], jobs.flatMap((j) => j.events), 300);
  await bulkInsert(
    q,
    'job_offers',
    ['id', 'job_id', 'partner_id', 'attempt', 'score', 'score_detail', 'distance_km', 'eta_min', 'earning', 'status', 'offered_at', 'expires_at', 'responded_at'],
    offers,
    200,
  );
  await bulkInsert(q, 'wallet_txns', ['partner_id', 'type', 'amount', 'job_id', 'note', 'created_at'], txns, 300);
  await bulkInsert(q, 'duty_sessions', ['partner_id', 'started_at', 'ended_at'], sessions, 300);
  if (awards.length) await bulkInsert(q, 'incentive_awards', ['partner_id', 'rule_id', 'period_key', 'amount', 'created_at'], awards);
  if (payouts.length) {
    await bulkInsert(q, 'payouts', ['id', 'partner_id', 'amount', 'method', 'status', 'reference', 'requested_at', 'processed_at'], payouts);
  }

  // roll up partner counters from history
  await q.query(
    `UPDATE partners p SET
        jobs_completed = s.n + CASE WHEN p.is_bot THEN 0 ELSE 0 END,
        rating_count = s.rc,
        rating_avg = CASE WHEN s.rc > 0 THEN s.ra ELSE p.rating_avg END
       FROM (SELECT partner_id, count(*) FILTER (WHERE status = 'completed')::int AS n,
                    count(customer_rating)::int AS rc, COALESCE(AVG(customer_rating), 5)::float8 AS ra
               FROM jobs GROUP BY partner_id) s
      WHERE s.partner_id = p.id`,
  );
  // bots carry a longer career than the 3 weeks we generate
  await q.query(`UPDATE partners SET jobs_completed = jobs_completed + (random() * 260)::int + 40 WHERE is_bot = true`);
  // hero technician lifetime
  await q.query(`UPDATE partners SET jobs_completed = jobs_completed + 96 WHERE code = 'FGP-1001'`);

  // weekly champion bonus for hero weeks above 30 jobs
  const weekly = new Map<string, number>();
  for (const j of jobs) {
    if (j.status !== 'completed' || partners[0].id !== j.partnerId || !j.completedAt) continue;
    const key = istDayKey(istWeekStart(j.completedAt));
    weekly.set(key, (weekly.get(key) ?? 0) + 1);
  }
  for (const [key, n] of weekly) {
    if (n >= 30 && key !== istDayKey(istWeekStart())) {
      const at = addDays(new Date(`${key}T00:00:00.000Z`), 6).toISOString();
      await q.query(`INSERT INTO incentive_awards (partner_id, rule_id, period_key, amount, created_at) VALUES ($1, 'weekly_30', $2, 2000, $3)`, [
        partners[0].id,
        `W${key}`,
        at,
      ]);
      await q.query(`INSERT INTO wallet_txns (partner_id, type, amount, note, created_at) VALUES ($1, 'incentive', 2000, 'Weekly champion bonus', $2)`, [
        partners[0].id,
        at,
      ]);
    }
  }
}
