/**
 * Dispatch engine – the heart of the marketplace.
 *
 *  1. Candidates = online, KYC-verified, free technicians with the required skill,
 *     inside the current search radius, under their cash-in-hand limit, without another offer.
 *  2. Each candidate gets a score (distance, rating, acceptance, idle-time fairness,
 *     parts in kit, brand expertise, tier boost).
 *  3. The best one gets an exclusive offer with a countdown (OFFER_TTL_SEC).
 *  4. Reject / timeout → next best. Radius widens every 2 attempts. After maxAttempts the
 *     job is flagged "unassigned" for ops to handle manually.
 *  A sweeper loop expires offers, retries searching jobs, releases scheduled jobs,
 *  recomputes zone surge and signs out stale technicians. It is restart-safe because all
 *  state lives in the database.
 */
import { DISPATCH, SERVICE_MAP, TIER_MAP, ZONES } from '../config/catalog.js';
import { env } from '../config/env.js';
import { db, withTx, type Row } from '../db/index.js';
import { etaMinutes, haversineKm, nearestZone } from '../lib/geo.js';
import { conflict, gone, notFound } from '../lib/http.js';
import { log } from '../lib/logger.js';
import { addMinutes, addSeconds, clamp, istHour, round2, uid } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { ACTIVE_STATUSES } from '../types.js';
import { toOffer } from './dto.js';
import { addEvent, broadcastJob } from './jobBus.js';
import { notify } from './notifications.js';
import { getPosition, setActiveJob } from './presence.js';
import { computeSurge, demandLevel, partnerEarning, setSurgeSnapshot, type ZoneSurge } from './pricing.js';

export type OfferDTO = ReturnType<typeof toOffer>;
type OfferListener = (partnerId: string, offer: OfferDTO) => void;
const offerListeners: OfferListener[] = [];
export const onOffer = (l: OfferListener) => offerListeners.push(l);

export interface Candidate {
  partnerId: string;
  name: string;
  isBot: boolean;
  distanceKm: number;
  etaMin: number;
  score: number;
  detail: Record<string, number>;
  earning: number;
}

const inFlight = new Set<string>();

export function radiusForAttempt(attempt: number): number {
  const idx = Math.min(Math.floor((attempt - 1) / 2), DISPATCH.radiiKm.length - 1);
  return DISPATCH.radiiKm[Math.max(0, idx)];
}

export function scoreCandidate(detail: Record<string, number>, tierBoost: number): number {
  const w = DISPATCH.weights;
  return (
    w.distance * detail.distance +
    w.rating * detail.rating +
    w.acceptance * detail.acceptance +
    w.idle * detail.idle +
    w.parts * detail.parts +
    w.brand * detail.brand +
    tierBoost
  );
}

