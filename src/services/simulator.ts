/**
 * Demo simulator – makes the marketplace feel alive without real customers:
 *  • bot technicians roam their zones, accept offers and work through jobs (accelerated)
 *  • a demand generator creates realistic bookings across the city
 *  • a "simulated customer" approves quotes, pays and rates on sim jobs
 *  • technicians can request a test job right next to them
 * Everything goes through the same services real users hit, so the simulator also
 * exercises the full production code path.
 */
import {
  CUSTOMER_NAMES,
  DEVICE_BRANDS,
  DIAGNOSIS_CHECKS,
  REJECT_REASONS,
  SERVICES,
  SERVICE_MAP,
  STREETS,
  ZONES,
  ZONE_MAP,
} from '../config/catalog.js';
import { env } from '../config/env.js';
import { db, withTx, type Row } from '../db/index.js';
import { haversineKm, moveToward, nearestZone, randomPointNear, type LatLng } from '../lib/geo.js';
import { conflict } from '../lib/http.js';
import { log } from '../lib/logger.js';
import { chance, pick, randInt, weightedPick } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { acceptOffer, onOffer, rejectOffer } from './dispatch.js';
import { onJobChange } from './jobBus.js';
import {
  arrive,
  collectPayment,
  createJob,
  decideQuote,
  finishJob,
  payOnline,
  rateByCustomer,
  saveDiagnosis,
  sendQuote,
  startTrip,
  verifyStartOtp,
} from './jobs.js';
import { setDuty } from './partners.js';
import { botIds, getActiveJob, getPosition, updatePosition } from './presence.js';
import { addTxn, walletSummary } from './wallet.js';

interface BotState {
  id: string;
  name: string;
  home: LatLng;
  waypoint: LatLng;
  pauseUntil: number;
}

const FEEDBACK = [
  'Very professional and quick!',
  'Explained the issue clearly. Laptop works like new.',
  'Came on time, neat work.',
  'Good service, slightly expensive parts.',
  'Super fast, saved my presentation 🙏',
  '',
  '',
];

const ROAM_SPEED = 7; // m/s while idle
const DRIVE_SPEED = 55; // m/s while en route (accelerated for demos)
/** Bots drop their cash at the hub once it passes this share of their cash limit. */
const BOT_DEPOSIT_SHARE = 0.5;

class Simulator {
  running = false;
  jobsPerMin = env.SIM_JOBS_PER_MIN;
  private bots = new Map<string, BotState>();
  private moveTimer: NodeJS.Timeout | null = null;
  private demandTimer: NodeJS.Timeout | null = null;
  private pending = new Set<NodeJS.Timeout>();
  private scheduled = new Set<string>(); // de-dupe "jobId:status" reactions
  private depositing = new Set<string>();
  private initialised = false;

  async init() {
    if (this.initialised) return;
    this.initialised = true;
    const rows = await db.query(
      `SELECT p.id, u.name, p.home_zone, p.last_lat, p.last_lng FROM partners p JOIN users u ON u.id = p.id WHERE p.is_bot = true`,
    );
    for (const r of rows) {
      const zone = ZONE_MAP.get(r.home_zone) ?? ZONES[0];
      const home = { lat: zone.lat, lng: zone.lng };
      this.bots.set(r.id, { id: r.id, name: r.name, home, waypoint: randomPointNear(home, 0.3, 2.2), pauseUntil: 0 });
      botIds.add(r.id);
      if (!getPosition(r.id)) {
        const p = r.last_lat != null ? { lat: r.last_lat, lng: r.last_lng } : randomPointNear(home, 0.2, 1.5);
        await updatePosition(r.id, p, { persistEveryMs: 0 });
      }
    }
    // Bots over their cash limit get no cash bookings, so settle any cash they carry from before.
    for (const id of this.bots.keys()) {
      try {
        await this.depositBotCash(id);
      } catch (err) {
        log.warn(`[sim] cash deposit failed: ${(err as Error).message}`);
      }
    }
    onOffer((partnerId, offer) => {
      if (this.bots.has(partnerId)) this.later(randInt(2, 6) * 1000, () => this.botRespond(partnerId, offer.id));
    });
    onJobChange((row) => this.onJob(row));
    // Movement runs whenever the process runs; idle bots only move while the sim is on.
    this.moveTimer = setInterval(() => void this.tick(), 1000);
    // Resume jobs that were mid-flight when the server last stopped.
    const inflight = await db.query(
      `SELECT j.* FROM jobs j JOIN partners p ON p.id = j.partner_id
        WHERE j.status IN ('assigned', 'arrived', 'diagnosing', 'awaiting_approval', 'repairing', 'payment_pending')
          AND (p.is_bot = true OR j.sim = true)`,
    );
    for (const row of inflight) this.onJob(row);
  }

  status() {
    return {
      running: this.running,
      jobsPerMin: this.jobsPerMin,
      bots: this.bots.size,
    };
  }

