import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { DIAGNOSIS_CHECKS } from '../config/catalog.js';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { currentUser, requireAuth } from '../lib/auth.js';
import { badRequest, conflict, forbidden, notFound, parse } from '../lib/http.js';
import { iso, uid } from '../lib/util.js';
import { opsFeed, emit, rooms } from '../realtime/io.js';
import { acceptOffer, currentOfferFor, rejectOffer } from '../services/dispatch.js';
import { loadJob } from '../services/jobBus.js';
import { incentiveProgress } from '../services/incentives.js';
import { createPartRequest, getKit, listPartRequests } from '../services/inventory.js';
import {
  activeJobFor,
  addPhoto,
  arrive,
  cancelByPartner,
  collectPayment,
  decideQuote,
  finishJob,
  partnerJobHistory,
  rateCustomer,
  saveDiagnosis,
  sendQuote,
  startTrip,
  verifyStartOtp,
} from '../services/jobs.js';
import { listNotifications, markAllRead } from '../services/notifications.js';
import { dashboard, getPartner, performance, setDuty } from '../services/partners.js';
import { isValidPosition, updatePosition } from '../services/presence.js';
import { simulator } from '../services/simulator.js';
import { bookSlot, cancelSlot, listSlots } from '../services/slots.js';
import { depositCash, earningsReport, listPayouts, requestPayout, walletSummary } from '../services/wallet.js';

export const partnerRouter = Router();
partnerRouter.use(requireAuth('partner'));

const me = (req: Parameters<typeof currentUser>[0]) => currentUser(req).id;

const position = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().nullish(),
  speed: z.number().nullish(),
  accuracy: z.number().nullish(),
});

// ── profile & duty ───────────────────────────────────────────────────────────
partnerRouter.get('/dashboard', async (req, res) => {
  res.json(await dashboard(me(req)));
});

partnerRouter.get('/profile', async (req, res) => {
  const id = me(req);
  const docs = await db.query(`SELECT * FROM partner_documents WHERE partner_id = $1 ORDER BY uploaded_at`, [id]);
  res.json({
    profile: await getPartner(id),
    documents: docs.map((d) => ({ id: d.id, type: d.type, label: d.label, numberMasked: d.number_masked, status: d.status, uploadedAt: iso(d.uploaded_at) })),
  });
});

const settingsSchema = z
  .object({
    sound: z.boolean(),
    vibration: z.boolean(),
    navigationApp: z.enum(['google', 'waze', 'apple']),
    language: z.enum(['en', 'ta', 'hi']),
    shareLiveLocation: z.boolean(),
    promoNotifications: z.boolean(),
    privacyMode: z.boolean(),
    autoNavigate: z.boolean(),
    darkMode: z.boolean(),
  })
  .partial();

partnerRouter.patch('/profile', async (req, res) => {
  const body = parse(
    z.object({
      settings: settingsSchema.optional(),
      email: z.string().email().nullish(),
      vehicleNumber: z.string().trim().min(4).max(20).optional(),
      languages: z.array(z.string().max(20)).max(6).optional(),
    }),
    req.body,
  );
  const id = me(req);
  if (body.settings) await db.query(`UPDATE partners SET settings = settings || $2::jsonb WHERE id = $1`, [id, JSON.stringify(body.settings)]);
  if (body.vehicleNumber) await db.query(`UPDATE partners SET vehicle_number = $2 WHERE id = $1`, [id, body.vehicleNumber.toUpperCase()]);
  if (body.languages) await db.query(`UPDATE partners SET languages = $2 WHERE id = $1`, [id, body.languages]);
  if (body.email !== undefined) await db.query(`UPDATE users SET email = $2 WHERE id = $1`, [id, body.email]);
  res.json(await getPartner(id));
});

partnerRouter.post('/duty', async (req, res) => {
  const body = parse(z.object({ online: z.boolean(), position: position.nullish() }), req.body);
  res.json(await setDuty(me(req), body.online, body.position ?? null));
});

partnerRouter.post('/location', async (req, res) => {
  const p = parse(position, req.body);
  await updatePosition(me(req), p);
  res.json({ ok: true });
});

// ── offers ───────────────────────────────────────────────────────────────────
partnerRouter.get('/offers/current', async (req, res) => {
  res.json({ offer: await currentOfferFor(me(req)) });
});

partnerRouter.post('/offers/:id/accept', async (req, res) => {
  const jobId = await acceptOffer(me(req), req.params.id);
  res.json({ job: await loadJob(jobId, 'partner') });
});

partnerRouter.post('/offers/:id/reject', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(2).max(120).default('Not available') }), req.body ?? {});
  await rejectOffer(me(req), req.params.id, reason);
  res.json({ ok: true });
});

partnerRouter.post('/test-job', async (req, res) => {
  if (!env.DEV_HINTS && !env.SIMULATOR) throw forbidden('Test jobs are disabled on this server');
  const jobId = await simulator.testJobFor(me(req));
  res.json({ jobId });
});