export async function rankCandidates(
  job: Row,
  opts: { exclude?: string[]; radiusKm: number; only?: string },
): Promise<Candidate[]> {
  const service = SERVICE_MAP.get(job.service_key);
  const params: unknown[] = [opts.exclude ?? []];
  let onlyClause = '';
  if (opts.only) {
    params.push(opts.only);
    onlyClause = `AND p.id = $2`;
  }
  const rows = await db.query(
    `SELECT p.id, u.name, p.skills, p.brands, p.rating_avg, p.tier, p.idle_since, p.last_lat, p.last_lng,
            p.cash_limit, p.is_bot,
            COALESCE((SELECT -SUM(w.amount) FROM wallet_txns w
                       WHERE w.partner_id = p.id AND w.type IN ('cash_collected', 'cash_deposit')), 0)::int AS cash_in_hand
       FROM partners p
       JOIN users u ON u.id = p.id
      WHERE p.duty = 'online'
        AND p.kyc_status = 'verified'
        AND NOT (p.id = ANY($1::text[]))
        AND NOT EXISTS (SELECT 1 FROM job_offers o WHERE o.partner_id = p.id AND o.status = 'pending')
        ${onlyClause}`,
    params,
  );
  if (!rows.length) return [];

  const ids = rows.map((r) => r.id as string);
  const stats = await db.query(
    `SELECT partner_id,
            count(*) FILTER (WHERE status = 'accepted')::int AS accepted,
            count(*) FILTER (WHERE status IN ('accepted', 'rejected', 'expired'))::int AS total
       FROM job_offers
      WHERE partner_id = ANY($1::text[]) AND offered_at > now() - interval '7 days'
      GROUP BY partner_id`,
    [ids],
  );
  const statMap = new Map(stats.map((s) => [s.partner_id as string, s]));
  const suggested = service?.suggestedParts ?? [];
  const withParts = new Set<string>();
  if (suggested.length) {
    const kit = await db.query(
      `SELECT DISTINCT partner_id FROM partner_inventory
        WHERE partner_id = ANY($1::text[]) AND sku = ANY($2::text[]) AND qty > 0`,
      [ids, suggested],
    );
    for (const k of kit) withParts.add(k.partner_id);
  }

  const now = Date.now();
  const forced = !!opts.only;
  const out: Candidate[] = [];
  for (const p of rows) {
    const skill = service?.skill ?? 'diagnostics';
    if (!forced && skill !== 'diagnostics' && !(p.skills as string[]).includes(skill)) continue;
    const live = getPosition(p.id);
    const pos = live ?? (p.last_lat != null ? { lat: p.last_lat as number, lng: p.last_lng as number } : null);
    if (!pos) continue;
    const km = haversineKm(pos, { lat: job.lat, lng: job.lng });
    if (!forced && km > opts.radiusKm) continue;
    if (!forced && job.payment_pref === 'cash' && p.cash_in_hand >= p.cash_limit) continue;

    const st = statMap.get(p.id);
    const acceptance = st && st.total >= 3 ? st.accepted / st.total : 0.85;
    const idleMin = p.idle_since ? (now - new Date(p.idle_since).getTime()) / 60_000 : 0;
    const detail = {
      distance: round2(clamp(1 - km / Math.max(opts.radiusKm, 0.5), 0, 1)),
      rating: round2(clamp((p.rating_avg - 3.5) / 1.5, 0, 1)),
      acceptance: round2(acceptance),
      idle: round2(clamp(idleMin / 45, 0, 1)),
      parts: suggested.length === 0 || withParts.has(p.id) ? 1 : 0,
      brand: (p.brands as string[]).includes(job.device_brand) ? 1 : 0,
    };
    const tierBoost = TIER_MAP.get(p.tier)?.dispatchBoost ?? 0;
    const earning = partnerEarning({
      labour: job.labour_price,
      partsTotal: 0,
      tripKm: km,
      tier: p.tier,
      priority: job.priority,
    }).total;
    out.push({
      partnerId: p.id,
      name: p.name,
      isBot: p.is_bot,
      distanceKm: round2(km),
      etaMin: etaMinutes(km),
      score: Math.round(scoreCandidate(detail, tierBoost) * 1000) / 1000,
      detail,
      earning,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

async function partnerKit(partnerId: string): Promise<Set<string>> {
  const rows = await db.query(`SELECT sku FROM partner_inventory WHERE partner_id = $1 AND qty > 0`, [partnerId]);
  return new Set(rows.map((r) => r.sku as string));
}

export async function offerDTO(offerId: string) {
  const offer = await db.one(`SELECT * FROM job_offers WHERE id = $1`, [offerId]);
  if (!offer) return null;
  const job = await db.one(`SELECT * FROM jobs WHERE id = $1`, [offer.job_id]);
  if (!job) return null;
  return toOffer(offer, job, await partnerKit(offer.partner_id));
}

export async function currentOfferFor(partnerId: string) {
  const offer = await db.one(
    `SELECT id FROM job_offers WHERE partner_id = $1 AND status = 'pending' AND expires_at > now()
      ORDER BY offered_at DESC LIMIT 1`,
    [partnerId],
  );
  return offer ? offerDTO(offer.id) : null;
}

/** Find the next technician for a job and send them an offer. Safe to call repeatedly. */
export async function dispatchJob(jobId: string, opts: { forcePartnerId?: string } = {}) {
  if (inFlight.has(jobId)) return;
  inFlight.add(jobId);
  try {
    await dispatchInner(jobId, opts);
  } catch (err) {
    log.error(`dispatch ${jobId} failed`, err);
  } finally {
    inFlight.delete(jobId);
  }
}

async function dispatchInner(jobId: string, opts: { forcePartnerId?: string }) {
  const job = await db.one(`SELECT * FROM jobs WHERE id = $1`, [jobId]);
  if (!job || job.status !== 'searching') return;
  const pending = await db.one(`SELECT id FROM job_offers WHERE job_id = $1 AND status = 'pending'`, [jobId]);
  if (pending) return;

  const attempt = (job.dispatch_attempts as number) + 1;
  if (attempt > DISPATCH.maxAttempts && !opts.forcePartnerId) {
    await markUnassigned(jobId, job.code);
    return;
  }

  const tried = (
    await db.query(
      `SELECT DISTINCT partner_id FROM job_offers
        WHERE job_id = $1 AND offered_at > COALESCE($2::timestamptz, '-infinity'::timestamptz)`,
      [jobId, job.dispatch_reset_at ? new Date(job.dispatch_reset_at).toISOString() : null],
    )
  ).map((r) => r.partner_id as string);

  const radius = radiusForAttempt(attempt);
  const candidates = opts.forcePartnerId
    ? await rankCandidates(job, { radiusKm: 50, only: opts.forcePartnerId })
    : await rankCandidates(job, { exclude: tried, radiusKm: radius });
  const chosen = candidates[0];

  if (!chosen) {
    await db.query(`UPDATE jobs SET dispatch_attempts = $2, last_dispatch_at = now(), updated_at = now() WHERE id = $1`, [
      jobId,
      attempt,
    ]);
    if (attempt >= DISPATCH.maxAttempts) {
      await markUnassigned(jobId, job.code);
    } else {
      opsFeed('dispatch', 'warning', `${job.code}: no free technician within ${radius} km, widening search`, {
        jobId,
        attempt,
      });
    }
    return;
  }

  const offerId = uid();
  const expiresAt = addSeconds(new Date(), env.OFFER_TTL_SEC);
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO job_offers (id, job_id, partner_id, attempt, score, score_detail, distance_km, eta_min, earning, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        offerId,
        jobId,
        chosen.partnerId,
        attempt,
        chosen.score,
        chosen.detail,
        chosen.distanceKm,
        chosen.etaMin,
        chosen.earning,
        expiresAt.toISOString(),
      ],
    );
    await q.query(`UPDATE jobs SET dispatch_attempts = $2, last_dispatch_at = now(), updated_at = now() WHERE id = $1`, [
      jobId,
      attempt,
    ]);
  });

  const dto = await offerDTO(offerId);
  if (!dto) return;
  emit(rooms.partner(chosen.partnerId), 'offer:new', dto);
  for (const l of offerListeners) l(chosen.partnerId, dto);
  opsFeed(
    'dispatch',
    'info',
    `${job.code} offered to ${chosen.name} · ${chosen.distanceKm.toFixed(1)} km · score ${chosen.score.toFixed(2)}`,
    { jobId, partnerId: chosen.partnerId, attempt, detail: chosen.detail, forced: !!opts.forcePartnerId },
  );
  emit(rooms.ops, 'ops:offer', { jobId, partnerId: chosen.partnerId, expiresAt: dto.expiresAt });
}

async function markUnassigned(jobId: string, code: string) {
  const updated = await db.one(
    `UPDATE jobs SET status = 'unassigned', updated_at = now() WHERE id = $1 AND status = 'searching' RETURNING id`,
    [jobId],
  );
  if (!updated) return;
  await addEvent(db, jobId, 'unassigned', 'No technician available right now, our team is assigning one manually');
  opsFeed('alert', 'danger', `${code}: dispatch exhausted, needs manual assignment`, { jobId });
  await broadcastJob(jobId);
}

export async function acceptOffer(partnerId: string, offerId: string) {
  const result = await withTx(async (q) => {
    const offer = await q.one(`SELECT * FROM job_offers WHERE id = $1 FOR UPDATE`, [offerId]);
    if (!offer || offer.partner_id !== partnerId) throw notFound('Offer not found');
    if (offer.status !== 'pending') throw conflict('This job is no longer available', 'offer_closed');
    if (new Date(offer.expires_at).getTime() < Date.now()) throw gone('This offer has expired');

    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [offer.job_id]);
    if (!job || job.status !== 'searching') throw conflict('This job was cancelled or taken', 'job_closed');
    const busy = await q.one(`SELECT id FROM jobs WHERE partner_id = $1 AND status = ANY($2::text[]) LIMIT 1`, [
      partnerId,
      ACTIVE_STATUSES,
    ]);
    if (busy) throw conflict('Finish your current job before accepting a new one', 'partner_busy');

    await q.query(`UPDATE job_offers SET status = 'accepted', responded_at = now() WHERE id = $1`, [offerId]);
    const promised = addMinutes(new Date(), (offer.eta_min as number) + 10);
    await q.query(
      `UPDATE jobs SET status = 'assigned', partner_id = $2, accepted_at = now(), trip_km = $3, partner_earning = $4,
                       promised_eta_at = $5, updated_at = now()
        WHERE id = $1`,
      [job.id, partnerId, offer.distance_km, offer.earning, promised.toISOString()],
    );
    await q.query(`UPDATE partners SET duty = 'busy' WHERE id = $1`, [partnerId]);
    const user = await q.one(`SELECT name FROM users WHERE id = $1`, [partnerId]);
    await addEvent(
      q,
      job.id,
      'accepted',
      `${user?.name ?? 'Technician'} accepted the job (${Number(offer.distance_km).toFixed(1)} km away)`,
      'partner',
      { etaMin: offer.eta_min },
    );
    const responseSec = Math.round((Date.now() - new Date(offer.offered_at).getTime()) / 1000);
    return { job, name: user?.name ?? 'Technician', responseSec };
  });

  setActiveJob(partnerId, {
    jobId: result.job.id,
    code: result.job.code,
    lat: result.job.lat,
    lng: result.job.lng,
    status: 'assigned',
  });
  opsFeed('dispatch', 'success', `${result.name} accepted ${result.job.code} in ${result.responseSec}s`, {
    jobId: result.job.id,
    partnerId,
  });
  emit(rooms.ops, 'ops:partner:duty', { id: partnerId, duty: 'busy' });
  await broadcastJob(result.job.id);
  return result.job.id as string;
}

