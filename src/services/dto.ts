/**
 * Row → API shape mappers. One job can be rendered for three audiences:
 *   partner – the technician doing the job
 *   admin   – ops control tower (everything)
 *   public  – the customer's tracking page (no partner earnings, OTPs only when relevant)
 */
import { PART_MAP, SERVICE_MAP, TIER_MAP, ZONE_MAP } from '../config/catalog.js';
import { env } from '../config/env.js';
import type { Row } from '../db/index.js';
import { firstName, initials, iso, maskPhone } from '../lib/util.js';
import { STATUS_LABEL, type JobStatus, type JobView } from '../types.js';

export const JOB_SELECT = `
  SELECT j.*,
         c.name  AS customer_name,
         c.phone AS customer_phone,
         u.name  AS partner_name,
         u.phone AS partner_phone,
         p.rating_avg     AS partner_rating_avg,
         p.rating_count   AS partner_rating_count,
         p.vehicle_type   AS partner_vehicle_type,
         p.vehicle_number AS partner_vehicle_number,
         p.code           AS partner_code,
         p.tier           AS partner_tier,
         p.jobs_completed AS partner_jobs
    FROM jobs j
    JOIN customers c ON c.id = j.customer_id
    LEFT JOIN partners p ON p.id = j.partner_id
    LEFT JOIN users u    ON u.id = j.partner_id`;

export function trackingUrl(token: string) {
  return `${env.PUBLIC_WEB_URL}/track/${token}`;
}

export function serviceSummary(key: string) {
  const s = SERVICE_MAP.get(key);
  return {
    key,
    name: s?.name ?? key,
    category: s?.category ?? 'repair',
    icon: s?.icon ?? 'wrench',
    durationMin: s?.durationMin ?? 45,
    skill: s?.skill ?? 'diagnostics',
  };
}

export function zoneName(key: string | null | undefined) {
  if (!key) return 'Custom location';
  return ZONE_MAP.get(key)?.name ?? key;
}

export interface JobEventDTO {
  id: number;
  type: string;
  message: string;
  actor: string;
  at: string;
  meta?: unknown;
}

export function toEvent(r: Row): JobEventDTO {
  return { id: r.id, type: r.type, message: r.message, actor: r.actor, at: iso(r.created_at)!, meta: r.meta ?? undefined };
}

export function toJob(r: Row, view: JobView, events?: JobEventDTO[]) {
  const status = r.status as JobStatus;
  const quote = r.quote ?? null;
  const job: Record<string, unknown> = {
    id: r.id,
    code: r.code,
    status,
    statusLabel: STATUS_LABEL[status] ?? status,
    service: serviceSummary(r.service_key),
    device: { brand: r.device_brand, model: r.device_model ?? null, serial: r.device_serial ?? null },
    issue: r.issue ?? '',
    location: { address: r.address, zone: r.zone ?? null, zoneName: zoneName(r.zone), lat: r.lat, lng: r.lng },
    priority: r.priority,
    paymentPref: r.payment_pref,
    pricing: {
      surge: r.surge,
      labour: r.labour_price,
      visitFee: r.visit_fee,
      partsTotal: r.parts_total,
      total: r.total_amount,
      tip: r.tip,
      ...(view !== 'public' ? { partnerEarning: r.partner_earning, earningBreakdown: r.earning_breakdown ?? null } : {}),
    },
    tripKm: r.trip_km ?? null,
    promisedEtaAt: iso(r.promised_eta_at),
    diagnosis: r.diagnosis ?? null,
    quote,
    photos: r.photos ?? [],
    payment: { method: r.payment_method ?? null, status: r.payment_status },
    rating: { byCustomer: r.customer_rating ?? null, feedback: r.customer_feedback ?? null, byPartner: r.partner_rating ?? null },
    cancel: r.cancel_reason ? { reason: r.cancel_reason, by: r.cancelled_by } : null,
    sim: r.sim,
    source: r.source,
    dispatchAttempts: r.dispatch_attempts,
    timestamps: {
      createdAt: iso(r.created_at),
      scheduledFor: iso(r.scheduled_for),
      acceptedAt: iso(r.accepted_at),
      tripStartedAt: iso(r.trip_started_at),
      arrivedAt: iso(r.arrived_at),
      workStartedAt: iso(r.work_started_at),
      quoteSentAt: iso(r.quote_sent_at),
      quoteDecidedAt: iso(r.quote_decided_at),
      finishedAt: iso(r.finished_at),
      completedAt: iso(r.completed_at),
      cancelledAt: iso(r.cancelled_at),
      updatedAt: iso(r.updated_at),
    },
  };

  const partner = r.partner_id
    ? {
        id: r.partner_id,
        name: r.partner_name,
        firstName: r.partner_name ? firstName(r.partner_name) : null,
        initials: r.partner_name ? initials(r.partner_name) : '',
        phone: r.partner_phone,
        rating: r.partner_rating_avg != null ? Math.round(r.partner_rating_avg * 10) / 10 : null,
        ratingCount: r.partner_rating_count ?? 0,
        jobs: r.partner_jobs ?? 0,
        vehicle: { type: r.partner_vehicle_type, number: r.partner_vehicle_number },
        code: r.partner_code,
        tier: r.partner_tier,
        tierName: TIER_MAP.get(r.partner_tier)?.name ?? r.partner_tier,
      }
    : null;

  if (view === 'partner') {
    job.customer = { name: r.customer_name, phone: r.customer_phone };
    if (env.DEV_HINTS && r.sim) job.devOtp = { start: r.start_otp, end: r.end_otp };
  } else if (view === 'admin') {
    job.customer = { name: r.customer_name, phone: r.customer_phone };
    job.partner = partner;
    job.otp = { start: r.start_otp, end: r.end_otp };
    job.trackingToken = r.tracking_token;
    job.trackingUrl = trackingUrl(r.tracking_token);
  } else {
    job.customer = { name: firstName(r.customer_name), phone: maskPhone(r.customer_phone) };
    job.partner = partner ? { ...partner, id: undefined, code: undefined } : null;
    // The start code also approves an on-site quote, so keep it visible while a quote waits.
    const showStart = ['assigned', 'en_route', 'arrived', 'awaiting_approval'].includes(status);
    const showEnd = status === 'repairing' || (status === 'diagnosing' && quote?.status === 'rejected') || (status === 'diagnosing' && r.service_key === 'diagnostics');
    job.otp = { start: showStart ? r.start_otp : null, end: showEnd ? r.end_otp : null };
    if (status === 'payment_pending') {
      job.upi = {
        vpa: env.COMPANY_UPI,
        amount: r.total_amount,
        uri: `upi://pay?pa=${encodeURIComponent(env.COMPANY_UPI)}&pn=FixGo&am=${r.total_amount}&tn=${encodeURIComponent(r.code)}&cu=INR`,
      };
    }
  }
  if (events) job.events = events;
  return job;
}