// ── jobs ─────────────────────────────────────────────────────────────────────
partnerRouter.get('/jobs/active', async (req, res) => {
  res.json({ job: await activeJobFor(me(req)) });
});

partnerRouter.get('/jobs', async (req, res) => {
  const q = parse(
    z.object({
      status: z.enum(['completed', 'cancelled', 'all']).default('all'),
      limit: z.coerce.number().int().min(1).max(100).default(30),
      offset: z.coerce.number().int().min(0).default(0),
    }),
    req.query,
  );
  res.json({ items: await partnerJobHistory(me(req), q) });
});

partnerRouter.get('/jobs/:id', async (req, res) => {
  const job = await loadJob(req.params.id, 'partner');
  const owner = await db.one(`SELECT partner_id FROM jobs WHERE id = $1`, [req.params.id]);
  if (!job || owner?.partner_id !== me(req)) throw notFound('Job not found');
  res.json({ job });
});

partnerRouter.post('/jobs/:id/start-trip', async (req, res) => {
  res.json({ job: await startTrip(me(req), req.params.id) });
});

partnerRouter.post('/jobs/:id/arrive', async (req, res) => {
  const { force } = parse(z.object({ force: z.boolean().default(false) }), req.body ?? {});
  res.json({ job: await arrive(me(req), req.params.id, force) });
});

const otpBody = z.object({ otp: z.string().trim().regex(/^\d{4}$/, 'Enter the 4-digit OTP') });

partnerRouter.post('/jobs/:id/verify-otp', async (req, res) => {
  const { otp } = parse(otpBody, req.body);
  res.json({ job: await verifyStartOtp(me(req), req.params.id, otp) });
});

partnerRouter.put('/jobs/:id/diagnosis', async (req, res) => {
  const keys = DIAGNOSIS_CHECKS.map((c) => c.key) as [string, ...string[]];
  const body = parse(
    z.object({
      checks: z.partialRecord(z.enum(keys), z.enum(['ok', 'issue', 'na'])),
      notes: z.string().max(1000).optional(),
      serial: z.string().max(40).optional(),
    }),
    req.body,
  );
  res.json({ job: await saveDiagnosis(me(req), req.params.id, body as Parameters<typeof saveDiagnosis>[2]) });
});

partnerRouter.post('/jobs/:id/quote', async (req, res) => {
  const body = parse(
    z.object({
      items: z.array(z.object({ sku: z.string(), qty: z.number().int().min(1).max(5) })).max(8),
      note: z.string().max(300).optional(),
    }),
    req.body,
  );
  res.json({ job: await sendQuote(me(req), req.params.id, body) });
});

partnerRouter.post('/jobs/:id/quote/onsite', async (req, res) => {
  const body = parse(z.object({ decision: z.enum(['approve', 'reject']), otp: z.string().trim() }), req.body);
  await decideQuote(req.params.id, body.decision, 'partner_onsite', { partnerId: me(req), otp: body.otp });
  res.json({ job: await loadJob(req.params.id, 'partner') });
});

partnerRouter.post('/jobs/:id/finish', async (req, res) => {
  const { otp } = parse(otpBody, req.body);
  res.json({ job: await finishJob(me(req), req.params.id, otp) });
});

partnerRouter.post('/jobs/:id/collect', async (req, res) => {
  const { method } = parse(z.object({ method: z.enum(['cash', 'upi', 'online']) }), req.body);
  res.json(await collectPayment(me(req), req.params.id, method));
});

partnerRouter.post('/jobs/:id/cancel', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(160) }), req.body);
  await cancelByPartner(me(req), req.params.id, reason);
  res.json({ ok: true });
});

partnerRouter.post('/jobs/:id/rate-customer', async (req, res) => {
  const { rating } = parse(z.object({ rating: z.number().int().min(1).max(5) }), req.body);
  res.json({ job: await rateCustomer(me(req), req.params.id, rating) });
});