export async function rejectOffer(partnerId: string, offerId: string, reason: string) {
  const offer = await db.one(
    `UPDATE job_offers SET status = 'rejected', reject_reason = $3, responded_at = now()
      WHERE id = $1 AND partner_id = $2 AND status = 'pending' RETURNING *`,
    [offerId, partnerId, reason],
  );
  if (!offer) throw conflict('This offer is no longer active', 'offer_closed');
  const info = await db.one(
    `SELECT j.code, u.name FROM jobs j, users u WHERE j.id = $1 AND u.id = $2`,
    [offer.job_id, partnerId],
  );
  opsFeed('dispatch', 'warning', `${info?.name} declined ${info?.code}: ${reason}`, { jobId: offer.job_id, partnerId });
  void dispatchJob(offer.job_id);
}

/** Close any pending offer for a job (job cancelled / manually re-assigned). */
export async function closePendingOffers(jobId: string, reason: string) {
  const closed = await db.query(
    `UPDATE job_offers SET status = 'cancelled', responded_at = now()
      WHERE job_id = $1 AND status = 'pending' RETURNING id, partner_id`,
    [jobId],
  );
  for (const o of closed) emit(rooms.partner(o.partner_id), 'offer:closed', { offerId: o.id, reason });
}

async function expireOffers() {
  const expired = await db.query(
    `UPDATE job_offers SET status = 'expired', responded_at = now()
      WHERE status = 'pending' AND expires_at < now() RETURNING id, job_id, partner_id`,
  );
  for (const o of expired) {
    emit(rooms.partner(o.partner_id), 'offer:closed', { offerId: o.id, reason: 'expired' });
    const info = await db.one(`SELECT j.code, u.name FROM jobs j, users u WHERE j.id = $1 AND u.id = $2`, [
      o.job_id,
      o.partner_id,
    ]);
    opsFeed('dispatch', 'warning', `${info?.name} missed ${info?.code} (no response)`, { jobId: o.job_id });
    await dispatchJob(o.job_id);
  }
}

