/**
 * Runtime configuration. Reads `.env` (if present) using Node's built-in loader,
 * then validates and normalises every value in one place.
 */
try {
  process.loadEnvFile();
} catch {
  /* no .env file – defaults apply */
}

const e = process.env;

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const flag = (v: string | undefined, d: boolean): boolean => {
  if (v === undefined || v.trim() === '') return d;
  return ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase());
};

const NODE_ENV = (e.NODE_ENV ?? 'development') as 'development' | 'production' | 'test';
const isProd = NODE_ENV === 'production';
const isTest = NODE_ENV === 'test' || flag(e.VITEST, false);

const DEFAULT_SECRET = 'dev-secret-change-me-in-production-0123456789';

export const env = {
  NODE_ENV,
  isProd,
  isTest,
  PORT: num(e.PORT, 4000),
  HOST: e.HOST?.trim() || '0.0.0.0',
  DATABASE_URL: e.DATABASE_URL?.trim() || undefined,
  PGLITE_DIR: e.PGLITE_DIR?.trim() || './data/pglite',
  JWT_SECRET: e.JWT_SECRET?.trim() || DEFAULT_SECRET,
  ACCESS_TOKEN_TTL_MIN: num(e.ACCESS_TOKEN_TTL_MIN, 120),
  REFRESH_TOKEN_DAYS: num(e.REFRESH_TOKEN_DAYS, 30),
  CORS_ORIGIN: e.CORS_ORIGIN?.trim() || '*',
  PUBLIC_WEB_URL: (e.PUBLIC_WEB_URL?.trim() || 'http://localhost:5173').replace(/\/$/, ''),
  OFFER_TTL_SEC: num(e.OFFER_TTL_SEC, 30),
  SIMULATOR: flag(e.SIMULATOR, !isProd && !isTest),
  SIM_BOTS: num(e.SIM_BOTS, 14),
  SIM_JOBS_PER_MIN: num(e.SIM_JOBS_PER_MIN, 1.5),
  DEV_HINTS: flag(e.DEV_HINTS, !isProd),
  UPLOAD_DIR: e.UPLOAD_DIR?.trim() || './storage/uploads',
  COMPANY_UPI: e.COMPANY_UPI?.trim() || 'fixgo.payments@upi',

  /** Empty database: create the demo city (technicians, bots, history) or start clean with one admin. */
  SEED_DEMO: flag(e.SEED_DEMO, !isProd),
  ADMIN_PHONE: e.ADMIN_PHONE?.replace(/\D/g, '').slice(-10) || undefined,
  ADMIN_NAME: e.ADMIN_NAME?.trim() || 'Ops Admin',

  /** Serve the built web app (partner fe/web/dist) from this server, so API and web share one domain. */
  WEB_DIST_DIR: e.WEB_DIST_DIR?.trim() || undefined,

  /** How login codes reach technicians: log | webhook | twilio | msg91. */
  SMS_PROVIDER: (e.SMS_PROVIDER?.trim().toLowerCase() || 'log') as 'log' | 'webhook' | 'twilio' | 'msg91',
  SMS_WEBHOOK_URL: e.SMS_WEBHOOK_URL?.trim() || undefined,
  SMS_WEBHOOK_SECRET: e.SMS_WEBHOOK_SECRET?.trim() || undefined,
  TWILIO_ACCOUNT_SID: e.TWILIO_ACCOUNT_SID?.trim() || undefined,
  TWILIO_AUTH_TOKEN: e.TWILIO_AUTH_TOKEN?.trim() || undefined,
  TWILIO_FROM: e.TWILIO_FROM?.trim() || undefined,
  TWILIO_MESSAGING_SERVICE_SID: e.TWILIO_MESSAGING_SERVICE_SID?.trim() || undefined,
  MSG91_AUTH_KEY: e.MSG91_AUTH_KEY?.trim() || undefined,
  MSG91_TEMPLATE_ID: e.MSG91_TEMPLATE_ID?.trim() || undefined,

  /** One fixed login for app-store reviewers (no SMS is sent to this number). */
  REVIEW_PHONE: e.REVIEW_PHONE?.replace(/\D/g, '').slice(-10) || undefined,
  REVIEW_OTP: e.REVIEW_OTP?.trim() || undefined,
};

const SMS_PROVIDERS = ['log', 'webhook', 'twilio', 'msg91'];
if (!SMS_PROVIDERS.includes(env.SMS_PROVIDER)) {
  throw new Error(`SMS_PROVIDER must be one of ${SMS_PROVIDERS.join(', ')} (got "${env.SMS_PROVIDER}").`);
}
if (env.SMS_PROVIDER === 'webhook' && !env.SMS_WEBHOOK_URL) throw new Error('SMS_PROVIDER=webhook needs SMS_WEBHOOK_URL.');
if (env.SMS_PROVIDER === 'twilio' && (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !(env.TWILIO_FROM || env.TWILIO_MESSAGING_SERVICE_SID))) {
  throw new Error('SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID).');
}
if (env.SMS_PROVIDER === 'msg91' && (!env.MSG91_AUTH_KEY || !env.MSG91_TEMPLATE_ID)) throw new Error('SMS_PROVIDER=msg91 needs MSG91_AUTH_KEY and MSG91_TEMPLATE_ID.');
if ((env.REVIEW_PHONE || env.REVIEW_OTP) && !(env.REVIEW_PHONE && /^[6-9]\d{9}$/.test(env.REVIEW_PHONE) && env.REVIEW_OTP && /^\d{6}$/.test(env.REVIEW_OTP))) {
  throw new Error('REVIEW_PHONE must be a 10-digit mobile number and REVIEW_OTP exactly 6 digits (set both or neither).');
}

if (isProd) {
  if (env.JWT_SECRET === DEFAULT_SECRET || env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be set to a random value of at least 32 characters in production.');
  }
  if (env.CORS_ORIGIN === '*') {
    throw new Error('CORS_ORIGIN must list the real web origin(s) in production.');
  }
}

export type Env = typeof env;
