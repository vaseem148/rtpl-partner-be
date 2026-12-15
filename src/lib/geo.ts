import { PRICING, ZONES, type ZoneDef } from '../config/catalog.js';

export interface LatLng {
  lat: number;
  lng: number;
}

const R_KM = 6371;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: LatLng, b: LatLng): number {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x =
    Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) -
    Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Move from `from` towards `to` by at most `meters`. */
export function moveToward(from: LatLng, to: LatLng, meters: number): LatLng {
  const distM = haversineKm(from, to) * 1000;
  if (distM <= meters || distM === 0) return { ...to };
  const f = meters / distM;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

/** Destination point given a start, bearing (deg) and distance (m). */
export function offsetPoint(from: LatLng, bearing: number, meters: number): LatLng {
  const d = meters / 1000 / R_KM;
  const br = toRad(bearing);
  const lat1 = toRad(from.lat);
  const lng1 = toRad(from.lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(br));
  const lng2 = lng1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: toDeg(lat2), lng: toDeg(lng2) };
}

export function randomPointNear(center: LatLng, minKm: number, maxKm: number): LatLng {
  const dist = (minKm + Math.random() * (maxKm - minKm)) * 1000;
  return offsetPoint(center, Math.random() * 360, dist);
}

/** Road-adjusted ETA in minutes for a two-wheeler in city traffic. */
export function etaMinutes(km: number): number {
  return Math.max(2, Math.round(((km * PRICING.roadFactor) / PRICING.avgSpeedKmph) * 60));
}

export function nearestZone(p: LatLng, maxKm = 9): { zone: ZoneDef; km: number } | null {
  let best: { zone: ZoneDef; km: number } | null = null;
  for (const zone of ZONES) {
    const km = haversineKm(p, zone);
    if (!best || km < best.km) best = { zone, km };
  }
  return best && best.km <= maxKm ? best : null;
}
