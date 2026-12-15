/**
 * Live presence: latest GPS fix per technician (in memory, persisted with throttling),
 * the technician's active job, and fan-out of positions to ops + customer tracking.
 */
import { db } from '../db/index.js';
import { etaMinutes, haversineKm } from '../lib/geo.js';
import { round2 } from '../lib/util.js';
import { emit, rooms } from '../realtime/io.js';
import { ACTIVE_STATUSES } from '../types.js';

export interface LivePosition {
  lat: number;
  lng: number;
  heading: number | null;
  speed: number | null;
  accuracy: number | null;
  at: number;
}

export interface ActiveJobRef {
  jobId: string;
  code: string;
  lat: number;
  lng: number;
  status: string;
}

const positions = new Map<string, LivePosition>();
const persistedAt = new Map<string, number>();
const opsEmittedAt = new Map<string, number>();
const trackWrittenAt = new Map<string, number>();
const activeJobs = new Map<string, ActiveJobRef>();
export const botIds = new Set<string>();

export const getPosition = (partnerId: string) => positions.get(partnerId);
export const getActiveJob = (partnerId: string) => activeJobs.get(partnerId);

export function setActiveJob(partnerId: string, ref: ActiveJobRef | null) {
  if (ref) activeJobs.set(partnerId, ref);
  else activeJobs.delete(partnerId);
}

export function clearPresence() {
  positions.clear();
  persistedAt.clear();
  opsEmittedAt.clear();
  trackWrittenAt.clear();
  activeJobs.clear();
  botIds.clear();
}

/** Load bots, last known positions and active jobs after a restart. */
export async function hydratePresence() {
  const partners = await db.query(`SELECT id, is_bot, last_lat, last_lng, last_seen_at FROM partners`);
  for (const p of partners) {
    if (p.is_bot) botIds.add(p.id);
    if (p.last_lat != null) {
      positions.set(p.id, {
        lat: p.last_lat,
        lng: p.last_lng,
        heading: null,
        speed: null,
        accuracy: null,
        at: p.last_seen_at ? new Date(p.last_seen_at).getTime() : 0,
      });
    }
  }
  const jobs = await db.query(
    `SELECT id, code, partner_id, lat, lng, status FROM jobs WHERE partner_id IS NOT NULL AND status = ANY($1::text[])`,
    [ACTIVE_STATUSES],
  );
  for (const j of jobs) activeJobs.set(j.partner_id, { jobId: j.id, code: j.code, lat: j.lat, lng: j.lng, status: j.status });
}

export interface PositionInput {
  lat: number;
  lng: number;
  heading?: number | null;
  speed?: number | null;
  accuracy?: number | null;
}

export function isValidPosition(p: unknown): p is PositionInput {
  const v = p as PositionInput;
  return (
    !!v &&
    typeof v.lat === 'number' &&
    typeof v.lng === 'number' &&
    Number.isFinite(v.lat) &&
    Number.isFinite(v.lng) &&
    Math.abs(v.lat) <= 90 &&
    Math.abs(v.lng) <= 180
  );
}

export async function updatePosition(partnerId: string, input: PositionInput, opts: { persistEveryMs?: number } = {}) {
  const now = Date.now();
  const pos: LivePosition = {
    lat: input.lat,
    lng: input.lng,
    heading: input.heading ?? null,
    speed: input.speed ?? null,
    accuracy: input.accuracy ?? null,
    at: now,
  };
  positions.set(partnerId, pos);

  if (now - (persistedAt.get(partnerId) ?? 0) > (opts.persistEveryMs ?? 8_000)) {
    persistedAt.set(partnerId, now);
    await db.query(`UPDATE partners SET last_lat = $2, last_lng = $3, last_seen_at = now() WHERE id = $1`, [
      partnerId,
      pos.lat,
      pos.lng,
    ]);
  }

  if (now - (opsEmittedAt.get(partnerId) ?? 0) > 800) {
    opsEmittedAt.set(partnerId, now);
    emit(rooms.ops, 'ops:partner:pos', { id: partnerId, lat: pos.lat, lng: pos.lng, heading: pos.heading, at: now });
  }

  const job = activeJobs.get(partnerId);
  if (job && (job.status === 'assigned' || job.status === 'en_route' || job.status === 'arrived')) {
    const km = haversineKm(pos, job);
    const payload = {
      jobId: job.jobId,
      lat: pos.lat,
      lng: pos.lng,
      heading: pos.heading,
      distanceKm: round2(km),
      etaMin: job.status === 'arrived' ? 0 : etaMinutes(km),
      at: now,
    };
    emit(rooms.job(job.jobId), 'partner:location', payload);
    emit(rooms.partner(partnerId), 'job:distance', payload);
    if (job.status === 'en_route' && now - (trackWrittenAt.get(job.jobId) ?? 0) > 4_000) {
      trackWrittenAt.set(job.jobId, now);
      await db.query(`INSERT INTO job_tracks (job_id, lat, lng) VALUES ($1, $2, $3)`, [job.jobId, pos.lat, pos.lng]);
    }
  }
}

/** Mark a technician as seen (socket connect / heartbeat) without moving them. */
export async function touch(partnerId: string) {
  await db.query(`UPDATE partners SET last_seen_at = now() WHERE id = $1`, [partnerId]);
}