const uploadRoot = path.resolve(env.UPLOAD_DIR);
mkdirSync(uploadRoot, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(uploadRoot, new Date().toISOString().slice(0, 7));
      mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.jpg').toLowerCase().replace(/[^a-z0-9.]/g, '');
      cb(null, `${uid()}${ext.length <= 6 ? ext : '.jpg'}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

partnerRouter.post('/jobs/:id/photos', upload.single('photo'), async (req, res) => {
  if (!req.file) throw badRequest('Attach an image in the "photo" field');
  const tag = z.enum(['before', 'after', 'damage', 'serial']).catch('before').parse(req.body?.tag);
  const rel = path.relative(uploadRoot, req.file.path).split(path.sep).join('/');
  res.json({ job: await addPhoto(me(req), req.params.id, `/uploads/${rel}`, tag) });
});

// ── money ────────────────────────────────────────────────────────────────────
partnerRouter.get('/earnings', async (req, res) => {
  const { range } = parse(z.object({ range: z.enum(['today', 'week', 'month']).default('week') }), req.query);
  res.json(await earningsReport(me(req), range));
});

partnerRouter.get('/wallet', async (req, res) => {
  const id = me(req);
  res.json({ summary: await walletSummary(db, id), payouts: await listPayouts(id) });
});

partnerRouter.post('/payouts', async (req, res) => {
  const { amount } = parse(z.object({ amount: z.number().int().positive() }), req.body);
  res.json(await requestPayout(me(req), amount));
});

partnerRouter.post('/cash-deposit', async (req, res) => {
  const { amount } = parse(z.object({ amount: z.number().int().positive() }), req.body);
  res.json(await depositCash(me(req), amount));
});

partnerRouter.get('/incentives', async (req, res) => {
  res.json({ items: await incentiveProgress(me(req)) });
});

partnerRouter.get('/performance', async (req, res) => {
  res.json(await performance(me(req)));
});

// ── kit ──────────────────────────────────────────────────────────────────────
partnerRouter.get('/inventory', async (req, res) => {
  res.json(await getKit(me(req)));
});

partnerRouter.get('/part-requests', async (req, res) => {
  res.json({ items: await listPartRequests(me(req)) });
});

partnerRouter.post('/part-requests', async (req, res) => {
  const body = parse(
    z.object({
      items: z.array(z.object({ sku: z.string(), qty: z.number().int().min(1).max(20) })).min(1).max(15),
      note: z.string().max(300).optional(),
    }),
    req.body,
  );
  res.json({ id: await createPartRequest(me(req), body.items, body.note) });
});

// ── shifts ───────────────────────────────────────────────────────────────────
partnerRouter.get('/slots', async (req, res) => {
  const { zone } = parse(z.object({ zone: z.string().optional() }), req.query);
  res.json({ items: await listSlots(me(req), zone) });
});

partnerRouter.post('/slots/:id/book', async (req, res) => {
  await bookSlot(me(req), req.params.id);
  res.json({ ok: true });
});

partnerRouter.delete('/slots/:id/book', async (req, res) => {
  await cancelSlot(me(req), req.params.id);
  res.json({ ok: true });
});

// ── inbox & safety ───────────────────────────────────────────────────────────
partnerRouter.get('/notifications', async (req, res) => {
  res.json(await listNotifications(me(req)));
});

partnerRouter.post('/notifications/read-all', async (req, res) => {
  await markAllRead(me(req));
  res.json({ ok: true });
});

partnerRouter.post('/sos', async (req, res) => {
  const body = parse(z.object({ lat: z.number().nullish(), lng: z.number().nullish(), note: z.string().max(300).optional() }), req.body ?? {});
  const id = me(req);
  const active = await activeJobFor(id);
  const sosId = uid();
  await db.query(`INSERT INTO sos_alerts (id, partner_id, job_id, lat, lng, note) VALUES ($1, $2, $3, $4, $5, $6)`, [
    sosId,
    id,
    active?.id ?? null,
    body.lat ?? null,
    body.lng ?? null,
    body.note ?? null,
  ]);
  if (body.lat != null && body.lng != null && isValidPosition(body)) await updatePosition(id, { lat: body.lat, lng: body.lng });
  const user = currentUser(req);
  opsFeed('alert', 'danger', `🚨 SOS from ${user.name}${active ? ` during ${active.code}` : ''}`, { sosId, partnerId: id });
  emit(rooms.ops, 'ops:sos', { id: sosId, partnerId: id, name: user.name, lat: body.lat, lng: body.lng });
  res.json({ id: sosId, message: 'Help is on the way. Our safety team will call you within 2 minutes.' });
});

// ── account deletion (store requirement) ─────────────────────────────────────
partnerRouter.post('/account/delete-request', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), req.body ?? {});
  const id = me(req);
  const user = currentUser(req);
  const active = await activeJobFor(id);
  if (active) throw conflict('Finish or release your current job before deleting your account.', 'active_job');
  const existing = await db.one(`SELECT id FROM account_deletion_requests WHERE user_id = $1 AND status = 'pending'`, [id]);
  const requestId = existing?.id ?? uid();
  if (!existing) {
    await db.query(`INSERT INTO account_deletion_requests (id, user_id, name, phone, role, reason) VALUES ($1, $2, $3, $4, $5, $6)`, [
      requestId,
      id,
      user.name,
      user.phone,
      user.role,
      reason ?? null,
    ]);
  }
  await setDuty(id, false, null).catch(() => undefined);
  await db.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
  opsFeed('system', 'warning', `${user.name} requested account deletion`, { partnerId: id });
  res.json({ id: requestId, message: 'Your account is scheduled for deletion within 30 days. You have been signed out on all devices.' });
});