export function toPartnerProfile(r: Row) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    initials: initials(r.name ?? ''),
    phone: r.phone,
    email: r.email ?? null,
    city: r.city,
    homeZone: r.home_zone,
    homeZoneName: zoneName(r.home_zone),
    vehicle: { type: r.vehicle_type, number: r.vehicle_number },
    skills: r.skills ?? [],
    brands: r.brands ?? [],
    languages: r.languages ?? [],
    kycStatus: r.kyc_status,
    duty: r.duty,
    tier: r.tier,
    tierName: TIER_MAP.get(r.tier)?.name ?? r.tier,
    rating: Math.round((r.rating_avg ?? 5) * 100) / 100,
    ratingCount: r.rating_count ?? 0,
    jobsCompleted: r.jobs_completed ?? 0,
    cashLimit: r.cash_limit,
    settings: r.settings ?? {},
    bank: r.bank ?? null,
    isBot: r.is_bot,
    joinedAt: iso(r.joined_at),
    onlineSince: iso(r.online_since),
    lastLocation: r.last_lat != null ? { lat: r.last_lat, lng: r.last_lng, at: iso(r.last_seen_at) } : null,
  };
}

export function toOffer(o: Row, j: Row, partsInKit: Set<string>) {
  const service = SERVICE_MAP.get(j.service_key);
  const expiresAt = new Date(o.expires_at);
  return {
    id: o.id,
    jobId: j.id,
    jobCode: j.code,
    status: o.status,
    offeredAt: iso(o.offered_at),
    expiresAt: expiresAt.toISOString(),
    ttlSec: env.OFFER_TTL_SEC,
    secondsLeft: Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / 1000)),
    distanceKm: Math.round(o.distance_km * 10) / 10,
    etaMin: o.eta_min,
    earning: o.earning,
    surge: j.surge,
    priority: j.priority,
    paymentPref: j.payment_pref,
    service: serviceSummary(j.service_key),
    device: { brand: j.device_brand, model: j.device_model },
    issue: j.issue ?? '',
    area: zoneName(j.zone),
    approx: { lat: Math.round(j.lat * 500) / 500, lng: Math.round(j.lng * 500) / 500 },
    partsHint: (service?.suggestedParts ?? []).slice(0, 3).map((sku) => ({
      sku,
      name: PART_MAP.get(sku)?.name ?? sku,
      inKit: partsInKit.has(sku),
    })),
  };
}

export function toNotification(r: Row) {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    body: r.body,
    data: r.data ?? null,
    read: !!r.read_at,
    createdAt: iso(r.created_at),
  };
}
