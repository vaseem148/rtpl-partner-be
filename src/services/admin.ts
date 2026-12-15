/** Ops control-tower read models: KPIs, live map snapshot, listings and analytics. */
import { SERVICE_MAP, ZONES, ZONE_MAP } from '../config/catalog.js';
import { db } from '../db/index.js';
import { notFound } from '../lib/http.js';
import { addDays, iso, istDayKey, istDayStart, istHour } from '../lib/util.js';
import { recentFeed } from '../realtime/io.js';
import { ACTIVE_STATUSES } from '../types.js';
import { JOB_SELECT, toJob, toPartnerProfile } from './dto.js';
import { performance } from './partners.js';
import { getActiveJob, getPosition } from './presence.js';
import { surgeSnapshot } from './pricing.js';
import { simulator } from './simulator.js';
import { walletSummary } from './wallet.js';

export async function overview() {
  const day = istDayStart().toISOString();
  const r = (await db.one(
    `SELECT
       (SELECT count(*)::int FROM partners WHERE duty = 'online') AS online,
       (SELECT count(*)::int FROM partners WHERE duty = 'busy') AS busy,
       (SELECT count(*)::int FROM partners) AS partners,
       (SELECT count(*)::int FROM jobs WHERE status IN ('searching', 'unassigned')) AS open_jobs,
       (SELECT count(*)::int FROM jobs WHERE status = 'unassigned') AS unassigned,
       (SELECT count(*)::int FROM jobs WHERE status = 'scheduled') AS scheduled,
       (SELECT count(*)::int FROM jobs WHERE status = ANY($2::text[])) AS active_jobs,
       (SELECT count(*)::int FROM jobs WHERE created_at >= $1) AS created_today,
       (SELECT count(*)::int FROM jobs WHERE status = 'completed' AND completed_at >= $1) AS completed_today,
       (SELECT count(*)::int FROM jobs WHERE status = 'cancelled' AND cancelled_at >= $1) AS cancelled_today,
       (SELECT COALESCE(SUM(total_amount), 0)::int FROM jobs WHERE status = 'completed' AND completed_at >= $1) AS gmv_today,
       (SELECT COALESCE(SUM(partner_earning), 0)::int FROM jobs WHERE status = 'completed' AND completed_at >= $1) AS partner_payout_today,
       (SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (accepted_at - created_at))), 0)::float8 FROM jobs WHERE accepted_at >= $1) AS avg_assign_sec,
       (SELECT COALESCE(AVG(EXTRACT(EPOCH FROM (arrived_at - accepted_at)) / 60), 0)::float8 FROM jobs WHERE arrived_at >= $1) AS avg_arrival_min,
       (SELECT COALESCE(AVG(customer_rating), 0)::float8 FROM jobs WHERE customer_rating IS NOT NULL AND completed_at >= $1) AS avg_rating,
       (SELECT count(*) FILTER (WHERE status = 'accepted')::int FROM job_offers WHERE offered_at >= $1) AS offers_accepted,
       (SELECT count(*) FILTER (WHERE status IN ('accepted', 'rejected', 'expired'))::int FROM job_offers WHERE offered_at >= $1) AS offers_total,
       (SELECT count(*)::int FROM jobs WHERE status = 'searching' AND created_at < now() - interval '5 minutes') AS sla_breaches,
       (SELECT count(*)::int FROM sos_alerts WHERE status = 'open') AS open_sos,
       (SELECT count(*)::int FROM part_requests WHERE status = 'pending') AS pending_parts,
       (SELECT count(*)::int FROM partners WHERE kyc_status = 'pending') AS pending_kyc,
       (SELECT count(*)::int FROM account_deletion_requests WHERE status = 'pending') AS pending_deletions`,
    [day, ACTIVE_STATUSES],
  ))!;
  return {
    partners: { online: r.online, busy: r.busy, total: r.partners },
    jobs: {
      open: r.open_jobs,
      unassigned: r.unassigned,
      scheduled: r.scheduled,
      active: r.active_jobs,
      createdToday: r.created_today,
      completedToday: r.completed_today,
      cancelledToday: r.cancelled_today,
    },
    money: { gmvToday: r.gmv_today, partnerPayoutToday: r.partner_payout_today, takeRateToday: r.gmv_today - r.partner_payout_today },
    quality: {
      avgAssignSec: Math.round(r.avg_assign_sec),
      avgArrivalMin: Math.round(r.avg_arrival_min * 10) / 10,
      avgRating: Math.round(r.avg_rating * 100) / 100,
      acceptanceRate: r.offers_total ? Math.round((r.offers_accepted / r.offers_total) * 100) : null,
      slaBreaches: r.sla_breaches,
    },
    attention: { openSos: r.open_sos, pendingParts: r.pending_parts, pendingKyc: r.pending_kyc, pendingDeletions: r.pending_deletions },
  };
}