async function retrySearching() {
  const due = await db.query(
    `SELECT j.id FROM jobs j
      WHERE j.status = 'searching'
        AND (j.last_dispatch_at IS NULL OR j.last_dispatch_at < now() - make_interval(secs => $1))
        AND NOT EXISTS (SELECT 1 FROM job_offers o WHERE o.job_id = j.id AND o.status = 'pending')
      ORDER BY j.created_at
      LIMIT 25`,
    [DISPATCH.retryAfterSec],
  );
  for (const j of due) await dispatchJob(j.id);
}

async function releaseScheduled() {
  const released = await db.query(
    `UPDATE jobs SET status = 'searching', updated_at = now()
      WHERE status = 'scheduled' AND scheduled_for <= now() + make_interval(mins => $1)
      RETURNING id, code`,
    [DISPATCH.scheduledLeadMin],
  );
  for (const j of released) {
    await addEvent(db, j.id, 'released', 'Scheduled booking released for dispatch');
    opsFeed('job', 'info', `${j.code}: scheduled booking released for dispatch`, { jobId: j.id });
    await broadcastJob(j.id);
    void dispatchJob(j.id);
  }
}

export async function refreshSurge() {
  const open = await db.query(
    `SELECT zone, count(*)::int AS n FROM jobs WHERE status IN ('searching', 'unassigned') GROUP BY zone`,
  );
  const openByZone = new Map(open.map((o) => [o.zone as string, o.n as number]));
  const online = await db.query(`SELECT id, last_lat, last_lng FROM partners WHERE duty = 'online'`);
  const onlineByZone = new Map<string, number>();
  for (const p of online) {
    const pos = getPosition(p.id) ?? (p.last_lat != null ? { lat: p.last_lat, lng: p.last_lng } : null);
    if (!pos) continue;
    const z = nearestZone(pos);
    if (z) onlineByZone.set(z.zone.key, (onlineByZone.get(z.zone.key) ?? 0) + 1);
  }
  const hour = istHour();
  const snapshot: ZoneSurge[] = ZONES.map((z) => {
    const openJobs = openByZone.get(z.key) ?? 0;
    const onlinePartners = onlineByZone.get(z.key) ?? 0;
    // Busy zones (historically high demand) surge a little more easily.
    const surge = computeSurge(Math.round(openJobs * z.demand), onlinePartners, hour);
    return {
      zone: z.key,
      name: z.name,
      lat: z.lat,
      lng: z.lng,
      surge,
      openJobs,
      onlinePartners,
      demand: demandLevel(surge, openJobs),
    };
  });
  setSurgeSnapshot(snapshot);
  emit(rooms.ops, 'ops:surge', snapshot);
  return snapshot;
}

