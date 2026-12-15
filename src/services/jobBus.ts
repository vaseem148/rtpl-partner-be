/**
 * Job read helpers + change fan-out. Every state change ends with broadcastJob(), which
 * pushes the right view to the technician, the customer tracking page and ops.
 */
import { db, type Queryable, type Row } from '../db/index.js';
import { emit, rooms } from '../realtime/io.js';
import type { JobView } from '../types.js';
import { JOB_SELECT, toEvent, toJob } from './dto.js';

type JobListener = (row: Row) => void;
const listeners: JobListener[] = [];

export function onJobChange(listener: JobListener) {
  listeners.push(listener);
  return () => {
    const i = listeners.indexOf(listener);
    if (i >= 0) listeners.splice(i, 1);
  };
}

export async function loadJobRow(q: Queryable, jobId: string): Promise<Row | null> {
  return q.one(`${JOB_SELECT} WHERE j.id = $1`, [jobId]);
}

export async function loadEvents(q: Queryable, jobId: string) {
  const rows = await q.query(`SELECT * FROM job_events WHERE job_id = $1 ORDER BY id`, [jobId]);
  return rows.map(toEvent);
}

export async function loadJob(jobId: string, view: JobView, withEvents = true) {
  const row = await loadJobRow(db, jobId);
  if (!row) return null;
  return toJob(row, view, withEvents ? await loadEvents(db, jobId) : undefined);
}

export async function addEvent(
  q: Queryable,
  jobId: string,
  type: string,
  message: string,
  actor: 'system' | 'partner' | 'customer' | 'admin' = 'system',
  meta?: Record<string, unknown>,
) {
  await q.query(`INSERT INTO job_events (job_id, type, message, actor, meta) VALUES ($1, $2, $3, $4, $5)`, [
    jobId,
    type,
    message,
    actor,
    meta ?? null,
  ]);
}

/** Push the latest job state to every audience that cares. */
export async function broadcastJob(jobId: string, extraPartnerIds: string[] = []) {
  const row = await loadJobRow(db, jobId);
  if (!row) return;
  const events = await loadEvents(db, jobId);
  const partnerIds = new Set<string>(extraPartnerIds);
  if (row.partner_id) partnerIds.add(row.partner_id);
  for (const pid of partnerIds) emit(rooms.partner(pid), 'job:updated', toJob(row, 'partner', events));
  emit(rooms.job(jobId), 'job:updated', toJob(row, 'public', events));
  emit(rooms.ops, 'ops:job', toJob(row, 'admin'));
  for (const l of listeners) {
    try {
      l(row);
    } catch (err) {
      console.error('[job listener]', err);
    }
  }
}
