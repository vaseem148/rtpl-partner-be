/**
 * Job lifecycle (state machine):
 *
 *   scheduled ─▶ searching ─▶ assigned ─▶ en_route ─▶ arrived ─▶ diagnosing
 *                   │  ▲          │           │          │          │  ▲
 *                   ▼  └──── partner cancels ─┴──────────┘          ▼  │ quote rejected
 *               unassigned                                  awaiting_approval
 *                                                                   │ approved
 *                                         payment_pending ◀── repairing
 *                                                │ (end OTP verified before this)
 *                                            completed
 *   Any open state can move to "cancelled" (customer / ops).
 */
import { PART_MAP, PRICING, SERVICE_MAP, type ServiceDef } from '../config/catalog.js';
import { db, withTx, type Queryable, type Row } from '../db/index.js';
import { haversineKm, nearestZone } from '../lib/geo.js';
import { badRequest, conflict, notFound, unprocessable } from '../lib/http.js';
import { firstName, numericCode, uid, urlToken } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { ACTIVE_STATUSES, STATUS_LABEL, type JobStatus, type PaymentMethod, type Quote } from '../types.js';
import { closePendingOffers, dispatchJob } from './dispatch.js';
import { JOB_SELECT, toJob, zoneName } from './dto.js';
import { addEvent, broadcastJob, loadJob } from './jobBus.js';
import { evaluateIncentives, recomputeTier } from './incentives.js';
import { consumeParts, kitQty } from './inventory.js';
import { notify } from './notifications.js';
import { getActiveJob, getPosition, setActiveJob } from './presence.js';
import { customerLabour, expressFee, getSurge, partnerEarning, visitFee } from './pricing.js';
import { activeSlotBonus } from './slots.js';
import { addTxn, walletSummary } from './wallet.js';

// ─────────────────────────────────────────────────────────────────────────────
// Creation
// ─────────────────────────────────────────────────────────────────────────────
export interface CreateJobInput {
  customer: { name: string; phone: string; email?: string | null };
  serviceKey: string;
  deviceBrand: string;
  deviceModel?: string | null;
  issue?: string | null;
  address: string;
  lat: number;
  lng: number;
  priority?: 'normal' | 'express';
  paymentPref?: 'cash' | 'online';
  scheduledFor?: string | null;
}

