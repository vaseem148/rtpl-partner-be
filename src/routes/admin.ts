import { Router } from 'express';
import { z } from 'zod';
import { DEVICE_BRANDS, SERVICE_MAP } from '../config/catalog.js';
import { db } from '../db/index.js';
import { requireAuth } from '../lib/auth.js';
import { notFound, parse } from '../lib/http.js';
import { iso, randInt } from '../lib/util.js';
import { emit, opsFeed, recentFeed, rooms } from '../realtime/io.js';
import { analytics, listJobs, listPartners, listSos, liveSnapshot, overview, partnerDetail } from '../services/admin.js';
import { radiusForAttempt, rankCandidates } from '../services/dispatch.js';
import { loadJob } from '../services/jobBus.js';
import { listPartRequests, updatePartRequest } from '../services/inventory.js';
import { cancelJob, createJob, manualAssign, redispatch } from '../services/jobs.js';
import { notify } from '../services/notifications.js';
import { createPartner } from '../services/onboarding.js';
import { simulator } from '../services/simulator.js';

export const adminRouter = Router();
adminRouter.use(requireAuth('admin'));

adminRouter.get('/overview', async (_req, res) => {
  res.json(await overview());
});

adminRouter.get('/live', async (_req, res) => {
  res.json(await liveSnapshot());
});

adminRouter.get('/feed', (_req, res) => {
  res.json({ items: recentFeed(150) });
});

adminRouter.get('/jobs', async (req, res) => {
  const q = parse(
    z.object({
      group: z.enum(['open', 'active', 'completed', 'cancelled', 'all']).default('all'),
      q: z.string().trim().max(60).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      offset: z.coerce.number().int().min(0).default(0),
    }),
    req.query,
  );
  res.json(await listJobs({ group: q.group === 'all' ? undefined : q.group, q: q.q || undefined, limit: q.limit, offset: q.offset }));
});

adminRouter.get('/jobs/:id', async (req, res) => {
  const job = await loadJob(req.params.id, 'admin');
  if (!job) throw notFound('Job not found');
  const offers = await db.query(
    `SELECT o.*, u.name FROM job_offers o JOIN users u ON u.id = o.partner_id WHERE o.job_id = $1 ORDER BY o.offered_at`,
    [req.params.id],
  );
  const track = await db.query(`SELECT lat, lng FROM job_tracks WHERE job_id = $1 ORDER BY id`, [req.params.id]);
  res.json({
    job,
    offers: offers.map((o) => ({
      id: o.id,
      partnerId: o.partner_id,
      partnerName: o.name,
      attempt: o.attempt,
      score: o.score,
      detail: o.score_detail,
      distanceKm: o.distance_km,
      etaMin: o.eta_min,
      earning: o.earning,
      status: o.status,
      rejectReason: o.reject_reason,
      offeredAt: iso(o.offered_at),
      respondedAt: iso(o.responded_at),
    })),
    track,
  });
});

/** Dispatch explainability: who would get this job right now, and why. */
adminRouter.get('/jobs/:id/candidates', async (req, res) => {
  const job = await db.one(`SELECT * FROM jobs WHERE id = $1`, [req.params.id]);
  if (!job) throw notFound('Job not found');
  const radius = Math.max(radiusForAttempt(Math.max(1, job.dispatch_attempts)), 12);
  res.json({ radiusKm: radius, items: (await rankCandidates(job, { radiusKm: radius })).slice(0, 10) });
});

const createSchema = z.object({
  customer: z.object({
    name: z.string().trim().min(2).max(60),
    phone: z
      .string()
      .transform((v) => v.replace(/\D/g, '').slice(-10))
      .refine((v) => /^[6-9]\d{9}$/.test(v), 'Enter a valid 10-digit mobile number'),
  }),
  serviceKey: z.string().refine((k) => SERVICE_MAP.has(k), 'Unknown service'),
  deviceBrand: z.string().refine((b) => DEVICE_BRANDS.some((d) => d.name === b), 'Unknown brand'),
  deviceModel: z.string().trim().max(60).optional(),
  issue: z.string().trim().max(500).optional(),
  address: z.string().trim().min(5).max(200),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  priority: z.enum(['normal', 'express']).default('normal'),
  paymentPref: z.enum(['cash', 'online']).default('cash'),
  scheduledFor: z.string().datetime().nullish(),
});