  async start(jobsPerMin?: number) {
    await this.init();
    if (jobsPerMin) this.jobsPerMin = Math.min(12, Math.max(0.2, jobsPerMin));
    if (this.running) {
      this.scheduleDemand();
      return this.status();
    }
    this.running = true;
    for (const bot of this.bots.values()) {
      try {
        await setDuty(bot.id, true, getPosition(bot.id) ?? bot.home);
      } catch {
        /* already busy */
      }
    }
    this.scheduleDemand();
    opsFeed('system', 'info', `Simulator started · ${this.bots.size} bot technicians · ${this.jobsPerMin} bookings/min`);
    emit(rooms.ops, 'ops:simulator', this.status());
    return this.status();
  }

  async stop() {
    this.running = false;
    if (this.demandTimer) clearTimeout(this.demandTimer);
    this.demandTimer = null;
    for (const bot of this.bots.values()) {
      try {
        await setDuty(bot.id, false);
      } catch {
        /* finishing a job – goes offline later */
      }
    }
    opsFeed('system', 'info', 'Simulator paused (bots finish their current jobs)');
    emit(rooms.ops, 'ops:simulator', this.status());
    return this.status();
  }

  shutdown() {
    this.running = false;
    if (this.moveTimer) clearInterval(this.moveTimer);
    if (this.demandTimer) clearTimeout(this.demandTimer);
    for (const t of this.pending) clearTimeout(t);
    this.pending.clear();
  }

  private later(ms: number, fn: () => Promise<unknown> | void) {
    const t = setTimeout(async () => {
      this.pending.delete(t);
      try {
        await fn();
      } catch (err) {
        const msg = (err as Error).message;
        if (!/no longer|not allowed|not waiting|no quote|nothing to pay|already|not found|expired|taken/i.test(msg)) {
          log.warn(`[sim] ${msg}`);
        }
      }
    }, ms);
    this.pending.add(t);
  }

  private scheduleDemand() {
    if (this.demandTimer) clearTimeout(this.demandTimer);
    if (!this.running) return;
    const base = 60_000 / this.jobsPerMin;
    const delay = base * (0.6 + Math.random() * 0.8);
    this.demandTimer = setTimeout(async () => {
      try {
        await this.createRandomJob();
      } catch (err) {
        log.warn(`[sim] booking failed: ${(err as Error).message}`);
      }
      this.scheduleDemand();
    }, delay);
  }

  async createRandomJob(near?: LatLng, forcePartnerId?: string) {
    const zone = weightedPick(ZONES, (z) => z.demand);
    const point = near ? randomPointNear(near, 0.4, 1.4) : randomPointNear(zone, 0.2, 2.2);
    const service = weightedPick(SERVICES, (s) => s.demandWeight);
    const brand = weightedPick(DEVICE_BRANDS, (b) => b.weight);
    const name = pick(CUSTOMER_NAMES);
    const nz = nearestZone(point);
    const area = nz ? `${nz.zone.name}, Chennai ${nz.zone.pincode}` : 'Near your location';
    return createJob(
      {
        customer: { name, phone: `9${randInt(100000000, 999999999)}` },
        serviceKey: service.key,
        deviceBrand: brand.name,
        deviceModel: pick(brand.models),
        issue: pick(service.issues),
        address: `${randInt(1, 220)}, ${pick(STREETS)}, ${area}`,
        lat: point.lat,
        lng: point.lng,
        priority: chance(0.12) ? 'express' : 'normal',
        paymentPref: chance(0.55) ? 'online' : 'cash',
      },
      { source: forcePartnerId ? 'partner_test' : 'simulator', sim: true, forcePartnerId },
    );
  }

  /** A technician asks for a demo job right next to them. */
  async testJobFor(partnerId: string) {
    const p = await db.one(`SELECT duty FROM partners WHERE id = $1`, [partnerId]);
    if (p?.duty !== 'online') throw conflict('Go online and finish your current job to receive a test job', 'not_available');
    const pending = await db.one(`SELECT 1 FROM job_offers WHERE partner_id = $1 AND status = 'pending'`, [partnerId]);
    if (pending) throw conflict('You already have an offer waiting', 'offer_pending');
    const pos = getPosition(partnerId);
    const row = await db.one(`SELECT last_lat, last_lng FROM partners WHERE id = $1`, [partnerId]);
    const near = pos ?? (row?.last_lat != null ? { lat: row.last_lat, lng: row.last_lng } : ZONES[0]);
    return this.createRandomJob(near, partnerId);
  }

  /** Deposits all of a bot's cash at the hub once it passes half its cash limit. */
  async depositBotCash(botId: string) {
    if (this.depositing.has(botId)) return;
    this.depositing.add(botId);
    try {
      await withTx(async (q) => {
        const w = await walletSummary(q, botId);
        if (w.cashInHand <= 0 || w.cashInHand < w.cashLimit * BOT_DEPOSIT_SHARE) return;
        await addTxn(q, botId, 'cash_deposit', w.cashInHand, { note: 'Cash deposited at hub' });
      });
    } finally {
      this.depositing.delete(botId);
    }
  }

