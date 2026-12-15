import { TIERS, TIER_MAP } from '../config/catalog.js';
import { db, withTx } from '../db/index.js';
import { haversineKm } from '../lib/geo.js';
import { conflict, forbidden, notFound } from '../lib/http.js';
import { addDays, firstName, iso, istDayStart } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { ACTIVE_STATUSES } from '../types.js';
import { currentOfferFor } from './dispatch.js';
import { toPartnerProfile } from './dto.js';
import { incentiveProgress } from './incentives.js';
import { activeJobFor } from './jobs.js';
import { unreadCount } from './notifications.js';
import { getPosition, updatePosition, type PositionInput } from './presence.js';
import { surgeSnapshot } from './pricing.js';
import { nextBookedSlot } from './slots.js';
import { walletSummary } from './wallet.js';

export async function getPartner(partnerId: string) {
  const r = await db.one(
    `SELECT p.*, u.name, u.phone, u.email FROM partners p JOIN users u ON u.id = p.id WHERE p.id = $1`,
    [partnerId],
  );
  if (!r) throw notFound('Technician not found');
  return toPartnerProfile(r);
}

export async function setDuty(partnerId: string, online: boolean, pos?: PositionInput | null) {
  const p = await db.one(`SELECT duty, kyc_status FROM partners WHERE id = $1`, [partnerId]);
  if (!p) throw notFound('Technician not found');
  if (pos) await updatePosition(partnerId, pos, { persistEveryMs: 0 });

  if (online) {
    if (p.kyc_status !== 'verified') throw forbidden('Your documents are still under verification');
    if (p.duty === 'offline') {
      await withTx(async (q) => {
        await q.query(
          `UPDATE partners SET duty = 'online', online_since = now(), idle_since = now(), last_seen_at = now() WHERE id = $1`,
          [partnerId],
        );
        await q.query(`INSERT INTO duty_sessions (partner_id, started_at) VALUES ($1, now())`, [partnerId]);
      });
      const u = await db.one(`SELECT name FROM users WHERE id = $1`, [partnerId]);
      opsFeed('partner', 'success', `${u?.name} is online`, { partnerId });
    }
  } else {
    const active = await db.one(`SELECT code FROM jobs WHERE partner_id = $1 AND status = ANY($2::text[]) LIMIT 1`, [
      partnerId,
      ACTIVE_STATUSES,
    ]);
    if (active) throw conflict(`Finish job ${active.code} before going offline`, 'active_job');
    if (p.duty !== 'offline') {
      await withTx(async (q) => {
        await q.query(`UPDATE partners SET duty = 'offline', online_since = NULL WHERE id = $1`, [partnerId]);
        await q.query(`UPDATE duty_sessions SET ended_at = now() WHERE partner_id = $1 AND ended_at IS NULL`, [partnerId]);
        // Release a pending offer so the customer is not kept waiting.
        const pending = await q.query(
          `UPDATE job_offers SET status = 'expired', responded_at = now() WHERE partner_id = $1 AND status = 'pending' RETURNING job_id`,
          [partnerId],
        );
        if (pending.length) await q.query(`UPDATE jobs SET last_dispatch_at = NULL WHERE id = ANY($1::text[])`, [pending.map((x) => x.job_id)]);
      });
      const u = await db.one(`SELECT name FROM users WHERE id = $1`, [partnerId]);
      opsFeed('partner', 'info', `${u?.name} went offline`, { partnerId });
    }
  }
  const fresh = await db.one(`SELECT duty, online_since FROM partners WHERE id = $1`, [partnerId]);
  emit(rooms.ops, 'ops:partner:duty', { id: partnerId, duty: fresh?.duty });
  emit(rooms.partner(partnerId), 'duty:changed', { duty: fresh?.duty });
  return { duty: fresh?.duty as string, onlineSince: iso(fresh?.online_since) };
}