adminRouter.post('/jobs', async (req, res) => {
  const body = parse(createSchema, req.body);
  const id = await createJob(body, { source: 'ops' });
  res.status(201).json({ job: await loadJob(id, 'admin') });
});

adminRouter.post('/jobs/:id/assign', async (req, res) => {
  const { partnerId } = parse(z.object({ partnerId: z.string().min(1) }), req.body);
  await manualAssign(req.params.id, partnerId);
  res.json({ job: await loadJob(req.params.id, 'admin') });
});

adminRouter.post('/jobs/:id/redispatch', async (req, res) => {
  await redispatch(req.params.id);
  res.json({ job: await loadJob(req.params.id, 'admin') });
});

adminRouter.post('/jobs/:id/cancel', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(160) }), req.body);
  await cancelJob(req.params.id, 'admin', reason);
  res.json({ job: await loadJob(req.params.id, 'admin') });
});

adminRouter.get('/partners', async (_req, res) => {
  res.json({ items: await listPartners() });
});

adminRouter.post('/partners', async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(2, 'Enter the full name').max(60),
      phone: z
        .string()
        .transform((v) => v.replace(/\D/g, '').slice(-10))
        .refine((v) => /^[6-9]\d{9}$/.test(v), 'Enter a valid 10-digit mobile number'),
      email: z.string().trim().email('Enter a valid email').max(120).optional().or(z.literal('').transform(() => undefined)),
      homeZone: z.string().trim().min(1, 'Pick a home area'),
      skills: z.array(z.string().max(30)).max(12).default([]),
      brands: z.array(z.string().max(30)).max(16).default([]),
      languages: z.array(z.string().max(20)).max(8).default([]),
      vehicleType: z.enum(['bike', 'scooter', 'car', 'public']).default('bike'),
      vehicleNumber: z.string().trim().max(20).optional(),
      cashLimit: z.number().int().min(0).max(50000).optional(),
    }),
    req.body,
  );
  const partner = await createPartner(body);
  res.status(201).json({ partner });
});

adminRouter.get('/partners/:id', async (req, res) => {
  res.json(await partnerDetail(req.params.id));
});

adminRouter.patch('/partners/:id', async (req, res) => {
  const body = parse(
    z.object({ kycStatus: z.enum(['pending', 'verified', 'rejected']).optional(), cashLimit: z.number().int().min(0).max(50000).optional() }),
    req.body,
  );
  const id = req.params.id;
  const p = await db.one(`SELECT kyc_status FROM partners WHERE id = $1`, [id]);
  if (!p) throw notFound('Technician not found');
  if (body.kycStatus && body.kycStatus !== p.kyc_status) {
    await db.query(`UPDATE partners SET kyc_status = $2 WHERE id = $1`, [id, body.kycStatus]);
    await db.query(`UPDATE partner_documents SET status = $2, verified_at = CASE WHEN $2 = 'verified' THEN now() ELSE NULL END WHERE partner_id = $1`, [
      id,
      body.kycStatus,
    ]);
    await notify(db, id, {
      type: 'system',
      title: body.kycStatus === 'verified' ? 'You are verified! 🎉' : body.kycStatus === 'rejected' ? 'Verification failed' : 'Verification pending',
      body:
        body.kycStatus === 'verified'
          ? 'Your documents are approved. Go online and start earning.'
          : 'Please re-upload clear copies of your documents.',
    });
    opsFeed('partner', body.kycStatus === 'verified' ? 'success' : 'warning', `KYC ${body.kycStatus} for technician ${id.slice(0, 6)}`);
  }
  if (body.cashLimit !== undefined) await db.query(`UPDATE partners SET cash_limit = $2 WHERE id = $1`, [id, body.cashLimit]);
  res.json(await partnerDetail(id));
});

adminRouter.get('/part-requests', async (_req, res) => {
  res.json({ items: await listPartRequests() });
});

