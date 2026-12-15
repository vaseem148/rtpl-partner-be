import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { forbidden, unauthorized } from './http.js';
import { addDays, sha256, uid, urlToken } from './util.js';

export type Role = 'partner' | 'admin';

export interface AuthUser {
  id: string;
  role: Role;
  name: string;
  phone: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const secret = new TextEncoder().encode(env.JWT_SECRET);
const ISSUER = 'fixgo-partner-api';

export async function signAccessToken(user: AuthUser): Promise<string> {
  return new SignJWT({ role: user.role, name: user.name, phone: user.phone })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${env.ACCESS_TOKEN_TTL_MIN}m`)
    .sign(secret);
}

export async function verifyAccessToken(token: string): Promise<AuthUser> {
  const { payload } = await jwtVerify(token, secret, { issuer: ISSUER });
  if (!payload.sub) throw new Error('missing subject');
  return {
    id: payload.sub,
    role: payload.role as Role,
    name: String(payload.name ?? ''),
    phone: String(payload.phone ?? ''),
  };
}

export async function issueTokens(user: AuthUser) {
  const refreshToken = urlToken(32);
  await db.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)`,
    [uid(), user.id, sha256(refreshToken), addDays(new Date(), env.REFRESH_TOKEN_DAYS).toISOString()],
  );
  const accessToken = await signAccessToken(user);
  return { accessToken, refreshToken, expiresInSec: env.ACCESS_TOKEN_TTL_MIN * 60 };
}

/** Rotate a refresh token: the old one is revoked and a fresh pair is issued. */
export async function rotateRefreshToken(refreshToken: string) {
  const row = await db.one<{ id: string; user_id: string; expires_at: Date; revoked_at: Date | null }>(
    `SELECT id, user_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1`,
    [sha256(refreshToken)],
  );
  if (!row || row.revoked_at || new Date(row.expires_at) < new Date()) throw unauthorized('Session expired');
  await db.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1`, [row.id]);
  const user = await db.one<AuthUser>(`SELECT id, role, name, phone FROM users WHERE id = $1`, [row.user_id]);
  if (!user) throw unauthorized('Account not found');
  return { user, tokens: await issueTokens(user) };
}

export async function revokeRefreshToken(refreshToken: string) {
  await db.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [
    sha256(refreshToken),
  ]);
}

/** Express middleware: require a valid bearer token (optionally restricted to roles). */
export function requireAuth(...roles: Role[]) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return next(unauthorized('Missing access token'));
    try {
      req.user = await verifyAccessToken(token);
    } catch {
      return next(unauthorized('Access token expired'));
    }
    if (roles.length && !roles.includes(req.user.role)) return next(forbidden());
    next();
  };
}

export function currentUser(req: Request): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
