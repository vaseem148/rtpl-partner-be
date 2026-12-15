/**
 * Production onboarding: ops adds a technician, the technician signs in and waits for KYC,
 * the app-store review login, SMS failures, and serving the web app from the API server.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REVIEW_PHONE = '9876500000'; // the seeded "pending KYC" technician
const REVIEW_OTP = '246810';
const webDir = mkdtempSync(path.join(tmpdir(), 'fixgo-web-'));

const saved = { ...process.env };
let app: Express;
let closeDb: () => Promise<void>;

beforeAll(async () => {
  mkdirSync(path.join(webDir, 'assets'));
  writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>FixGo web</title>');
  writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'console.log(1)');
  Object.assign(process.env, { REVIEW_PHONE, REVIEW_OTP, WEB_DIST_DIR: webDir });

  const { openDatabase, db } = await import('../src/db/index.js');
  const { migrate } = await import('../src/db/schema.js');
  const { seedDatabase } = await import('../src/db/seed.js');
  const { hydratePresence } = await import('../src/services/presence.js');
  const { createApp } = await import('../src/app.js');
  const database = await openDatabase({ dir: null });
  await migrate(database);
  await seedDatabase(database, { history: false, bots: 2 });
  await hydratePresence();
  app = createApp();
  closeDb = () => db.close();
});

afterAll(async () => {
  await closeDb?.();
  process.env = saved;
  rmSync(webDir, { recursive: true, force: true });
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function login(phone: string, code = '123456') {
  const r1 = await request(app).post('/api/auth/otp/request').send({ phone });
  expect(r1.status).toBe(200);
  const r2 = await request(app).post('/api/auth/otp/verify').send({ phone, code });
  expect(r2.status).toBe(200);
  return r2.body as { accessToken: string; user: { role: string } };
}

describe('ops adds a technician', () => {
  let admin: string;
  beforeAll(async () => {
    admin = (await login('9000000001')).accessToken;
  });

  it('validates the form', async () => {
    const r = await request(app).post('/api/admin/partners').set(bearer(admin)).send({ name: 'A', phone: '12345', homeZone: '' });
    expect(r.status).toBe(400);
  });

  it('creates a pending technician who can sign in but not go online', async () => {
    const r = await request(app)
      .post('/api/admin/partners')
      .set(bearer(admin))
      .send({ name: 'Priya Sundar', phone: '+91 91234 56780', homeZone: 'velachery', skills: ['display', 'keyboard', 'made-up'], brands: ['Dell', 'HP'], vehicleType: 'scooter' });
    expect(r.status).toBe(201);
    const p = r.body.partner;
    expect(p.name).toBe('Priya Sundar');
    expect(p.phone).toBe('9123456780');
    expect(p.kycStatus).toBe('pending');
    expect(p.code).toMatch(/^FGP-\d+$/);
    expect(p.skills).toEqual(expect.arrayContaining(['diagnostics', 'display', 'keyboard']));
    expect(p.skills).not.toContain('made-up');

    const dup = await request(app).post('/api/admin/partners').set(bearer(admin)).send({ name: 'Someone Else', phone: '9123456780', homeZone: 'guindy' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('phone_taken');

    const tech = await login('9123456780');
    expect(tech.user.role).toBe('partner');
    const duty = await request(app).post('/api/partner/duty').set(bearer(tech.accessToken)).send({ online: true });
    expect(duty.status).toBe(403);

    const detail = await request(app).get(`/api/admin/partners/${p.id}`).set(bearer(admin));
    expect(detail.status).toBe(200);
    expect(detail.body.documents.length).toBeGreaterThanOrEqual(4);
  });

  it('is admin only', async () => {
    const tech = await login('9876543210');
    const r = await request(app).post('/api/admin/partners').set(bearer(tech.accessToken)).send({ name: 'X Y', phone: '9123400000', homeZone: 'guindy' });
    expect(r.status).toBe(403);
  });
});

describe('app-store review login', () => {
  it('accepts the fixed review code for the review number only', async () => {
    const ok = await login(REVIEW_PHONE, REVIEW_OTP);
    expect(ok.user.role).toBe('partner');

    await request(app).post('/api/auth/otp/request').send({ phone: REVIEW_PHONE });
    const wrong = await request(app).post('/api/auth/otp/verify').send({ phone: REVIEW_PHONE, code: '123456' });
    expect(wrong.status).toBe(401);
  });
});

describe('session check', () => {
  it('signs out a token whose account no longer exists', async () => {
    const { signAccessToken } = await import('../src/lib/auth.js');
    // Valid signature, but the account is gone (for example after the database was reset).
    for (const role of ['partner', 'admin'] as const) {
      const ghost = await signAccessToken({ id: `usr_gone_${role}`, role, name: 'Old account', phone: '9999999999' });
      const r = await request(app).get('/api/auth/me').set(bearer(ghost));
      expect(r.status).toBe(401);
    }
    const tech = await login('9876543210');
    const me = await request(app).get('/api/auth/me').set(bearer(tech.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.partner).toBeTruthy();
  });
});

describe('web app served by the API server', () => {
  it('serves files, client routes and keeps the API untouched', async () => {
    const home = await request(app).get('/').set('Accept', 'text/html');
    expect(home.status).toBe(200);
    expect(home.text).toContain('FixGo web');

    const deep = await request(app).get('/ops/bookings').set('Accept', 'text/html');
    expect(deep.status).toBe(200);
    expect(deep.text).toContain('FixGo web');

    const asset = await request(app).get('/assets/app-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');

    // A missing file is a 404, not the web app page (browsers ask for scripts with Accept: */*).
    const missing = await request(app).get('/assets/old-build-123.js').set('Accept', '*/*');
    expect(missing.status).toBe(404);

    const api404 = await request(app).get('/api/nope').set('Accept', 'text/html');
    expect(api404.status).toBe(404);
    expect(api404.body.error).toBeDefined();

    const health = await request(app).get('/health');
    expect(health.body.ok).toBe(true);
  });
});
