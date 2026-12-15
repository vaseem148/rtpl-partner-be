/**
 * Pricing engine: dynamic surge per zone, customer charges and technician earnings.
 */
import { PRICING, SERVICE_MAP, TIER_MAP, ZONES } from '../config/catalog.js';
import { clamp, round1 } from '../lib/util.js';
import type { EarningBreakdown } from '../types.js';

export interface ZoneSurge {
  zone: string;
  name: string;
  lat: number;
  lng: number;
  surge: number;
  openJobs: number;
  onlinePartners: number;
  demand: 'low' | 'medium' | 'high' | 'very_high';
}

let snapshot = new Map<string, ZoneSurge>(
  ZONES.map((z) => [z.key, { zone: z.key, name: z.name, lat: z.lat, lng: z.lng, surge: 1, openJobs: 0, onlinePartners: 0, demand: 'low' }]),
);

export function isPeakHour(hour: number): boolean {
  return PRICING.peakHours.some(([a, b]) => hour >= a && hour < b);
}

/** Surge grows with the open-jobs : free-technicians ratio, plus a small peak-hour bump. */
export function computeSurge(openJobs: number, onlinePartners: number, hourIst: number): number {
  let s = 1;
  const ratio = (openJobs + 0.5) / (onlinePartners + 1);
  if (ratio > 0.8) s += Math.min(0.6, (ratio - 0.8) * 0.35);
  if (isPeakHour(hourIst)) s += 0.1;
  return round1(clamp(s, 1, 1.8));
}

export function demandLevel(surge: number, openJobs: number): ZoneSurge['demand'] {
  if (surge >= 1.5 || openJobs >= 4) return 'very_high';
  if (surge >= 1.25 || openJobs >= 2) return 'high';
  if (surge > 1 || openJobs >= 1) return 'medium';
  return 'low';
}

export function setSurgeSnapshot(next: ZoneSurge[]) {
  snapshot = new Map(next.map((z) => [z.zone, z]));
}

export function getSurge(zone: string | null | undefined): number {
  return zone ? (snapshot.get(zone)?.surge ?? 1) : 1;
}

export function surgeSnapshot(): ZoneSurge[] {
  return [...snapshot.values()];
}

export function expressFee(priority: string): number {
  return priority === 'express' ? PRICING.expressCustomerFee : 0;
}

export function customerLabour(serviceKey: string, surge: number): number {
  const svc = SERVICE_MAP.get(serviceKey);
  return Math.round((svc?.labour ?? 299) * surge);
}

export function visitFee(surge: number): number {
  return Math.round(PRICING.visitFee * surge);
}

export function partnerEarning(input: {
  labour: number;
  partsTotal: number;
  tripKm: number;
  tier: string;
  priority: string;
}): EarningBreakdown {
  const tier = TIER_MAP.get(input.tier as 'bronze') ?? TIER_MAP.get('bronze')!;
  const labourShare = Math.round(input.labour * tier.commission);
  const partsCommission = Math.round(input.partsTotal * PRICING.partsCommission);
  const distancePay = Math.round(Math.max(0, input.tripKm - PRICING.distanceFreeKm) * PRICING.distanceRatePerKm);
  const expressBonus = input.priority === 'express' ? PRICING.expressPartnerBonus : 0;
  return {
    labourShare,
    partsCommission,
    distancePay,
    expressBonus,
    total: labourShare + partsCommission + distancePay + expressBonus,
  };
}