adminRouter.patch('/part-requests/:id', async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['approved', 'rejected']) }), req.body);
  await updatePartRequest(req.params.id, status);
  res.json({ ok: true });
});

adminRouter.get('/sos', async (_req, res) => {
  res.json({ items: await listSos() });
});

adminRouter.patch('/sos/:id', async (req, res) => {
  const row = await db.one(`UPDATE sos_alerts SET status = 'resolved', resolved_at = now() WHERE id = $1 RETURNING partner_id`, [req.params.id]);
  if (!row) throw notFound('Alert not found');
  await notify(db, row.partner_id, { type: 'alert', title: 'SOS resolved', body: 'Our safety team marked your SOS as resolved. Stay safe!' });
  emit(rooms.ops, 'ops:sos', { id: req.params.id, resolved: true });
  res.json({ ok: true });
});

// ── account deletion requests ────────────────────────────────────────────────
adminRouter.get('/deletion-requests', async (_req, res) => {
  const rows = await db.query(`SELECT * FROM account_deletion_requests ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 200`);
  res.json({
    items: rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      phone: r.phone,
      role: r.role,
      reason: r.reason,
      status: r.status,
      createdAt: iso(r.created_at),
      completedAt: iso(r.completed_at),
    })),
  });
});

/**
 * Completes a deletion: personal data is erased or anonymised, while job,
 * wallet and payout rows stay (needed for tax / accounting) without identity.
 */
adminRouter.patch('/deletion-requests/:id', async (req, res) => {
  await db.tx(async (q) => {
    const r = await q.one(`SELECT * FROM account_deletion_requests WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!r) throw notFound('Request not found');
    if (r.status === 'completed') return;
    const uidShort = String(r.user_id).slice(0, 8);
    await q.query(`DELETE FROM partner_documents WHERE partner_id = $1`, [r.user_id]);
    await q.query(`DELETE FROM notifications WHERE user_id = $1`, [r.user_id]);
    await q.query(`DELETE FROM refresh_tokens WHERE user_id = $1`, [r.user_id]);
    // Location history: trip breadcrumbs and SOS coordinates.
    await q.query(`DELETE FROM job_tracks WHERE job_id IN (SELECT id FROM jobs WHERE partner_id = $1)`, [r.user_id]);
    await q.query(`UPDATE sos_alerts SET lat = NULL, lng = NULL, note = NULL WHERE partner_id = $1`, [r.user_id]);
    await q.query(
      `UPDATE partners SET duty = 'offline', kyc_status = 'rejected', vehicle_number = NULL, languages = '{}', settings = '{}'::jsonb,
                           bank = NULL, last_lat = NULL, last_lng = NULL, last_seen_at = NULL, online_since = NULL
        WHERE id = $1`,
      [r.user_id],
    );
    await q.query(`UPDATE users SET name = 'Deleted partner', phone = $2, email = NULL WHERE id = $1`, [r.user_id, `deleted-${uidShort}`]);
    await q.query(`UPDATE account_deletion_requests SET status = 'completed', completed_at = now(), name = 'Deleted partner', phone = $2 WHERE id = $1`, [
      r.id,
      `deleted-${uidShort}`,
    ]);
  });
  opsFeed('system', 'info', 'Account deletion completed');
  res.json({ ok: true });
});

adminRouter.get('/analytics', async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(31).default(14) }), req.query);
  res.json(await analytics(days));
});

adminRouter.get('/simulator', (_req, res) => {
  res.json(simulator.status());
});

adminRouter.post('/simulator', async (req, res) => {
  const body = parse(z.object({ running: z.boolean(), jobsPerMin: z.number().min(0.2).max(12).optional() }), req.body);
  res.json(body.running ? await simulator.start(body.jobsPerMin) : await simulator.stop());
});

adminRouter.post('/simulator/burst', async (req, res) => {
  const { count } = parse(z.object({ count: z.number().int().min(1).max(15).default(5) }), req.body ?? {});
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await simulator.createRandomJob());
  opsFeed('system', 'warning', `Demand spike: ${count} bookings injected`);
  res.json({ created: ids.length, sample: randInt(0, ids.length - 1) });
});
