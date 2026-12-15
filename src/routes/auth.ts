import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { currentUser, issueTokens, requireAuth, revokeRefreshToken, rotateRefreshToken, type AuthUser } from '../lib/auth.js';
import { HttpError, parse, unauthorized } from '../lib/http.js';
import { log } from '../lib/logger.js';
import { sendOtpSms } from '../lib/sms.js';
import { addMinutes, numericCode, sha256 } from '../lib/util.js';
import { getPartner } from '../services/partners.js';

export const authRouter = Router();

const phoneSchema = z
  .string()
  .transform((v) => v.replace(/\D/g, '').slice(-10))
  .refine((v) => /^[6-9]\d{9}$/.test(v), 'Enter a valid 10-digit mobile number');

const otpLimiter = rateLimit({
  windowMs: 60_000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => env.isTest,
  message: { error: { code: 'rate_limited', message: 'Too many OTP requests, try again in a minute' } },
});

authRouter.post('/otp/request', otpLimiter, async (req, res) => {
  const { phone } = parse(z.object({ phone: phoneSchema }), req.body);
  const user = await db.one(`SELECT id FROM users WHERE phone = $1`, [phone]);
  if (!user) throw new HttpError(404, 'not_registered', 'This number is not registered as a FixGo partner yet');
  // App-store reviewers sign in with one fixed number + code; no SMS is sent to it.
  const isReview = !!env.REVIEW_PHONE && phone === env.REVIEW_PHONE;
  const code = isReview ? env.REVIEW_OTP! : env.DEV_HINTS ? '123456' : numericCode(6);
  await db.query(
    `INSERT INTO otp_codes (phone, code_hash, expires_at, attempts) VALUES ($1, $2, $3, 0)
     ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0`,
    [phone, sha256(`${phone}:${code}`), addMinutes(new Date(), 5).toISOString()],
  );
  if (!isReview) {
    try {
      await sendOtpSms({ phone, code, text: `${code} is your FixGo Partner login code. Valid for 5 minutes. Do not share it with anyone.` });
    } catch (err) {
      log.error(`OTP SMS to ${phone.slice(0, 2)}••••••${phone.slice(-2)} failed`, err);
      await db.query(`DELETE FROM otp_codes WHERE phone = $1`, [phone]);
      throw new HttpError(502, 'sms_failed', 'We could not send the code right now. Please try again in a minute.');
    }
  }
  res.json({ sent: true, phone, expiresInSec: 300, ...(env.DEV_HINTS ? { devCode: code } : {}) });
});

authRouter.post('/otp/verify', otpLimiter, async (req, res) => {
  const { phone, code } = parse(z.object({ phone: phoneSchema, code: z.string().trim().regex(/^\d{4,6}$/, 'Enter the 6-digit code') }), req.body);
  const otp = await db.one(`SELECT * FROM otp_codes WHERE phone = $1`, [phone]);
  if (!otp || new Date(otp.expires_at) < new Date()) throw unauthorized('Code expired, request a new one');
  if (otp.attempts >= 5) throw new HttpError(429, 'too_many_attempts', 'Too many wrong attempts, request a new code');
  if (otp.code_hash !== sha256(`${phone}:${code}`)) {
    await db.query(`UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1`, [phone]);
    throw new HttpError(401, 'wrong_code', 'Incorrect code');
  }
  await db.query(`DELETE FROM otp_codes WHERE phone = $1`, [phone]);
  const user = (await db.one<AuthUser>(`SELECT id, role, name, phone FROM users WHERE phone = $1`, [phone]))!;
  const tokens = await issueTokens(user);
  res.json({ ...tokens, user, partner: user.role === 'partner' ? await getPartner(user.id) : null });
});

authRouter.post('/refresh', async (req, res) => {
  const { refreshToken } = parse(z.object({ refreshToken: z.string().min(10) }), req.body);
  const { user, tokens } = await rotateRefreshToken(refreshToken);
  res.json({ ...tokens, user });
});

authRouter.post('/logout', async (req, res) => {
  const body = z.object({ refreshToken: z.string().optional() }).safeParse(req.body);
  if (body.success && body.data.refreshToken) await revokeRefreshToken(body.data.refreshToken);
  res.json({ ok: true });
});

authRouter.get('/me', requireAuth(), async (req, res) => {
  // Read the account back so a token for a removed account (or a reset database) signs the client out.
  const user = await db.one<AuthUser>(`SELECT id, role, name, phone FROM users WHERE id = $1`, [currentUser(req).id]);
  if (!user) throw unauthorized('Account not found. Please sign in again.');
  res.json({ user, partner: user.role === 'partner' ? await getPartner(user.id) : null });
});
