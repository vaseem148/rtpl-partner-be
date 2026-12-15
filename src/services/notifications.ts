import { db, type Queryable } from '../db/index.js';
import { emit, rooms } from '../realtime/io.js';
import { toNotification } from './dto.js';
import { botIds } from './presence.js';

export type NotificationType =
  | 'job'
  | 'earning'
  | 'incentive'
  | 'payout'
  | 'rating'
  | 'inventory'
  | 'tier'
  | 'shift'
  | 'system'
  | 'alert';

export async function notify(
  q: Queryable,
  userId: string,
  n: { type: NotificationType; title: string; body: string; data?: Record<string, unknown> },
) {
  if (botIds.has(userId)) return null; // simulated technicians do not need an inbox
  const row = await q.one(
    `INSERT INTO notifications (user_id, type, title, body, data) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [userId, n.type, n.title, n.body, n.data ?? null],
  );
  const dto = toNotification(row!);
  emit(rooms.user(userId), 'notification:new', dto);
  return dto;
}

export async function listNotifications(userId: string, limit = 50) {
  const rows = await db.query(`SELECT * FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT $2`, [userId, limit]);
  const unread = await db.one<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
    [userId],
  );
  return { items: rows.map(toNotification), unread: unread?.n ?? 0 };
}

export async function markAllRead(userId: string) {
  await db.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [userId]);
}

export async function unreadCount(userId: string) {
  const r = await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [
    userId,
  ]);
  return r?.n ?? 0;
}
