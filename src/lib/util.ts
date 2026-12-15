import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';

export const uid = (): string => randomUUID();
export const urlToken = (bytes = 18): string => randomBytes(bytes).toString('base64url');
export const numericCode = (digits = 4): string => String(randomInt(0, 10 ** digits)).padStart(digits, '0');
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export const rand = (min: number, max: number): number => min + Math.random() * (max - min);
export const randInt = (min: number, max: number): number => Math.floor(rand(min, max + 1));
export const chance = (p: number): boolean => Math.random() < p;
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
export const round1 = (v: number): number => Math.round(v * 10) / 10;
export const round2 = (v: number): number => Math.round(v * 100) / 100;

export function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

export function weightedPick<T>(items: readonly T[], weight: (t: T) => number): T {
  const total = items.reduce((s, t) => s + Math.max(0, weight(t)), 0);
  let r = Math.random() * total;
  for (const t of items) {
    r -= Math.max(0, weight(t));
    if (r <= 0) return t;
  }
  return items[items.length - 1];
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── India Standard Time helpers (UTC+05:30, no DST) ─────────────────────────────
const IST_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight IST of the day containing `d`, as a UTC instant. */
export function istDayStart(d: Date = new Date()): Date {
  const shifted = new Date(d.getTime() + IST_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - IST_MS);
}

/** Monday 00:00 IST of the week containing `d`. */
export function istWeekStart(d: Date = new Date()): Date {
  const start = istDayStart(d);
  const weekday = new Date(start.getTime() + IST_MS).getUTCDay(); // 0 = Sunday
  const back = (weekday + 6) % 7;
  return new Date(start.getTime() - back * DAY_MS);
}

export function istMonthStart(d: Date = new Date()): Date {
  const shifted = new Date(d.getTime() + IST_MS);
  shifted.setUTCDate(1);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - IST_MS);
}

/** YYYY-MM-DD in IST. */
export function istDayKey(d: Date = new Date()): string {
  return new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
}

export function istHour(d: Date = new Date()): number {
  return new Date(d.getTime() + IST_MS).getUTCHours();
}

/** Build a UTC instant from an IST calendar day + hour. */
export function istAt(dayStart: Date, hour: number, minute = 0): Date {
  return new Date(dayStart.getTime() + hour * 3600_000 + minute * 60_000);
}

export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * DAY_MS);
export const addMinutes = (d: Date, n: number): Date => new Date(d.getTime() + n * 60_000);
export const addSeconds = (d: Date, n: number): Date => new Date(d.getTime() + n * 1000);

export function maskPhone(phone: string): string {
  if (phone.length < 6) return phone;
  return `${phone.slice(0, 2)}••••••${phone.slice(-2)}`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}

export function firstName(name: string): string {
  return name.split(/\s+/)[0] ?? name;
}

export const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : d instanceof Date ? d.toISOString() : new Date(d).toISOString();