export async function todayStats(partnerId: string) {
  const start = istDayStart();
  const r = await db.one(
    `SELECT
       (SELECT count(*)::int FROM jobs WHERE partner_id = $1 AND status = 'completed' AND completed_at >= $2) AS jobs,
       (SELECT COALESCE(SUM(amount), 0)::int FROM wallet_txns
         WHERE partner_id = $1 AND created_at >= $2 AND type IN ('job_earning', 'incentive', 'tip', 'compensation', 'penalty', 'adjustment')) AS earnings,
       (SELECT COALESCE(SUM(amount), 0)::int FROM wallet_txns WHERE partner_id = $1 AND created_at >= $2 AND type = 'tip') AS tips,
       (SELECT COALESCE(SUM(trip_km), 0)::float8 FROM jobs WHERE partner_id = $1 AND status = 'completed' AND completed_at >= $2) AS km,
       (SELECT count(*) FILTER (WHERE status = 'accepted')::int FROM job_offers WHERE partner_id = $1 AND offered_at >= $2) AS accepted,
       (SELECT count(*) FILTER (WHERE status IN ('accepted', 'rejected', 'expired'))::int FROM job_offers WHERE partner_id = $1 AND offered_at >= $2) AS offers`,
    [partnerId, start.toISOString()],
  );
  const sessions = await db.query(
    `SELECT started_at, ended_at FROM duty_sessions WHERE partner_id = $1 AND (ended_at IS NULL OR ended_at >= $2)`,
    [partnerId, start.toISOString()],
  );
  const now = Date.now();
  const onlineMinutes = Math.round(
    sessions.reduce((s, x) => {
      const a = Math.max(new Date(x.started_at).getTime(), start.getTime());
      const b = x.ended_at ? new Date(x.ended_at).getTime() : now;
      return s + Math.max(0, b - a);
    }, 0) / 60_000,
  );
  return {
    jobs: r?.jobs ?? 0,
    earnings: r?.earnings ?? 0,
    tips: r?.tips ?? 0,
    distanceKm: Math.round((r?.km ?? 0) * 10) / 10,
    onlineMinutes,
    offers: r?.offers ?? 0,
    acceptanceRate: r?.offers ? Math.round((r.accepted / r.offers) * 100) : null,
  };
}

/** 0..1 progress of `value` from `from` to `to`. */
function span(value: number, from: number, to: number) {
  if (to <= from) return value >= to ? 1 : 0;
  return Math.max(0, Math.min(1, (value - from) / (to - from)));
}

/** Average progress across requirements; never shows 100% until every requirement is met. */
function tierProgress(parts: number[], allMet: boolean) {
  const pct = Math.round((parts.reduce((s, x) => s + x, 0) / parts.length) * 100);
  return allMet ? 100 : Math.min(99, pct);
}