export async function createJob(
  input: CreateJobInput,
  opts: { source: 'ops' | 'simulator' | 'partner_test' | 'app'; sim?: boolean; forcePartnerId?: string } = { source: 'ops' },
) {
  const service = SERVICE_MAP.get(input.serviceKey);
  if (!service) throw badRequest('Unknown service');
  const zone = nearestZone({ lat: input.lat, lng: input.lng })?.zone.key ?? null;
  const surge = getSurge(zone);
  const priority = input.priority ?? 'normal';
  const labour = customerLabour(service.key, surge);
  const visit = visitFee(surge);
  const scheduledFor = input.scheduledFor ? new Date(input.scheduledFor) : null;
  const status: JobStatus = scheduledFor && scheduledFor.getTime() > Date.now() + 60 * 60_000 ? 'scheduled' : 'searching';
  const startOtp = numericCode(4);
  let endOtp = numericCode(4);
  while (endOtp === startOtp) endOtp = numericCode(4);
  const id = uid();

  const job = await withTx(async (q) => {
    let customer = await q.one(`SELECT id FROM customers WHERE phone = $1`, [input.customer.phone]);
    if (!customer) {
      customer = { id: uid() };
      await q.query(`INSERT INTO customers (id, name, phone, email) VALUES ($1, $2, $3, $4)`, [
        customer.id,
        input.customer.name,
        input.customer.phone,
        input.customer.email ?? null,
      ]);
    }
    const seq = await q.one(`SELECT nextval('job_code_seq')::int AS n`);
    const code = `FG${seq!.n}`;
    await q.query(
      `INSERT INTO jobs (id, code, tracking_token, customer_id, service_key, device_brand, device_model, issue, address, zone,
                         lat, lng, priority, payment_pref, status, surge, labour_price, visit_fee, total_amount,
                         start_otp, end_otp, sim, source, scheduled_for)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
      [
        id,
        code,
        urlToken(12),
        customer.id,
        service.key,
        input.deviceBrand,
        input.deviceModel ?? null,
        input.issue ?? null,
        input.address,
        zone,
        input.lat,
        input.lng,
        priority,
        input.paymentPref ?? 'cash',
        status,
        surge,
        labour,
        visit,
        labour + expressFee(priority),
        startOtp,
        endOtp,
        !!opts.sim,
        opts.source,
        scheduledFor?.toISOString() ?? null,
      ],
    );
    await addEvent(
      q,
      id,
      'created',
      status === 'scheduled'
        ? `Booking confirmed for ${scheduledFor!.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}`
        : 'Booking confirmed, finding the nearest technician',
      'customer',
      { surge },
    );
    return { code, zone };
  });

  opsFeed(
    'job',
    priority === 'express' ? 'warning' : 'info',
    `New ${priority === 'express' ? 'EXPRESS ' : ''}booking ${job.code} · ${service.name} · ${zoneName(job.zone)}${surge > 1 ? ` · ${surge}x surge` : ''}`,
    { jobId: id },
  );
  await broadcastJob(id);
  if (status === 'searching') await dispatchJob(id, { forcePartnerId: opts.forcePartnerId });
  return id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Technician actions
// ─────────────────────────────────────────────────────────────────────────────
type Mutator = (job: Row, q: Queryable, after: (cb: () => void) => void) => Promise<void>;

async function mutate(partnerId: string, jobId: string, allowed: JobStatus[], fn: Mutator) {
  await withTx(async (q, after) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job || job.partner_id !== partnerId) throw notFound('Job not found');
    if (!allowed.includes(job.status)) {
      throw conflict(`Not allowed while the job is "${STATUS_LABEL[job.status as JobStatus]}"`, 'invalid_state');
    }
    await fn(job, q, after);
  });
  const ref = getActiveJob(partnerId);
  const fresh = await db.one(`SELECT id, code, status, lat, lng, partner_id FROM jobs WHERE id = $1`, [jobId]);
  if (fresh && fresh.partner_id === partnerId && ACTIVE_STATUSES.includes(fresh.status)) {
    setActiveJob(partnerId, { jobId, code: fresh.code, lat: fresh.lat, lng: fresh.lng, status: fresh.status });
  } else if (ref?.jobId === jobId) {
    setActiveJob(partnerId, null);
  }
  await broadcastJob(jobId);
  return loadJob(jobId, 'partner');
}

export function startTrip(partnerId: string, jobId: string) {
  return mutate(partnerId, jobId, ['assigned'], async (job, q) => {
    await q.query(`UPDATE jobs SET status = 'en_route', trip_started_at = now(), updated_at = now() WHERE id = $1`, [jobId]);
    await addEvent(q, jobId, 'trip_started', 'Technician is on the way', 'partner');
    opsFeed('job', 'info', `${job.code}: technician started the trip`, { jobId });
  });
}

export function arrive(partnerId: string, jobId: string, force = false) {
  return mutate(partnerId, jobId, ['en_route', 'assigned'], async (job, q) => {
    const pos = getPosition(partnerId);
    const km = pos ? haversineKm(pos, job as unknown as { lat: number; lng: number }) : 0;
    if (pos && km > 0.5 && !force) {
      throw unprocessable(`You seem to be ${km.toFixed(1)} km away from the customer`, 'too_far', { distanceKm: km });
    }
    const onTime = !job.promised_eta_at || new Date(job.promised_eta_at) >= new Date();
    await q.query(
      `UPDATE jobs SET status = 'arrived', arrived_at = now(), trip_started_at = COALESCE(trip_started_at, now()), updated_at = now()
        WHERE id = $1`,
      [jobId],
    );
    await addEvent(q, jobId, 'arrived', onTime ? 'Technician arrived on time' : 'Technician arrived', 'partner', {
      onTime,
      distanceKm: Math.round(km * 100) / 100,
      forced: force && km > 0.5,
    });
    opsFeed('job', onTime ? 'success' : 'warning', `${job.code}: technician arrived${onTime ? ' on time' : ' (late)'}`, { jobId });
  });
}

export function verifyStartOtp(partnerId: string, jobId: string, otp: string) {
  return mutate(partnerId, jobId, ['arrived'], async (job, q) => {
    if (otp.trim() !== job.start_otp) throw unprocessable('Incorrect OTP, ask the customer to check the tracking link', 'wrong_otp');
    await q.query(`UPDATE jobs SET status = 'diagnosing', work_started_at = now(), updated_at = now() WHERE id = $1`, [jobId]);
    await addEvent(q, jobId, 'work_started', 'OTP verified, diagnosis started', 'partner');
  });
}

export function saveDiagnosis(
  partnerId: string,
  jobId: string,
  input: { checks: Record<string, 'ok' | 'issue' | 'na'>; notes?: string; serial?: string },
) {
  return mutate(partnerId, jobId, ['diagnosing', 'awaiting_approval', 'repairing'], async (job, q) => {
    const first = !job.diagnosis;
    const diagnosis = { checks: input.checks, notes: input.notes ?? '', serial: input.serial ?? '', updatedAt: new Date().toISOString() };
    await q.query(
      `UPDATE jobs SET diagnosis = $2, device_serial = COALESCE(NULLIF($3, ''), device_serial), updated_at = now() WHERE id = $1`,
      [jobId, diagnosis, input.serial ?? ''],
    );
    const issues = Object.values(input.checks).filter((v) => v === 'issue').length;
    if (first) {
      await addEvent(q, jobId, 'diagnosis', `Diagnosis recorded: ${issues} issue${issues === 1 ? '' : 's'} found`, 'partner', { issues });
    }
  });
}

export function sendQuote(partnerId: string, jobId: string, input: { items: { sku: string; qty: number }[]; note?: string }) {
  return mutate(partnerId, jobId, ['diagnosing'], async (job, q) => {
    const kit = await kitQty(q, partnerId);
    const items = input.items.map((it) => {
      const part = PART_MAP.get(it.sku);
      if (!part) throw badRequest(`Unknown part ${it.sku}`);
      return {
        sku: part.sku,
        name: part.name,
        qty: it.qty,
        unitPrice: part.price,
        amount: part.price * it.qty,
        inKit: (kit.get(part.sku) ?? 0) >= it.qty,
      };
    });
    const partsTotal = items.reduce((s, i) => s + i.amount, 0);
    const prev = job.quote as Quote | null;
    const quote: Quote = {
      version: (prev?.version ?? 0) + 1,
      items,
      labour: job.labour_price,
      partsTotal,
      total: job.labour_price + partsTotal + expressFee(job.priority),
      note: input.note,
      status: 'pending',
      sentAt: new Date().toISOString(),
    };
    await q.query(
      `UPDATE jobs SET status = 'awaiting_approval', quote = $2, parts_total = $3, total_amount = $4, quote_sent_at = now(), updated_at = now()
        WHERE id = $1`,
      [jobId, quote, partsTotal, quote.total],
    );
    await addEvent(
      q,
      jobId,
      'quote_sent',
      `Quote v${quote.version} sent: ₹${quote.total.toLocaleString('en-IN')} (parts ₹${partsTotal.toLocaleString('en-IN')} + labour ₹${job.labour_price})`,
      'partner',
      { total: quote.total },
    );
    opsFeed('job', 'info', `${job.code}: quote ₹${quote.total} awaiting customer approval`, { jobId });
  });
}

/** Customer (tracking page), simulated customer, or technician on-site with the customer's OTP as consent. */
export async function decideQuote(
  jobId: string,
  decision: 'approve' | 'reject',
  by: 'customer' | 'partner_onsite' | 'simulated_customer',
  check?: { partnerId?: string; otp?: string },
) {
  await withTx(async (q) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job) throw notFound('Job not found');
    if (job.status !== 'awaiting_approval') throw conflict('There is no quote waiting for approval', 'invalid_state');
    if (by === 'partner_onsite') {
      if (job.partner_id !== check?.partnerId) throw notFound('Job not found');
      if ((check?.otp ?? '').trim() !== job.start_otp) throw unprocessable('Incorrect customer OTP', 'wrong_otp');
    }
    const quote = { ...(job.quote as Quote), status: decision === 'approve' ? 'approved' : 'rejected', decidedAt: new Date().toISOString(), decidedBy: by };
    if (decision === 'approve') {
      await q.query(
        `UPDATE jobs SET status = 'repairing', quote = $2, quote_decided_at = now(), updated_at = now() WHERE id = $1`,
        [jobId, quote],
      );
      await addEvent(q, jobId, 'quote_approved', `Quote approved (₹${quote.total.toLocaleString('en-IN')}), repair started`, by === 'partner_onsite' ? 'partner' : 'customer');
    } else {
      const total = job.visit_fee + expressFee(job.priority);
      await q.query(
        `UPDATE jobs SET status = 'diagnosing', quote = $2, quote_decided_at = now(), parts_total = 0, total_amount = $3, updated_at = now()
          WHERE id = $1`,
        [jobId, quote, total],
      );
      await addEvent(q, jobId, 'quote_rejected', `Quote declined, visit charge ₹${total} applies`, 'customer');
    }
    if (job.partner_id) {
      await notify(q, job.partner_id, {
        type: 'job',
        title: decision === 'approve' ? `✅ Quote approved · ${job.code}` : `Quote declined · ${job.code}`,
        body: decision === 'approve' ? 'Go ahead with the repair.' : 'Collect the visit charge and close the job, or revise the quote.',
        data: { jobId },
      });
    }
    opsFeed('job', decision === 'approve' ? 'success' : 'warning', `${job.code}: quote ${decision === 'approve' ? 'approved' : 'declined'} by ${by.replace('_', ' ')}`, { jobId });
  });
  const fresh = await db.one(`SELECT partner_id, code, status, lat, lng FROM jobs WHERE id = $1`, [jobId]);
  if (fresh?.partner_id) setActiveJob(fresh.partner_id, { jobId, code: fresh.code, lat: fresh.lat, lng: fresh.lng, status: fresh.status });
  await broadcastJob(jobId);
}

export function finishJob(partnerId: string, jobId: string, otp: string) {
  return mutate(partnerId, jobId, ['repairing', 'diagnosing'], async (job, q) => {
    const quote = job.quote as Quote | null;
    if (job.status === 'diagnosing' && quote && quote.status !== 'rejected') {
      throw conflict('Send a quote or wait for the customer decision first', 'invalid_state');
    }
    if (otp.trim() !== job.end_otp) throw unprocessable('Incorrect completion OTP', 'wrong_otp');

    let total = job.total_amount as number;
    let note = '';
    if (job.status === 'repairing' && quote) {
      total = quote.total;
      await consumeParts(q, partnerId, jobId, quote.items.map((i) => ({ sku: i.sku, qty: i.qty })));
      note = `Repair completed · amount due ₹${total.toLocaleString('en-IN')}`;
    } else if (quote?.status === 'rejected') {
      total = job.visit_fee + expressFee(job.priority);
      note = `Visit completed · visit charge ₹${total}`;
    } else {
      total = job.labour_price + expressFee(job.priority);
      note = `Service completed · amount due ₹${total.toLocaleString('en-IN')}`;
    }
    await q.query(
      `UPDATE jobs SET status = 'payment_pending', finished_at = now(), total_amount = $2, updated_at = now() WHERE id = $1`,
      [jobId, total],
    );
    await addEvent(q, jobId, 'finished', `${note}, OTP verified`, 'partner', { total });
  });
}

/** Shared completion: ledger, incentives, slot bonus, tier, notifications. */
async function completeJobTx(q: Queryable, job: Row, method: PaymentMethod, actor: 'partner' | 'customer') {
  const partnerId = job.partner_id as string;
  const partner = await q.one(`SELECT tier FROM partners WHERE id = $1`, [partnerId]);
  const quote = job.quote as Quote | null;
  const visitOnly = quote?.status === 'rejected';
  const breakdown = partnerEarning({
    labour: visitOnly ? job.visit_fee : job.labour_price,
    partsTotal: visitOnly ? 0 : job.parts_total,
    tripKm: job.trip_km ?? 0,
    tier: partner?.tier ?? 'bronze',
    priority: job.priority,
  });
  await q.query(
    `UPDATE jobs SET status = 'completed', payment_method = $2, payment_status = 'paid', completed_at = now(),
                     partner_earning = $3, earning_breakdown = $4, updated_at = now()
      WHERE id = $1`,
    [job.id, method, breakdown.total, breakdown],
  );
  const service = SERVICE_MAP.get(job.service_key) as ServiceDef | undefined;
  await addTxn(q, partnerId, 'job_earning', breakdown.total, { jobId: job.id, note: `${job.code} · ${service?.name ?? job.service_key}` });
  if (method === 'cash') {
    await addTxn(q, partnerId, 'cash_collected', -job.total_amount, { jobId: job.id, note: `Cash collected · ${job.code}` });
  }
  const slotBonus = await activeSlotBonus(q, partnerId);
  if (slotBonus > 0) await addTxn(q, partnerId, 'incentive', slotBonus, { jobId: job.id, note: 'Shift slot bonus' });

  await q.query(
    `UPDATE partners SET jobs_completed = jobs_completed + 1,
            duty = CASE WHEN duty = 'busy' THEN 'online' ELSE duty END,
            idle_since = now()
      WHERE id = $1`,
    [partnerId],
  );
  const methodLabel = method === 'cash' ? 'cash' : method === 'upi' ? 'UPI' : 'online payment';
  await addEvent(q, job.id, 'completed', `Payment received via ${methodLabel} (₹${job.total_amount.toLocaleString('en-IN')}), job completed 🎉`, actor);
  await notify(q, partnerId, {
    type: 'earning',
    title: `+₹${breakdown.total} earned · ${job.code}`,
    body: `${service?.name ?? 'Job'} completed${slotBonus ? ` (+₹${slotBonus} slot bonus)` : ''}. ${method === 'cash' ? `Cash in hand +₹${job.total_amount}.` : 'Paid online.'}`,
    data: { jobId: job.id },
  });
  const awards = await evaluateIncentives(q, partnerId);
  await recomputeTier(q, partnerId);
  return { breakdown, awards, slotBonus };
}

export async function collectPayment(partnerId: string, jobId: string, method: PaymentMethod) {
  let summary: { breakdown: { total: number }; awards: unknown[] } | null = null;
  let code = '';
  let total = 0;
  await withTx(async (q) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job || job.partner_id !== partnerId) throw notFound('Job not found');
    if (job.status !== 'payment_pending') throw conflict('This job is not waiting for payment', 'invalid_state');
    code = job.code;
    total = job.total_amount;
    summary = await completeJobTx(q, job, method, 'partner');
  });
  await afterCompletion(partnerId, jobId, code, total, method);
  return { job: await loadJob(jobId, 'partner'), summary };
}

async function afterCompletion(partnerId: string, jobId: string, code: string, total: number, method: PaymentMethod) {
  setActiveJob(partnerId, null);
  opsFeed('payment', 'success', `${code} completed · ₹${total.toLocaleString('en-IN')} via ${method}`, { jobId, partnerId });
  emit(rooms.ops, 'ops:partner:duty', { id: partnerId, duty: 'online' });
  emit(rooms.partner(partnerId), 'wallet:updated', await walletSummary(db, partnerId));
  emit(rooms.partner(partnerId), 'duty:changed', { duty: 'online' });
  await broadcastJob(jobId);
}

export async function rateCustomer(partnerId: string, jobId: string, rating: number) {
  const row = await db.one(
    `UPDATE jobs SET partner_rating = $3, updated_at = now() WHERE id = $1 AND partner_id = $2 AND status = 'completed' RETURNING id`,
    [jobId, partnerId, rating],
  );
  if (!row) throw notFound('Completed job not found');
  return loadJob(jobId, 'partner');
}

export async function addPhoto(partnerId: string, jobId: string, url: string, tag: string) {
  return mutate(partnerId, jobId, ACTIVE_STATUSES, async (_job, q) => {
    const photo = { url, tag, at: new Date().toISOString() };
    await q.query(`UPDATE jobs SET photos = photos || $2::jsonb, updated_at = now() WHERE id = $1`, [jobId, JSON.stringify([photo])]);
  });
}

export async function cancelByPartner(partnerId: string, jobId: string, reason: string) {
  let code = '';
  await withTx(async (q) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job || job.partner_id !== partnerId) throw notFound('Job not found');
    if (!['assigned', 'en_route', 'arrived'].includes(job.status)) {
      throw conflict('Jobs can only be released before work starts. Contact support.', 'invalid_state');
    }
    code = job.code;
    const lateCancel = job.accepted_at && Date.now() - new Date(job.accepted_at).getTime() > PRICING.partnerCancelGraceSec * 1000;
    if (lateCancel) {
      await addTxn(q, partnerId, 'penalty', -PRICING.partnerCancelPenalty, { jobId, note: `Late cancellation · ${job.code}` });
    }
    await q.query(
      `UPDATE job_offers SET status = 'cancelled' WHERE job_id = $1 AND partner_id = $2 AND status = 'accepted'`,
      [jobId, partnerId],
    );
    await q.query(
      `UPDATE jobs SET status = 'searching', partner_id = NULL, accepted_at = NULL, trip_started_at = NULL, arrived_at = NULL,
                       promised_eta_at = NULL, trip_km = NULL, partner_earning = 0, last_dispatch_at = NULL, updated_at = now()
        WHERE id = $1`,
      [jobId],
    );
    await q.query(`UPDATE partners SET duty = 'online', idle_since = now() WHERE id = $1 AND duty = 'busy'`, [partnerId]);
    await addEvent(q, jobId, 'partner_cancelled', `Technician had to cancel (${reason}), finding another technician`, 'partner', {
      reason,
      penalty: lateCancel ? PRICING.partnerCancelPenalty : 0,
    });
  });
  setActiveJob(partnerId, null);
  opsFeed('alert', 'warning', `${code}: technician cancelled (${reason}), re-dispatching`, { jobId, partnerId });
  emit(rooms.ops, 'ops:partner:duty', { id: partnerId, duty: 'online' });
  await broadcastJob(jobId, [partnerId]);
  void dispatchJob(jobId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Customer (public tracking page) actions
// ─────────────────────────────────────────────────────────────────────────────
export async function jobIdByToken(token: string) {
  const row = await db.one(`SELECT id FROM jobs WHERE tracking_token = $1`, [token]);
  if (!row) throw notFound('Tracking link is invalid or expired');
  return row.id as string;
}

export async function payOnline(jobId: string) {
  let partnerId = '';
  let code = '';
  let total = 0;
  await withTx(async (q) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job) throw notFound('Job not found');
    if (job.status !== 'payment_pending') throw conflict('Nothing to pay right now', 'invalid_state');
    partnerId = job.partner_id;
    code = job.code;
    total = job.total_amount;
    await completeJobTx(q, job, 'online', 'customer');
  });
  await afterCompletion(partnerId, jobId, code, total, 'online');
}

export async function rateByCustomer(jobId: string, input: { rating: number; feedback?: string; tip?: number }) {
  let partnerId = '';
  await withTx(async (q) => {
    const job = await q.one(`SELECT j.*, c.name AS customer_name FROM jobs j JOIN customers c ON c.id = j.customer_id WHERE j.id = $1 FOR UPDATE`, [jobId]);
    if (!job) throw notFound('Job not found');
    if (job.status !== 'completed') throw conflict('You can rate once the job is completed', 'invalid_state');
    if (job.customer_rating) throw conflict('Thanks! This job is already rated', 'already_rated');
    partnerId = job.partner_id;
    const tip = Math.max(0, Math.min(1000, Math.round(input.tip ?? 0)));
    await q.query(`UPDATE jobs SET customer_rating = $2, customer_feedback = $3, tip = $4, updated_at = now() WHERE id = $1`, [
      jobId,
      input.rating,
      input.feedback ?? null,
      tip,
    ]);
    await q.query(
      `UPDATE partners SET rating_avg = (rating_avg * rating_count + $2) / (rating_count + 1), rating_count = rating_count + 1
        WHERE id = $1`,
      [partnerId, input.rating],
    );
    if (tip > 0) await addTxn(q, partnerId, 'tip', tip, { jobId, note: `Tip from ${firstName(job.customer_name)}` });
    await addEvent(q, jobId, 'rated', `Customer rated ${input.rating}★${tip ? ` and tipped ₹${tip}` : ''}`, 'customer');
    await notify(q, partnerId, {
      type: 'rating',
      title: `${'★'.repeat(input.rating)} from ${firstName(job.customer_name)}`,
      body: input.feedback ? `"${input.feedback}"${tip ? ` · +₹${tip} tip` : ''}` : tip ? `+₹${tip} tip added to your wallet 💸` : `Rated your service on ${job.code}`,
      data: { jobId },
    });
    await recomputeTier(q, partnerId);
  });
  if (partnerId) emit(rooms.partner(partnerId), 'wallet:updated', await walletSummary(db, partnerId));
  await broadcastJob(jobId);
}

export async function cancelJob(jobId: string, by: 'customer' | 'admin', reason: string) {
  let partnerId: string | null = null;
  let code = '';
  await withTx(async (q) => {
    const job = await q.one(`SELECT * FROM jobs WHERE id = $1 FOR UPDATE`, [jobId]);
    if (!job) throw notFound('Job not found');
    const allowed: JobStatus[] =
      by === 'customer'
        ? ['scheduled', 'searching', 'unassigned', 'assigned', 'en_route']
        : ['scheduled', 'searching', 'unassigned', 'assigned', 'en_route', 'arrived', 'diagnosing', 'awaiting_approval'];
    if (!allowed.includes(job.status)) throw conflict('This booking can no longer be cancelled', 'invalid_state');
    partnerId = job.partner_id;
    code = job.code;
    await q.query(
      `UPDATE jobs SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, cancelled_by = $3, updated_at = now() WHERE id = $1`,
      [jobId, reason, by],
    );
    await addEvent(q, jobId, 'cancelled', `Booking cancelled by ${by === 'admin' ? 'support' : 'customer'}: ${reason}`, by);
    if (partnerId) {
      if (job.status === 'en_route' || job.status === 'arrived') {
        await addTxn(q, partnerId, 'compensation', PRICING.customerCancelCompensation, { jobId, note: `Cancellation compensation · ${job.code}` });
      }
      await q.query(`UPDATE partners SET duty = 'online', idle_since = now() WHERE id = $1 AND duty = 'busy'`, [partnerId]);
      await notify(q, partnerId, {
        type: 'job',
        title: `Job ${job.code} cancelled`,
        body: `${reason}.${job.status === 'en_route' || job.status === 'arrived' ? ` ₹${PRICING.customerCancelCompensation} compensation added.` : ''} You are back online.`,
        data: { jobId },
      });
    }
  });
  await closePendingOffers(jobId, 'cancelled');
  if (partnerId) {
    setActiveJob(partnerId, null);
    emit(rooms.partner(partnerId), 'duty:changed', { duty: 'online' });
    emit(rooms.ops, 'ops:partner:duty', { id: partnerId, duty: 'online' });
  }
  opsFeed('alert', 'warning', `${code} cancelled by ${by}: ${reason}`, { jobId });
  await broadcastJob(jobId, partnerId ? [partnerId] : []);
}

// ─────────────────────────────────────────────────────────────────────────────
// Ops actions
// ─────────────────────────────────────────────────────────────────────────────
export async function manualAssign(jobId: string, partnerId: string) {
  const job = await db.one(`SELECT status, code FROM jobs WHERE id = $1`, [jobId]);
  if (!job) throw notFound('Job not found');
  if (!['searching', 'unassigned'].includes(job.status)) throw conflict('Job is already assigned or closed', 'invalid_state');
  const partner = await db.one(`SELECT duty, kyc_status FROM partners WHERE id = $1`, [partnerId]);
  if (!partner) throw notFound('Technician not found');
  if (partner.duty !== 'online') throw conflict('Technician must be online and free', 'partner_unavailable');
  await closePendingOffers(jobId, 'reassigned');
  await db.query(`UPDATE jobs SET status = 'searching', updated_at = now() WHERE id = $1`, [jobId]);
  await addEvent(db, jobId, 'manual_assign', 'Support is assigning a technician manually', 'admin');
  await dispatchJob(jobId, { forcePartnerId: partnerId });
  const offer = await db.one(`SELECT id FROM job_offers WHERE job_id = $1 AND partner_id = $2 AND status = 'pending'`, [jobId, partnerId]);
  if (!offer) throw conflict('Could not send the offer (technician may have another pending offer)', 'offer_failed');
  await broadcastJob(jobId);
}

export async function redispatch(jobId: string) {
  const job = await db.one(
    `UPDATE jobs SET status = 'searching', dispatch_attempts = 0, dispatch_reset_at = now(), last_dispatch_at = NULL, updated_at = now()
      WHERE id = $1 AND status IN ('unassigned', 'searching') RETURNING code`,
    [jobId],
  );
  if (!job) throw conflict('Only open jobs can be re-dispatched', 'invalid_state');
  await closePendingOffers(jobId, 'reassigned');
  await addEvent(db, jobId, 'redispatch', 'Search restarted by support', 'admin');
  opsFeed('dispatch', 'info', `${job.code}: dispatch restarted`, { jobId });
  await broadcastJob(jobId);
  await dispatchJob(jobId);
}

export async function activeJobFor(partnerId: string) {
  const row = await db.one(
    `SELECT id FROM jobs WHERE partner_id = $1 AND status = ANY($2::text[]) ORDER BY accepted_at DESC LIMIT 1`,
    [partnerId, ACTIVE_STATUSES],
  );
  return row ? loadJob(row.id, 'partner') : null;
}

export async function partnerJobHistory(partnerId: string, opts: { limit: number; offset: number; status?: string }) {
  const params: unknown[] = [partnerId, opts.limit, opts.offset];
  let filter = `j.status IN ('completed', 'cancelled')`;
  if (opts.status === 'completed' || opts.status === 'cancelled') {
    params.push(opts.status);
    filter = `j.status = $4`;
  }
  const rows = await db.query(
    `${JOB_SELECT} WHERE j.partner_id = $1 AND ${filter}
      ORDER BY COALESCE(j.completed_at, j.cancelled_at, j.created_at) DESC LIMIT $2 OFFSET $3`,
    params,
  );
  return rows.map((r) => toJob(r, 'partner'));
}
