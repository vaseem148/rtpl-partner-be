import { INCENTIVE_RULES, TIERS, TIER_MAP, type IncentiveRule } from '../config/catalog.js';
import { db, type Queryable } from '../db/index.js';
import { addDays, istDayKey, istDayStart, istHour, istWeekStart } from '../lib/util.js';
import { notify } from './notifications.js';
import { addTxn } from './wallet.js';

function periodKey(rule: IncentiveRule, now = new Date()): string {
  return rule.kind === 'weekly_jobs' ? `W${istDayKey(istWeekStart(now))}` : istDayKey(now);
}

function periodEnd(rule: IncentiveRule, now = new Date()): Date {
  if (rule.kind === 'weekly_jobs') return addDays(istWeekStart(now), 7);
  if (rule.kind === 'peak_jobs' && rule.window) return new Date(istDayStart(now).getTime() + rule.window[1] * 3600_000);
  return addDays(istDayStart(now), 1);
}

async function progressCounts(q: Queryable, partnerId: string, now = new Date()) {
  const week = await q.query(
    `SELECT completed_at FROM jobs WHERE partner_id = $1 AND status = 'completed' AND completed_at >= $2`,
    [partnerId, istWeekStart(now).toISOString()],
  );
  const dayStart = istDayStart(now).getTime();
  const today = week.filter((j) => new Date(j.completed_at).getTime() >= dayStart);
  return {
    week: week.length,
    today: today.length,
    peak: (window: [number, number]) =>
      today.filter((j) => {
        const h = istHour(new Date(j.completed_at));
        return h >= window[0] && h < window[1];
      }).length,
  };
}

function progressFor(rule: IncentiveRule, counts: Awaited<ReturnType<typeof progressCounts>>) {
  if (rule.kind === 'weekly_jobs') return counts.week;
  if (rule.kind === 'peak_jobs') return counts.peak(rule.window ?? [18, 22]);
  return counts.today;
}

/** Award every incentive whose target is now met (idempotent per period). */
export async function evaluateIncentives(q: Queryable, partnerId: string) {
  const counts = await progressCounts(q, partnerId);
  const awarded: { rule: IncentiveRule; amount: number }[] = [];
  for (const rule of INCENTIVE_RULES) {
    if (progressFor(rule, counts) < rule.target) continue;
    const row = await q.one(
      `INSERT INTO incentive_awards (partner_id, rule_id, period_key, amount) VALUES ($1, $2, $3, $4)
       ON CONFLICT (partner_id, rule_id, period_key) DO NOTHING RETURNING id`,
      [partnerId, rule.id, periodKey(rule), rule.reward],
    );
    if (!row) continue;
    await addTxn(q, partnerId, 'incentive', rule.reward, { note: `${rule.title} bonus` });
    await notify(q, partnerId, {
      type: 'incentive',
      title: `🎉 ${rule.title} unlocked!`,
      body: `₹${rule.reward} bonus added to your wallet: ${rule.description.toLowerCase()}.`,
      data: { ruleId: rule.id },
    });
    awarded.push({ rule, amount: rule.reward });
  }
  return awarded;
}

export async function incentiveProgress(partnerId: string) {
  const now = new Date();
  const counts = await progressCounts(db, partnerId, now);
  const awards = await db.query(`SELECT rule_id, period_key FROM incentive_awards WHERE partner_id = $1 AND created_at >= $2`, [
    partnerId,
    addDays(istWeekStart(now), -1).toISOString(),
  ]);
  const got = new Set(awards.map((a) => `${a.rule_id}:${a.period_key}`));
  return INCENTIVE_RULES.map((rule) => {
    const progress = progressFor(rule, counts);
    const window = rule.window;
    const hour = istHour(now);
    return {
      id: rule.id,
      kind: rule.kind,
      title: rule.title,
      description: rule.description,
      target: rule.target,
      reward: rule.reward,
      progress: Math.min(progress, rule.target),
      achieved: got.has(`${rule.id}:${periodKey(rule, now)}`),
      endsAt: periodEnd(rule, now).toISOString(),
      live: window ? hour >= window[0] && hour < window[1] : true,
      window: window ?? null,
    };
  });
}

/** Tier = best tier whose rating / volume / acceptance thresholds are all met. */
export async function recomputeTier(q: Queryable, partnerId: string) {
  const p = await q.one(`SELECT tier, rating_avg, jobs_completed FROM partners WHERE id = $1`, [partnerId]);
  if (!p) return null;
  const acc = await q.one(
    `SELECT count(*) FILTER (WHERE status = 'accepted')::int AS a,
            count(*) FILTER (WHERE status IN ('accepted', 'rejected', 'expired'))::int AS t
       FROM job_offers WHERE partner_id = $1 AND offered_at > now() - interval '30 days'`,
    [partnerId],
  );
  const acceptance = acc && acc.t >= 5 ? acc.a / acc.t : 0.9;
  let best = TIERS[0];
  for (const t of TIERS) {
    if (p.rating_avg >= t.minRating && p.jobs_completed >= t.minJobs && acceptance >= t.minAcceptance) best = t;
  }
  if (best.key !== p.tier) {
    await q.query(`UPDATE partners SET tier = $2 WHERE id = $1`, [partnerId, best.key]);
    const old = TIER_MAP.get(p.tier);
    const up = TIERS.findIndex((t) => t.key === best.key) > TIERS.findIndex((t) => t.key === p.tier);
    await notify(q, partnerId, {
      type: 'tier',
      title: up ? `You are now a ${best.name} partner! 🏆` : `Tier changed to ${best.name}`,
      body: up
        ? `Upgraded from ${old?.name ?? p.tier}. New perks: ${best.perks.join(', ')}.`
        : `Keep your rating and acceptance up to get back to ${old?.name ?? p.tier}.`,
    });
  }
  return best.key;
}
