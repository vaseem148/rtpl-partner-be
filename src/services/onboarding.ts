/**
 * Real-world onboarding: ops adds technicians (they then sign in with their mobile
 * number), and a production database starts with a single ops admin instead of demo data.
 */
import { SKILLS, ZONE_MAP } from '../config/catalog.js';
import { withTx, type Database } from '../db/index.js';
import { conflict, unprocessable } from '../lib/http.js';
import { log } from '../lib/logger.js';
import { uid } from '../lib/util.js';
import { opsFeed } from '../realtime/io.js';
import { notify } from './notifications.js';
import { getPartner } from './partners.js';

export const DEFAULT_PARTNER_SETTINGS = {
  sound: true,
  vibration: true,
  navigationApp: 'google',
  language: 'en',
  shareLiveLocation: true,
  promoNotifications: false,
  privacyMode: false,
  autoNavigate: true,
  darkMode: true,
};

export interface NewPartnerInput {
  name: string;
  phone: string;
  email?: string | null;
  homeZone: string;
  skills: string[];
  brands: string[];
  languages: string[];
  vehicleType: 'bike' | 'scooter' | 'car' | 'public';
  vehicleNumber?: string | null;
  cashLimit?: number;
}

export async function createPartner(input: NewPartnerInput) {
  const zone = ZONE_MAP.get(input.homeZone);
  if (!zone) throw unprocessable('Pick a home area from the list', 'invalid_zone');
  const known = new Set(SKILLS.map((s) => s.key as string));
  const skills = [...new Set(['diagnostics', ...input.skills])].filter((s) => known.has(s));

  const id = await withTx(async (q) => {
    const taken = await q.one(`SELECT role FROM users WHERE phone = $1`, [input.phone]);
    if (taken) throw conflict('This mobile number is already registered', 'phone_taken');
    const next = await q.one<{ n: number }>(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int), 1000) + 1 AS n FROM partners`,
    );
    const partnerId = uid();
    await q.query(`INSERT INTO users (id, role, phone, name, email) VALUES ($1, 'partner', $2, $3, $4)`, [partnerId, input.phone, input.name, input.email ?? null]);
    await q.query(
      `INSERT INTO partners (id, code, home_zone, vehicle_type, vehicle_number, skills, brands, languages, kyc_status, tier, rating_avg, rating_count,
                             last_lat, last_lng, settings, cash_limit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', 'bronze', 5, 0, $9, $10, $11, $12)`,
      [
        partnerId,
        `FGP-${next?.n ?? 1001}`,
        zone.key,
        input.vehicleType,
        input.vehicleNumber || null,
        skills,
        input.brands,
        input.languages.length ? input.languages : ['Tamil', 'English'],
        zone.lat,
        zone.lng,
        DEFAULT_PARTNER_SETTINGS,
        input.cashLimit ?? 5000,
      ],
    );
    // The KYC checklist ops verifies before the technician can go online.
    const docs = [
      ['aadhaar', 'Aadhaar card'],
      ['pan', 'PAN card'],
      ['license', 'Driving licence'],
      ['bank', 'Bank account proof'],
    ];
    for (const [type, label] of docs) {
      await q.query(`INSERT INTO partner_documents (id, partner_id, type, label, number_masked, status) VALUES ($1, $2, $3, $4, NULL, 'pending')`, [
        uid(),
        partnerId,
        type,
        label,
      ]);
    }
    await notify(q, partnerId, {
      type: 'system',
      title: 'Welcome to FixGo Partner',
      body: 'Your account is ready. Our team will verify your documents before your first job.',
    });
    return partnerId;
  });

  opsFeed('partner', 'info', `New technician added: ${input.name} (${zone.name})`);
  return getPartner(id);
}

/** Production start: no demo city, just the first ops admin (ADMIN_PHONE) so someone can sign in. */
export async function ensureFirstAdmin(database: Database, phone: string | undefined, name: string) {
  const existing = await database.one<{ n: number }>(`SELECT count(*)::int AS n FROM users WHERE role = 'admin'`);
  if ((existing?.n ?? 0) > 0) return false;
  if (!phone) {
    log.warn('No ops admin exists yet. Set ADMIN_PHONE (10-digit mobile) and restart to create the first one.');
    return false;
  }
  const taken = await database.one(`SELECT id FROM users WHERE phone = $1`, [phone]);
  if (taken) {
    await database.query(`UPDATE users SET role = 'admin' WHERE phone = $1`, [phone]);
  } else {
    await database.query(`INSERT INTO users (id, role, phone, name) VALUES ($1, 'admin', $2, $3)`, [uid(), phone, name]);
  }
  log.ok(`Ops admin created for ${phone.slice(0, 2)}••••••${phone.slice(-2)}. Sign in on the web console with this number.`);
  return true;
}