  // ── bot brains ─────────────────────────────────────────────────────────────
  private async botRespond(botId: string, offerId: string) {
    if (chance(0.86)) await acceptOffer(botId, offerId);
    else await rejectOffer(botId, offerId, pick(REJECT_REASONS));
  }

  private onJob(row: Row) {
    const key = `${row.id}:${row.status}:${row.quote?.version ?? 0}:${row.quote?.status ?? ''}`;
    if (this.scheduled.has(key)) return;
    const isBot = row.partner_id && this.bots.has(row.partner_id);
    const simCustomer = row.sim || isBot;
    if (!isBot && !simCustomer) return;
    this.scheduled.add(key);
    if (this.scheduled.size > 5000) this.scheduled.clear();
    const pid = row.partner_id as string;

    switch (row.status) {
      case 'assigned':
        if (isBot) this.later(randInt(2, 4) * 1000, () => startTrip(pid, row.id));
        break;
      case 'arrived':
        if (isBot) this.later(randInt(3, 5) * 1000, () => verifyStartOtp(pid, row.id, row.start_otp));
        break;
      case 'diagnosing':
        if (isBot) {
          this.later(randInt(5, 8) * 1000, async () => {
            if (!row.diagnosis) {
              const checks: Record<string, 'ok' | 'issue' | 'na'> = {};
              for (const c of DIAGNOSIS_CHECKS) checks[c.key] = chance(0.15) ? 'issue' : 'ok';
              await saveDiagnosis(pid, row.id, { checks, notes: 'Auto diagnosis by field engineer', serial: `5CD${randInt(1000000, 9999999)}` });
            }
            if (row.quote?.status === 'rejected') return finishJob(pid, row.id, row.end_otp);
            const svc = SERVICE_MAP.get(row.service_key);
            const parts = svc?.suggestedParts ?? [];
            if (!parts.length || chance(0.2)) return finishJob(pid, row.id, row.end_otp);
            return sendQuote(pid, row.id, { items: [{ sku: pick(parts), qty: 1 }] });
          });
        }
        break;
      case 'awaiting_approval':
        this.later(randInt(7, 12) * 1000, () => decideQuote(row.id, chance(0.9) ? 'approve' : 'reject', 'simulated_customer'));
        break;
      case 'repairing':
        if (isBot) this.later(randInt(8, 14) * 1000, () => finishJob(pid, row.id, row.end_otp));
        break;
      case 'payment_pending':
        if (isBot) {
          this.later(randInt(2, 4) * 1000, () =>
            row.payment_pref === 'online' ? payOnline(row.id) : collectPayment(pid, row.id, chance(0.6) ? 'cash' : 'upi'),
          );
        }
        break;
      case 'completed':
        if (isBot) this.later(randInt(3, 6) * 1000, () => this.depositBotCash(pid));
        if (!row.customer_rating) {
          this.later(randInt(4, 8) * 1000, () =>
            rateByCustomer(row.id, {
              rating: weightedPick([5, 4, 3, 2], (s) => ({ 5: 70, 4: 22, 3: 6, 2: 2 })[s] ?? 1),
              feedback: pick(FEEDBACK) || undefined,
              tip: chance(0.25) ? pick([20, 30, 50, 100]) : 0,
            }),
          );
        }
        break;
      default:
        break;
    }
  }

  private async tick() {
    for (const bot of this.bots.values()) {
      const pos = getPosition(bot.id) ?? bot.home;
      const job = getActiveJob(bot.id);
      if (job && (job.status === 'en_route' || job.status === 'assigned')) {
        if (job.status !== 'en_route') continue;
        const next = moveToward(pos, job, DRIVE_SPEED);
        await updatePosition(bot.id, next, { persistEveryMs: 12_000 });
        if (haversineKm(next, job) < 0.05) {
          const key = `${job.jobId}:arrive`;
          if (!this.scheduled.has(key)) {
            this.scheduled.add(key);
            this.later(500, () => arrive(bot.id, job.jobId, true));
          }
        }
        continue;
      }
      if (job) continue; // working on site
      if (!this.running) continue;
      if (Date.now() < bot.pauseUntil) continue;
      const next = moveToward(pos, bot.waypoint, ROAM_SPEED);
      await updatePosition(bot.id, next, { persistEveryMs: 20_000 });
      if (haversineKm(next, bot.waypoint) < 0.03) {
        bot.waypoint = randomPointNear(bot.home, 0.3, 2.4);
        bot.pauseUntil = Date.now() + randInt(5, 25) * 1000;
      }
    }
  }
}

export const simulator = new Simulator();
