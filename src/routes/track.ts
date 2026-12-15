/** Public customer tracking link (the page a customer opens from SMS). No login – the token is the key. */
import { Router } from 'express';
import { z } from 'zod';
import { BRAND } from '../config/catalog.js';
import { db } from '../db/index.js';
import { parse } from '../lib/http.js';
import { etaMinutes, haversineKm } from '../lib/geo.js';
import { loadJob } from '../services/jobBus.js';
import { cancelJob, decideQuote, jobIdByToken, payOnline, rateByCustomer } from '../services/jobs.js';
import { getPosition } from '../services/presence.js';

export const trackRouter = Router();

async function view(jobId: string) {
  const job = (await loadJob(jobId, 'public')) as Record<string, any>;
  const row = await db.one(`SELECT partner_id, status, lat, lng FROM jobs WHERE id = $1`, [jobId]);
  let live: Record<string, unknown> | null = null;
  if (row?.partner_id && ['assigned', 'en_route', 'arrived'].includes(row.status)) {
    const p = getPosition(row.partner_id) ?? (await db.one(`SELECT last_lat AS lat, last_lng AS lng FROM partners WHERE id = $1`, [row.partner_id]));
    if (p?.lat != null) {
      const km = haversineKm(p, row as { lat: number; lng: number });
      live = { lat: p.lat, lng: p.lng, distanceKm: Math.round(km * 100) / 100, etaMin: row.status === 'arrived' ? 0 : etaMinutes(km) };
    }
  }
  const track = await db.query(`SELECT lat, lng FROM job_tracks WHERE job_id = $1 ORDER BY id DESC LIMIT 120`, [jobId]);
  return { job, live, track: track.reverse(), support: { phone: BRAND.supportPhone, brand: BRAND.name } };
}

trackRouter.get('/:token', async (req, res) => {
  res.json(await view(await jobIdByToken(req.params.token)));
});

trackRouter.post('/:token/quote', async (req, res) => {
  const { decision } = parse(z.object({ decision: z.enum(['approve', 'reject']) }), req.body);
  const jobId = await jobIdByToken(req.params.token);
  await decideQuote(jobId, decision, 'customer');
  res.json(await view(jobId));
});

trackRouter.post('/:token/pay', async (req, res) => {
  const jobId = await jobIdByToken(req.params.token);
  await payOnline(jobId);
  res.json(await view(jobId));
});

trackRouter.post('/:token/rate', async (req, res) => {
  const body = parse(
    z.object({
      rating: z.number().int().min(1).max(5),
      feedback: z.string().trim().max(500).optional(),
      tip: z.number().int().min(0).max(1000).optional(),
    }),
    req.body,
  );
  const jobId = await jobIdByToken(req.params.token);
  await rateByCustomer(jobId, body);
  res.json(await view(jobId));
});

trackRouter.post('/:token/cancel', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(160).default('Changed my mind') }), req.body ?? {});
  const jobId = await jobIdByToken(req.params.token);
  await cancelJob(jobId, 'customer', reason);
  res.json(await view(jobId));
});
