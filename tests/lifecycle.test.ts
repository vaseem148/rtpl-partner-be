/**
 * End-to-end API test on an in-memory Postgres (PGlite):
 * booking → dispatch → offer → accept → trip → OTP → diagnosis → quote → customer approval
 * → completion OTP → cash collection → wallet/inventory/rating side effects.
 */
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let app: Express;
let closeDb: () => Promise<void>;
let sweepOnce: () => Promise<void>;
let rawDb: { query: (sql: string, params?: unknown[]) => Promise<any[]> };

beforeAll(async () => {
  const { openDatabase, db } = await import('../src/db/index.js');
  const { migrate } = await import('../src/db/schema.js');
  const { seedDatabase } = await import('../src/db/seed.js');
  const { hydratePresence } = await import('../src/services/presence.js');
  const { createApp } = await import('../src/app.js');
  const dispatch = await import('../src/services/dispatch.js');
  const database = await openDatabase({ dir: null });
  await migrate(database);
  await seedDatabase(database, { history: false, bots: 3 });
  await hydratePresence();
  app = createApp();
  closeDb = () => db.close();
  sweepOnce = dispatch.sweepOnce;
  rawDb = db;
});

afterAll(async () => {
  await closeDb?.();
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function login(phone: string) {
  const r1 = await request(app).post('/api/auth/otp/request').send({ phone });
  expect(r1.status).toBe(200);
  expect(r1.body.devCode).toBe('123456');
  const r2 = await request(app).post('/api/auth/otp/verify').send({ phone, code: '123456' });
  expect(r2.status).toBe(200);
  return r2.body.accessToken as string;
}

const get = (url: string, token: string) => request(app).get(url).set(bearer(token));
const post = (url: string, token: string, body: object = {}) => request(app).post(url).set(bearer(token)).send(body);

describe('auth', () => {
  it('rejects unknown numbers and wrong codes', async () => {
    const r = await request(app).post('/api/auth/otp/request').send({ phone: '9111111111' });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('not_registered');
    await request(app).post('/api/auth/otp/request').send({ phone: '9876543210' });
    const bad = await request(app).post('/api/auth/otp/verify').send({ phone: '9876543210', code: '000000' });
    expect(bad.status).toBe(401);
  });

  it('protects partner routes and rotates refresh tokens', async () => {
    expect((await request(app).get('/api/partner/dashboard')).status).toBe(401);
    await request(app).post('/api/auth/otp/request').send({ phone: '9876543210' });
    const v = await request(app).post('/api/auth/otp/verify').send({ phone: '+91 98765 43210', code: '123456' });
    expect(v.body.partner.code).toBe('FGP-1001');
    const r = await request(app).post('/api/auth/refresh').send({ refreshToken: v.body.refreshToken });
    expect(r.status).toBe(200);
    const reuse = await request(app).post('/api/auth/refresh').send({ refreshToken: v.body.refreshToken });
    expect(reuse.status).toBe(401);
  });
});

describe('job lifecycle', () => {
  it('runs a booking from dispatch to payment and rating', async () => {
    const admin = await login('9000000001');
    const tech = await login('9876543210');

    let r = await post('/api/partner/duty', tech, { online: true, position: { lat: 13.0067, lng: 80.2206 } });
    expect(r.status).toBe(200);
    expect(r.body.duty).toBe('online');

    r = await post('/api/admin/jobs', admin, {
      customer: { name: 'Test Customer', phone: '9123456780' },
      serviceKey: 'ram_upgrade',
      deviceBrand: 'HP',
      deviceModel: 'Pavilion 15',
      issue: 'Very slow with Chrome',
      address: '12, Test Street, Guindy',
      lat: 13.01,
      lng: 80.225,
      paymentPref: 'cash',
    });
    expect(r.status).toBe(201);
    const jobId = r.body.job.id as string;
    const token = r.body.job.trackingToken as string;
    const { start, end } = r.body.job.otp as { start: string; end: string };

    r = await get('/api/partner/offers/current', tech);
    expect(r.body.offer?.jobId).toBe(jobId);
    expect(r.body.offer.earning).toBeGreaterThan(0);
    expect(r.body.offer.secondsLeft).toBeGreaterThan(20);

    r = await post(`/api/partner/offers/${r.body.offer.id}/accept`, tech);
    expect(r.status).toBe(200);
    expect(r.body.job.status).toBe('assigned');

    r = await post(`/api/partner/jobs/${jobId}/start-trip`, tech);
    expect(r.body.job.status).toBe('en_route');

    // geofence: too far away until we move
    r = await post(`/api/partner/jobs/${jobId}/arrive`, tech);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('too_far');
    await post('/api/partner/location', tech, { lat: 13.0101, lng: 80.2251 });
    r = await post(`/api/partner/jobs/${jobId}/arrive`, tech);
    expect(r.body.job.status).toBe('arrived');

    // customer sees the start OTP, partner must enter it
    let pub = await request(app).get(`/api/track/${token}`);
    expect(pub.body.job.otp.start).toBe(start);
    expect(pub.body.job.pricing.partnerEarning).toBeUndefined();

    r = await post(`/api/partner/jobs/${jobId}/verify-otp`, tech, { otp: start === '0000' ? '1111' : '0000' });
    expect(r.status).toBe(422);
    r = await post(`/api/partner/jobs/${jobId}/verify-otp`, tech, { otp: start });
    expect(r.body.job.status).toBe('diagnosing');

    r = await request(app)
      .put(`/api/partner/jobs/${jobId}/diagnosis`)
      .set(bearer(tech))
      .send({ checks: { power: 'ok', storage: 'ok', thermal: 'issue' }, notes: 'Only 8GB RAM', serial: '5CD1234567' });
    expect(r.status).toBe(200);
    expect(r.body.job.device.serial).toBe('5CD1234567');

    r = await post(`/api/partner/jobs/${jobId}/quote`, tech, { items: [{ sku: 'RAM-16-DDR4', qty: 1 }] });
    expect(r.body.job.status).toBe('awaiting_approval');
    const quoteTotal = r.body.job.quote.total as number;
    expect(quoteTotal).toBe(r.body.job.pricing.labour + 3899);

    pub = await request(app).post(`/api/track/${token}/quote`).send({ decision: 'approve' });
    expect(pub.body.job.status).toBe('repairing');
    expect(pub.body.job.otp.end).toBe(end);

    r = await post(`/api/partner/jobs/${jobId}/finish`, tech, { otp: end });
    expect(r.body.job.status).toBe('payment_pending');

    r = await post(`/api/partner/jobs/${jobId}/collect`, tech, { method: 'cash' });
    expect(r.status).toBe(200);
    expect(r.body.job.status).toBe('completed');
    const earning = r.body.job.pricing.partnerEarning as number;
    expect(earning).toBeGreaterThan(0);

    const wallet = await get('/api/partner/wallet', tech);
    expect(wallet.body.summary.cashInHand).toBe(quoteTotal);
    expect(wallet.body.summary.balance).toBe(earning - quoteTotal);

    const kit = await get('/api/partner/inventory', tech);
    const ram = kit.body.items.find((i: { sku: string }) => i.sku === 'RAM-16-DDR4');
    expect(ram.qty).toBe(1);

    pub = await request(app).post(`/api/track/${token}/rate`).send({ rating: 5, feedback: 'Great', tip: 50 });
    expect(pub.status).toBe(200);
    const again = await request(app).post(`/api/track/${token}/rate`).send({ rating: 4 });
    expect(again.status).toBe(409);

    const after = await get('/api/partner/wallet', tech);
    expect(after.body.summary.balance).toBe(earning - quoteTotal + 50);

    const dash = await get('/api/partner/dashboard', tech);
    expect(dash.body.today.jobs).toBe(1);
    expect(dash.body.profile.duty).toBe('online');
    expect(dash.body.activeJob).toBeNull();
  });

  it('re-offers to the next technician when one declines', async () => {
    const admin = await login('9000000001');
    const tech = await login('9876543210');
    const bot = await login('9840000010');
    const velachery = { lat: 12.9791, lng: 80.2209 };
    await post('/api/partner/duty', tech, { online: true, position: { lat: 12.982, lng: 80.222 } });
    await post('/api/partner/duty', bot, { online: true, position: velachery });

    const r = await post('/api/admin/jobs', admin, {
      customer: { name: 'Second Customer', phone: '9123456781' },
      serviceKey: 'diagnostics',
      deviceBrand: 'Dell',
      address: '4, Lake View Road, Velachery',
      lat: 12.9795,
      lng: 80.221,
      paymentPref: 'online',
    });
    const jobId = r.body.job.id as string;

    const offers = await rawDb.query(`SELECT partner_id, status FROM job_offers WHERE job_id = $1`, [jobId]);
    expect(offers).toHaveLength(1);
    const firstToken = offers[0].partner_id === (await me(tech)) ? tech : bot;
    const secondToken = firstToken === tech ? bot : tech;

    const current = await get('/api/partner/offers/current', firstToken);
    const rej = await post(`/api/partner/offers/${current.body.offer.id}/reject`, firstToken, { reason: 'Too far from my location' });
    expect(rej.status).toBe(200);
    await new Promise((res) => setTimeout(res, 200));

    const next = await get('/api/partner/offers/current', secondToken);
    expect(next.body.offer?.jobId).toBe(jobId);

    // candidates endpoint explains the ranking
    const cands = await get(`/api/admin/jobs/${jobId}/candidates`, admin);
    expect(Array.isArray(cands.body.items)).toBe(true);

    // offer expiry → sweeper re-dispatches (nobody left) and the job keeps searching
    await rawDb.query(`UPDATE job_offers SET expires_at = now() - interval '1 second' WHERE job_id = $1 AND status = 'pending'`, [jobId]);
    await sweepOnce();
    const st = await rawDb.query(`SELECT status, dispatch_attempts FROM jobs WHERE id = $1`, [jobId]);
    expect(st[0].status).toBe('searching');
    expect(st[0].dispatch_attempts).toBeGreaterThanOrEqual(3);

    const cancel = await post(`/api/admin/jobs/${jobId}/cancel`, admin, { reason: 'Test cleanup' });
    expect(cancel.body.job.status).toBe('cancelled');
  });

  it('serves earnings, performance, slots and ops analytics', async () => {
    const admin = await login('9000000001');
    const tech = await login('9876543210');
    const e = await get('/api/partner/earnings?range=week', tech);
    expect(e.status).toBe(200);
    expect(e.body.jobs).toBeGreaterThanOrEqual(1);
    const perf = await get('/api/partner/performance', tech);
    expect(perf.body.rating).toBeGreaterThan(0);
    const slots = await get('/api/partner/slots', tech);
    expect(slots.body.items.length).toBeGreaterThan(10);
    const ov = await get('/api/admin/overview', admin);
    expect(ov.body.jobs.completedToday).toBeGreaterThanOrEqual(1);
    const an = await get('/api/admin/analytics?days=7', admin);
    expect(an.body.series).toHaveLength(7);
    const forbidden = await get('/api/admin/overview', tech);
    expect(forbidden.status).toBe(403);
  });
});

async function me(token: string) {
  const r = await request(app).get('/api/auth/me').set(bearer(token));
  return r.body.user.id as string;
}