export async function performance(partnerId: string) {
  const since = addDays(new Date(), -30).toISOString();
  const p = await db.one(`SELECT rating_avg, rating_count, jobs_completed, tier FROM partners WHERE id = $1`, [partnerId]);
  if (!p) throw notFound('Technician not found');
  const offers = await db.one(
    `SELECT count(*) FILTER (WHERE status = 'accepted')::int AS accepted,
            count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            count(*) FILTER (WHERE status = 'expired')::int AS expired,
            count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
       FROM job_offers WHERE partner_id = $1 AND offered_at >= $2`,
    [partnerId, since],
  );
  const jobs = await db.query(
    `SELECT j.status, j.promised_eta_at, j.arrived_at, j.customer_rating, j.customer_feedback, j.completed_at, j.code, j.service_key, c.name AS customer
       FROM jobs j JOIN customers c ON c.id = j.customer_id
      WHERE j.partner_id = $1 AND j.created_at >= $2`,
    [partnerId, since],
  );
  const completed = jobs.filter((j) => j.status === 'completed');
  const arrivals = jobs.filter((j) => j.arrived_at && j.promised_eta_at);
  const onTime = arrivals.filter((j) => new Date(j.arrived_at) <= new Date(j.promised_eta_at)).length;
  const responded = (offers?.accepted ?? 0) + (offers?.rejected ?? 0) + (offers?.expired ?? 0);
  const acceptanceRate = responded ? (offers!.accepted as number) / responded : 1;
  const completionBase = (offers?.accepted ?? 0) || completed.length;
  const completionRate = completionBase ? Math.min(1, completed.length / completionBase) : 1;

  const dist = [5, 4, 3, 2, 1].map((stars) => ({
    stars,
    count: completed.filter((j) => j.customer_rating === stars).length,
  }));
  const reviews = completed
    .filter((j) => j.customer_rating)
    .sort((a, b) => new Date(b.completed_at).getTime() - new Date(a.completed_at).getTime())
    .slice(0, 8)
    .map((j) => ({
      code: j.code,
      rating: j.customer_rating,
      feedback: j.customer_feedback,
      customer: firstName(j.customer),
      at: iso(j.completed_at),
    }));

  const idx = TIERS.findIndex((t) => t.key === p.tier);
  const next = TIERS[idx + 1] ?? null;
  const current = TIER_MAP.get(p.tier) ?? TIERS[0];
  const nextTier = next
    ? {
        key: next.key,
        name: next.name,
        perks: next.perks,
        requirements: [
          { label: 'Rating', current: Math.round(p.rating_avg * 100) / 100, target: next.minRating, met: p.rating_avg >= next.minRating },
          { label: 'Jobs completed', current: p.jobs_completed, target: next.minJobs, met: p.jobs_completed >= next.minJobs },
          {
            label: 'Acceptance rate',
            current: Math.round(acceptanceRate * 100),
            target: Math.round(next.minAcceptance * 100),
            met: acceptanceRate >= next.minAcceptance,
            unit: '%',
          },
        ],
        progress: tierProgress(
          [
            span(p.rating_avg, current.minRating, next.minRating),
            span(p.jobs_completed, 0, next.minJobs),
            span(acceptanceRate, current.minAcceptance, next.minAcceptance),
          ],
          p.rating_avg >= next.minRating && p.jobs_completed >= next.minJobs && acceptanceRate >= next.minAcceptance,
        ),
      }
    : null;

  return {
    rating: Math.round(p.rating_avg * 100) / 100,
    ratingCount: p.rating_count,
    jobsCompleted: p.jobs_completed,
    jobs30d: completed.length,
    acceptanceRate: Math.round(acceptanceRate * 100),
    completionRate: Math.round(completionRate * 100),
    onTimeRate: arrivals.length ? Math.round((onTime / arrivals.length) * 100) : 100,
    offers30d: { ...offers },
    ratingDistribution: dist,
    reviews,
    tier: { key: current.key, name: current.name, commission: current.commission, perks: current.perks },
    nextTier,
    tiers: TIERS.map((t) => ({ key: t.key, name: t.name, perks: t.perks, minRating: t.minRating, minJobs: t.minJobs })),
  };
}

export async function dashboard(partnerId: string) {
  const [profile, today, active, offer, incentives, wallet, slot, unread] = await Promise.all([
    getPartner(partnerId),
    todayStats(partnerId),
    activeJobFor(partnerId),
    currentOfferFor(partnerId),
    incentiveProgress(partnerId),
    walletSummary(db, partnerId),
    nextBookedSlot(partnerId),
    unreadCount(partnerId),
  ]);
  const pos = getPosition(partnerId) ?? (profile.lastLocation ? { lat: profile.lastLocation.lat, lng: profile.lastLocation.lng } : null);
  const zones = surgeSnapshot()
    .map((z) => ({ ...z, distanceKm: pos ? Math.round(haversineKm(pos, z) * 10) / 10 : null }))
    .sort((a, b) => b.surge - a.surge || b.openJobs - a.openJobs || (a.distanceKm ?? 0) - (b.distanceKm ?? 0));
  return {
    profile,
    today,
    activeJob: active,
    offer,
    incentives,
    wallet,
    nextSlot: slot,
    unreadNotifications: unread,
    hotZones: zones.slice(0, 5),
    position: pos,
  };
}