export async function livePartners() {
  const rows = await db.query(
    `SELECT p.*, u.name, u.phone,
            COALESCE((SELECT -SUM(w.amount) FROM wallet_txns w WHERE w.partner_id = p.id AND w.type IN ('cash_collected', 'cash_deposit')), 0)::int AS cash_in_hand
       FROM partners p JOIN users u ON u.id = p.id
      ORDER BY (p.duty = 'offline'), u.name`,
  );
  return rows.map((r) => {
    const pos = getPosition(r.id);
    const active = getActiveJob(r.id);
    return {
      id: r.id,
      name: r.name,
      code: r.code,
      phone: r.phone,
      duty: r.duty,
      tier: r.tier,
      rating: Math.round(r.rating_avg * 10) / 10,
      jobsCompleted: r.jobs_completed,
      isBot: r.is_bot,
      kycStatus: r.kyc_status,
      homeZone: r.home_zone,
      skills: r.skills,
      cashInHand: r.cash_in_hand,
      lat: pos?.lat ?? r.last_lat,
      lng: pos?.lng ?? r.last_lng,
      heading: pos?.heading ?? null,
      lastSeenAt: pos ? new Date(pos.at).toISOString() : iso(r.last_seen_at),
      activeJob: active ? { id: active.jobId, code: active.code, status: active.status, lat: active.lat, lng: active.lng } : null,
    };
  });
}

export async function liveSnapshot() {
  const jobs = await db.query(
    `${JOB_SELECT} WHERE j.status IN ('scheduled', 'searching', 'unassigned', 'assigned', 'en_route', 'arrived', 'diagnosing', 'awaiting_approval', 'repairing', 'payment_pending')
      ORDER BY j.created_at DESC LIMIT 200`,
  );
  return {
    partners: await livePartners(),
    jobs: jobs.map((j) => toJob(j, 'admin')),
    surge: surgeSnapshot(),
    feed: recentFeed(),
    simulator: simulator.status(),
    zones: ZONES.map((z) => ({ key: z.key, name: z.name, lat: z.lat, lng: z.lng })),
  };
}

