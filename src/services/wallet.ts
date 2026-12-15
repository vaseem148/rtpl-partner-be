/**
 * Technician wallet – a signed ledger (wallet_txns), seen from the technician's side:
 *   job_earning, incentive, tip, compensation, cash_deposit, adjustment(+)   → money owed TO the technician
 *   cash_collected, payout, penalty, adjustment(−)                           → reduces what we owe
 * balance (net payable) = SUM(amount)
 * cash in hand          = cash collected from customers not yet deposited
 */
import { PRICING } from '../config/catalog.js';
import { db, withTx, type Queryable } from '../db/index.js';
import { unprocessable } from '../lib/http.js';
import { addDays, iso, istDayKey, istDayStart, istMonthStart, istWeekStart, uid } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { notify } from './notifications.js';

export type TxnType =
  | 'job_earning'
  | 'incentive'
  | 'tip'
  | 'compensation'
  | 'penalty'
  | 'cash_collected'
  | 'cash_deposit'
  | 'payout'
  | 'adjustment';

export const EARNING_TYPES: TxnType[] = ['job_earning', 'incentive', 'tip', 'compensation', 'penalty', 'adjustment'];

export async function addTxn(
  q: Queryable,
  partnerId: string,
  type: TxnType,
  amount: number,
  opts: { jobId?: string | null; note?: string; at?: Date } = {},
) {
  if (!amount) return;
  await q.query(
    `INSERT INTO wallet_txns (partner_id, type, amount, job_id, note, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [partnerId, type, Math.round(amount), opts.jobId ?? null, opts.note ?? null, (opts.at ?? new Date()).toISOString()],
  );
}

export async function walletSummary(q: Queryable, partnerId: string) {
  const r = await q.one(
    `SELECT COALESCE(SUM(amount), 0)::int AS balance,
            COALESCE(-SUM(amount) FILTER (WHERE type IN ('cash_collected', 'cash_deposit')), 0)::int AS cash_in_hand,
            COALESCE(SUM(amount) FILTER (WHERE type IN ('job_earning', 'incentive', 'tip', 'compensation', 'penalty', 'adjustment')), 0)::int AS lifetime,
            COALESCE(-SUM(amount) FILTER (WHERE type = 'payout'), 0)::int AS paid_out
       FROM wallet_txns WHERE partner_id = $1`,
    [partnerId],
  );
  const p = await q.one(`SELECT cash_limit FROM partners WHERE id = $1`, [partnerId]);
  const pending = await q.one(
    `SELECT COALESCE(SUM(amount), 0)::int AS n FROM payouts WHERE partner_id = $1 AND status = 'processing'`,
    [partnerId],
  );
  const balance = r?.balance ?? 0;
  const cashInHand = r?.cash_in_hand ?? 0;
  const cashLimit = p?.cash_limit ?? 5000;
  return {
    balance,
    cashInHand,
    cashLimit,
    cashLimitReached: cashInHand >= cashLimit,
    withdrawable: Math.max(0, balance),
    toDeposit: Math.max(0, -balance),
    lifetimeEarnings: r?.lifetime ?? 0,
    paidOut: r?.paid_out ?? 0,
    pendingPayouts: pending?.n ?? 0,
    minPayout: PRICING.minPayout,
  };
}

export type Range = 'today' | 'week' | 'month';

export function rangeStart(range: Range, now = new Date()): Date {
  if (range === 'today') return istDayStart(now);
  if (range === 'week') return istWeekStart(now);
  return istMonthStart(now);
}

export async function earningsReport(partnerId: string, range: Range) {
  const now = new Date();
  const from = rangeStart(range, now);
  // For "today" we still chart the last 7 days for context.
  const chartFrom = range === 'month' ? from : addDays(istDayStart(now), range === 'week' ? -13 : -6);
  const txns = await db.query(
    `SELECT id, type, amount, job_id, note, created_at FROM wallet_txns
      WHERE partner_id = $1 AND created_at >= $2 ORDER BY created_at DESC`,
    [partnerId, (chartFrom < from ? chartFrom : from).toISOString()],
  );

  const inRange = txns.filter((t) => new Date(t.created_at) >= from);
  const sum = (types: TxnType[]) =>
    inRange.filter((t) => types.includes(t.type)).reduce((s, t) => s + (t.amount as number), 0);

  const jobs = await db.query(
    `SELECT completed_at, earning_breakdown, partner_earning, tip, total_amount, payment_method FROM jobs
      WHERE partner_id = $1 AND status = 'completed' AND completed_at >= $2`,
    [partnerId, from.toISOString()],
  );
  const breakdown = jobs.reduce(
    (acc, j) => {
      const b = j.earning_breakdown ?? {};
      acc.labourShare += b.labourShare ?? 0;
      acc.partsCommission += b.partsCommission ?? 0;
      acc.distancePay += b.distancePay ?? 0;
      acc.expressBonus += b.expressBonus ?? 0;
      return acc;
    },
    { labourShare: 0, partsCommission: 0, distancePay: 0, expressBonus: 0 },
  );

  const sessions = await db.query(
    `SELECT started_at, ended_at FROM duty_sessions WHERE partner_id = $1 AND (ended_at IS NULL OR ended_at >= $2)`,
    [partnerId, from.toISOString()],
  );
  const onlineMinutes = Math.round(
    sessions.reduce((s, x) => {
      const a = Math.max(new Date(x.started_at).getTime(), from.getTime());
      const b = x.ended_at ? new Date(x.ended_at).getTime() : now.getTime();
      return s + Math.max(0, b - a);
    }, 0) / 60_000,
  );

  // Daily series (IST days)
  const days: { day: string; earning: number; incentive: number; tips: number; jobs: number }[] = [];
  for (let d = new Date(chartFrom < from ? chartFrom : from); d <= now; d = addDays(d, 1)) {
    days.push({ day: istDayKey(d), earning: 0, incentive: 0, tips: 0, jobs: 0 });
  }
  const dayIdx = new Map(days.map((d, i) => [d.day, i]));
  for (const t of txns) {
    const i = dayIdx.get(istDayKey(new Date(t.created_at)));
    if (i === undefined) continue;
    if (t.type === 'job_earning') {
      days[i].earning += t.amount;
      days[i].jobs += 1;
    } else if (t.type === 'incentive' || t.type === 'compensation' || t.type === 'adjustment') days[i].incentive += t.amount;
    else if (t.type === 'tip') days[i].tips += t.amount;
    else if (t.type === 'penalty') days[i].earning += t.amount;
  }

  const total = sum(EARNING_TYPES);
  const jobCount = jobs.length;
  return {
    range,
    from: from.toISOString(),
    to: now.toISOString(),
    total,
    jobs: jobCount,
    avgPerJob: jobCount ? Math.round(sum(['job_earning']) / jobCount) : 0,
    onlineMinutes,
    perHour: onlineMinutes > 0 ? Math.round(total / (onlineMinutes / 60)) : 0,
    byType: {
      jobEarnings: sum(['job_earning']),
      incentives: sum(['incentive']),
      tips: sum(['tip']),
      compensation: sum(['compensation']),
      penalties: sum(['penalty']),
      adjustments: sum(['adjustment']),
    },
    breakdown,
    cashCollected: -sum(['cash_collected']),
    daily: days,
    transactions: inRange.slice(0, 60).map((t) => ({
      id: t.id,
      type: t.type,
      amount: t.amount,
      jobId: t.job_id,
      note: t.note,
      at: iso(t.created_at),
    })),
  };
}

export async function listPayouts(partnerId: string) {
  const rows = await db.query(`SELECT * FROM payouts WHERE partner_id = $1 ORDER BY requested_at DESC LIMIT 30`, [partnerId]);
  return rows.map((p) => ({
    id: p.id,
    amount: p.amount,
    method: p.method,
    status: p.status,
    reference: p.reference,
    requestedAt: iso(p.requested_at),
    processedAt: iso(p.processed_at),
  }));
}

export async function requestPayout(partnerId: string, amount: number) {
  const payout = await withTx(async (q) => {
    await q.query(`SELECT id FROM partners WHERE id = $1 FOR UPDATE`, [partnerId]);
    const w = await walletSummary(q, partnerId);
    if (amount < PRICING.minPayout) throw unprocessable(`Minimum payout is ₹${PRICING.minPayout}`, 'min_payout');
    if (amount > w.withdrawable) throw unprocessable(`You can withdraw up to ₹${w.withdrawable}`, 'insufficient_balance');
    const p = await q.one(`SELECT bank FROM partners WHERE id = $1`, [partnerId]);
    const method = p?.bank?.upi ? 'upi' : 'bank';
    const id = uid();
    await q.query(`INSERT INTO payouts (id, partner_id, amount, method) VALUES ($1, $2, $3, $4)`, [id, partnerId, amount, method]);
    await addTxn(q, partnerId, 'payout', -amount, { note: `Instant payout · ${method.toUpperCase()}` });
    return { id, method, bank: p?.bank };
  });
  emit(rooms.partner(partnerId), 'wallet:updated', await walletSummary(db, partnerId));
  // Simulated banking rail: settles in a few seconds.
  setTimeout(async () => {
    try {
      const ref = `UTR${Date.now().toString().slice(-10)}`;
      await db.query(`UPDATE payouts SET status = 'paid', reference = $2, processed_at = now() WHERE id = $1`, [payout.id, ref]);
      const dest = payout.method === 'upi' ? payout.bank?.upi : `bank ${payout.bank?.accountMasked ?? ''}`;
      await notify(db, partnerId, {
        type: 'payout',
        title: `₹${amount.toLocaleString('en-IN')} sent to your account`,
        body: `Payout credited to ${dest ?? 'your account'} · Ref ${ref}`,
        data: { payoutId: payout.id },
      });
      emit(rooms.partner(partnerId), 'payout:updated', { id: payout.id, status: 'paid', reference: ref });
      opsFeed('payment', 'info', `Payout ₹${amount} settled (${ref})`, { partnerId });
    } catch (err) {
      console.error('payout settle failed', err);
    }
  }, 4_000);
  return { id: payout.id, amount, status: 'processing' };
}

export async function depositCash(partnerId: string, amount: number) {
  await withTx(async (q) => {
    const w = await walletSummary(q, partnerId);
    if (amount <= 0 || amount > w.cashInHand) throw unprocessable(`You can deposit up to ₹${w.cashInHand}`, 'invalid_amount');
    await addTxn(q, partnerId, 'cash_deposit', amount, { note: 'Cash deposited via UPI' });
    await notify(q, partnerId, {
      type: 'payout',
      title: 'Cash deposit received',
      body: `₹${amount.toLocaleString('en-IN')} cash deposit recorded. Thank you!`,
    });
  });
  const summary = await walletSummary(db, partnerId);
  emit(rooms.partner(partnerId), 'wallet:updated', summary);
  return summary;
}