async function signOutStalePartners() {
  const stale = await db.query(
    `UPDATE partners SET duty = 'offline', online_since = NULL
      WHERE duty = 'online' AND is_bot = false
        AND (last_seen_at IS NULL OR last_seen_at < now() - make_interval(mins => $1))
      RETURNING id`,
    [DISPATCH.staleOnlineMin],
  );
  for (const p of stale) {
    await db.query(`UPDATE duty_sessions SET ended_at = now() WHERE partner_id = $1 AND ended_at IS NULL`, [p.id]);
    await notify(db, p.id, {
      type: 'system',
      title: 'You were taken offline',
      body: `We did not receive your location for ${DISPATCH.staleOnlineMin} minutes. Go online again to receive jobs.`,
    });
    emit(rooms.partner(p.id), 'duty:changed', { duty: 'offline', reason: 'stale' });
    emit(rooms.ops, 'ops:partner:duty', { id: p.id, duty: 'offline' });
  }
}

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let tickCount = 0;

export function startDispatchLoop() {
  if (timer) return;
  void refreshSurge();
  timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    tickCount++;
    try {
      await expireOffers();
      await retrySearching();
      if (tickCount % 5 === 0) await releaseScheduled();
      if (tickCount % 5 === 0) await refreshSurge();
      if (tickCount % 30 === 0) await signOutStalePartners();
    } catch (err) {
      log.error('dispatch loop error', err);
    } finally {
      ticking = false;
    }
  }, 2_000);
  log.ok('Dispatch engine running');
}

export function stopDispatchLoop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Test helper: run one sweep synchronously. */
export async function sweepOnce() {
  await expireOffers();
  await retrySearching();
  await releaseScheduled();
}