export async function listJobs(opts: { group?: string; q?: string; limit: number; offset: number }) {
  const where: string[] = [];
  const params: unknown[] = [];
  const groups: Record<string, string[]> = {
    open: ['scheduled', 'searching', 'unassigned'],
    active: ACTIVE_STATUSES,
    completed: ['completed'],
    cancelled: ['cancelled'],
  };
  if (opts.group && groups[opts.group]) {
    params.push(groups[opts.group]);
    where.push(`j.status = ANY($${params.length}::text[])`);
  }
  if (opts.q) {
    params.push(`%${opts.q.toLowerCase()}%`);
    const i = params.length;
    where.push(`(lower(j.code) LIKE $${i} OR lower(c.name) LIKE $${i} OR c.phone LIKE $${i} OR lower(u.name) LIKE $${i})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(opts.limit, opts.offset);
  const rows = await db.query(`${JOB_SELECT} ${whereSql} ORDER BY j.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  const total = await db.one(
    `SELECT count(*)::int AS n FROM jobs j JOIN customers c ON c.id = j.customer_id LEFT JOIN users u ON u.id = j.partner_id ${whereSql}`,
    params.slice(0, -2),
  );
  return { items: rows.map((r) => toJob(r, 'admin')), total: total?.n ?? 0 };
}

export async function listPartners() {
  const day = istDayStart().toISOString();
  const live = await livePartners();
  const today = await db.query(
    `SELECT partner_id, count(*)::int AS jobs, COALESCE(SUM(partner_earning), 0)::int AS earning
       FROM jobs WHERE status = 'completed' AND completed_at >= $1 GROUP BY partner_id`,
    [day],
  );
  const acc = await db.query(
    `SELECT partner_id,
            count(*) FILTER (WHERE status = 'accepted')::int AS a,
            count(*) FILTER (WHERE status IN ('accepted', 'rejected', 'expired'))::int AS t
       FROM job_offers WHERE offered_at > now() - interval '7 days' GROUP BY partner_id`,
  );
  const t = new Map(today.map((x) => [x.partner_id, x]));
  const a = new Map(acc.map((x) => [x.partner_id, x]));
  return live.map((p) => ({
    ...p,
    jobsToday: t.get(p.id)?.jobs ?? 0,
    earningToday: t.get(p.id)?.earning ?? 0,
    acceptanceRate: a.get(p.id)?.t ? Math.round((a.get(p.id)!.a / a.get(p.id)!.t) * 100) : null,
    homeZoneName: ZONE_MAP.get(p.homeZone)?.name ?? p.homeZone,
  }));
}

export async function partnerDetail(id: string) {
  const r = await db.one(`SELECT p.*, u.name, u.phone, u.email FROM partners p JOIN users u ON u.id = p.id WHERE p.id = $1`, [id]);
  if (!r) throw notFound('Technician not found');
  const docs = await db.query(`SELECT * FROM partner_documents WHERE partner_id = $1 ORDER BY uploaded_at`, [id]);
  const jobs = await db.query(`${JOB_SELECT} WHERE j.partner_id = $1 ORDER BY j.created_at DESC LIMIT 15`, [id]);
  return {
    profile: toPartnerProfile(r),
    performance: await performance(id),
    wallet: await walletSummary(db, id),
    documents: docs.map((d) => ({ id: d.id, type: d.type, label: d.label, numberMasked: d.number_masked, status: d.status, uploadedAt: iso(d.uploaded_at) })),
    recentJobs: jobs.map((j) => toJob(j, 'admin')),
    live: { position: getPosition(id) ?? null, activeJob: getActiveJob(id) ?? null },
  };
}

export async function analytics(days = 14) {
  const from = addDays(istDayStart(), -(days - 1));
  const jobs = await db.query(
    `SELECT status, created_at, accepted_at, arrived_at, completed_at, cancelled_at, total_amount, partner_earning,
            service_key, zone, customer_rating
       FROM jobs WHERE created_at >= $1`,
    [from.toISOString()],
  );
  const series = Array.from({ length: days }, (_, i) => ({
    day: istDayKey(addDays(from, i)),
    created: 0,
    completed: 0,
    cancelled: 0,
    gmv: 0,
    partnerPayout: 0,
    ratingSum: 0,
    ratingN: 0,
    assignSecSum: 0,
    assignN: 0,
  }));
  const byDay = new Map(series.map((s, i) => [s.day, i]));
  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, jobs: 0 }));
  const services = new Map<string, { jobs: number; gmv: number }>();
  const zones = new Map<string, { jobs: number; gmv: number }>();

  for (const j of jobs) {
    const created = new Date(j.created_at);
    const di = byDay.get(istDayKey(created));
    if (di !== undefined) {
      const s = series[di];
      s.created++;
      if (j.status === 'completed') {
        s.completed++;
        s.gmv += j.total_amount;
        s.partnerPayout += j.partner_earning;
      }
      if (j.status === 'cancelled') s.cancelled++;
      if (j.customer_rating) {
        s.ratingSum += j.customer_rating;
        s.ratingN++;
      }
      if (j.accepted_at) {
        s.assignSecSum += (new Date(j.accepted_at).getTime() - created.getTime()) / 1000;
        s.assignN++;
      }
    }
    hourly[istHour(created)].jobs++;
    const sv = services.get(j.service_key) ?? { jobs: 0, gmv: 0 };
    sv.jobs++;
    if (j.status === 'completed') sv.gmv += j.total_amount;
    services.set(j.service_key, sv);
    const zk = j.zone ?? 'custom';
    const zv = zones.get(zk) ?? { jobs: 0, gmv: 0 };
    zv.jobs++;
    if (j.status === 'completed') zv.gmv += j.total_amount;
    zones.set(zk, zv);
  }

  const offers = await db.one(
    `SELECT count(*)::int AS sent,
            count(*) FILTER (WHERE status = 'accepted')::int AS accepted,
            count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            count(*) FILTER (WHERE status = 'expired')::int AS expired
       FROM job_offers WHERE offered_at >= $1`,
    [from.toISOString()],
  );
  const top = await db.query(
    `SELECT j.partner_id, u.name, p.is_bot, p.tier, count(*)::int AS jobs, COALESCE(SUM(j.partner_earning), 0)::int AS earning,
            COALESCE(AVG(j.customer_rating), 0)::float8 AS rating
       FROM jobs j JOIN users u ON u.id = j.partner_id JOIN partners p ON p.id = j.partner_id
      WHERE j.status = 'completed' AND j.completed_at >= $1
      GROUP BY j.partner_id, u.name, p.is_bot, p.tier ORDER BY jobs DESC LIMIT 8`,
    [from.toISOString()],
  );

  const completed = series.reduce((s, d) => s + d.completed, 0);
  const created = series.reduce((s, d) => s + d.created, 0);
  const gmv = series.reduce((s, d) => s + d.gmv, 0);
  return {
    days,
    totals: {
      created,
      completed,
      cancelled: series.reduce((s, d) => s + d.cancelled, 0),
      gmv,
      partnerPayout: series.reduce((s, d) => s + d.partnerPayout, 0),
      aov: completed ? Math.round(gmv / completed) : 0,
      completionRate: created ? Math.round((completed / created) * 100) : 0,
    },
    series: series.map((s) => ({
      day: s.day,
      created: s.created,
      completed: s.completed,
      cancelled: s.cancelled,
      gmv: s.gmv,
      partnerPayout: s.partnerPayout,
      avgRating: s.ratingN ? Math.round((s.ratingSum / s.ratingN) * 100) / 100 : null,
      avgAssignSec: s.assignN ? Math.round(s.assignSecSum / s.assignN) : null,
    })),
    hourly,
    services: [...services.entries()]
      .map(([key, v]) => ({ key, name: SERVICE_MAP.get(key)?.name ?? key, ...v }))
      .sort((a, b) => b.jobs - a.jobs),
    zones: [...zones.entries()]
      .map(([key, v]) => ({ key, name: ZONE_MAP.get(key)?.name ?? 'Custom', ...v }))
      .sort((a, b) => b.jobs - a.jobs),
    offers: offers ?? { sent: 0, accepted: 0, rejected: 0, expired: 0 },
    topPartners: top.map((t) => ({
      id: t.partner_id,
      name: t.name,
      isBot: t.is_bot,
      tier: t.tier,
      jobs: t.jobs,
      earning: t.earning,
      rating: Math.round(t.rating * 100) / 100,
    })),
  };
}

export async function listSos() {
  const rows = await db.query(
    `SELECT s.*, u.name, u.phone, j.code FROM sos_alerts s JOIN users u ON u.id = s.partner_id LEFT JOIN jobs j ON j.id = s.job_id
      ORDER BY (s.status = 'open') DESC, s.created_at DESC LIMIT 30`,
  );
  return rows.map((s) => ({
    id: s.id,
    partnerId: s.partner_id,
    partnerName: s.name,
    partnerPhone: s.phone,
    jobCode: s.code ?? null,
    lat: s.lat,
    lng: s.lng,
    note: s.note,
    status: s.status,
    createdAt: iso(s.created_at),
    resolvedAt: iso(s.resolved_at),
  }));
}
