import { LOW_STOCK_THRESHOLD, PARTS, PART_MAP } from '../config/catalog.js';
import { db, type Queryable } from '../db/index.js';
import { badRequest, notFound } from '../lib/http.js';
import { iso, uid } from '../lib/util.js';
import { emit, opsFeed, rooms } from '../realtime/io.js';
import { notify } from './notifications.js';

export async function getKit(partnerId: string) {
  const rows = await db.query(`SELECT sku, qty, updated_at FROM partner_inventory WHERE partner_id = $1`, [partnerId]);
  const qty = new Map(rows.map((r) => [r.sku as string, r]));
  const items = PARTS.map((p) => {
    const r = qty.get(p.sku);
    const q = (r?.qty as number) ?? 0;
    return {
      sku: p.sku,
      name: p.name,
      category: p.category,
      price: p.price,
      brand: p.brand ?? null,
      qty: q,
      low: q <= LOW_STOCK_THRESHOLD,
      updatedAt: iso(r?.updated_at),
    };
  });
  const used = await db.query(
    `SELECT t.sku, t.delta, t.reason, t.job_id, t.created_at, j.code
       FROM inventory_txns t LEFT JOIN jobs j ON j.id = t.job_id
      WHERE t.partner_id = $1 ORDER BY t.id DESC LIMIT 25`,
    [partnerId],
  );
  return {
    items,
    totalUnits: items.reduce((s, i) => s + i.qty, 0),
    kitValue: items.reduce((s, i) => s + i.qty * i.price, 0),
    lowStock: items.filter((i) => i.low && i.qty >= 0).length,
    history: used.map((u) => ({
      sku: u.sku,
      name: PART_MAP.get(u.sku)?.name ?? u.sku,
      delta: u.delta,
      reason: u.reason,
      jobCode: u.code ?? null,
      at: iso(u.created_at),
    })),
  };
}

export async function kitQty(q: Queryable, partnerId: string): Promise<Map<string, number>> {
  const rows = await q.query(`SELECT sku, qty FROM partner_inventory WHERE partner_id = $1`, [partnerId]);
  return new Map(rows.map((r) => [r.sku as string, r.qty as number]));
}

/** Deduct parts used on a job; returns SKUs that dropped to low stock. */
export async function consumeParts(q: Queryable, partnerId: string, jobId: string, items: { sku: string; qty: number }[]) {
  const low: string[] = [];
  for (const it of items) {
    const row = await q.one(
      `UPDATE partner_inventory SET qty = GREATEST(qty - $3, 0), updated_at = now()
        WHERE partner_id = $1 AND sku = $2 RETURNING qty`,
      [partnerId, it.sku, it.qty],
    );
    if (!row) continue;
    await q.query(`INSERT INTO inventory_txns (partner_id, sku, delta, reason, job_id) VALUES ($1, $2, $3, 'job_use', $4)`, [
      partnerId,
      it.sku,
      -it.qty,
      jobId,
    ]);
    if ((row.qty as number) <= LOW_STOCK_THRESHOLD) low.push(it.sku);
  }
  if (low.length) {
    await notify(q, partnerId, {
      type: 'inventory',
      title: 'Low stock in your kit',
      body: `${low.map((s) => PART_MAP.get(s)?.name ?? s).join(', ')} running low. Request a refill from the hub.`,
      data: { skus: low },
    });
  }
  return low;
}

export async function createPartRequest(partnerId: string, items: { sku: string; qty: number }[], note?: string) {
  for (const it of items) if (!PART_MAP.has(it.sku)) throw badRequest(`Unknown part ${it.sku}`);
  const id = uid();
  await db.query(`INSERT INTO part_requests (id, partner_id, items, note) VALUES ($1, $2, $3, $4)`, [
    id,
    partnerId,
    JSON.stringify(items),
    note ?? null,
  ]);
  const user = await db.one(`SELECT name FROM users WHERE id = $1`, [partnerId]);
  opsFeed('partner', 'info', `${user?.name} requested ${items.reduce((s, i) => s + i.qty, 0)} parts from the hub`, {
    requestId: id,
    partnerId,
  });
  emit(rooms.ops, 'ops:part-request', { id });
  return id;
}

export async function listPartRequests(partnerId?: string) {
  const rows = await db.query(
    `SELECT r.*, u.name AS partner_name FROM part_requests r JOIN users u ON u.id = r.partner_id
      ${partnerId ? 'WHERE r.partner_id = $1' : ''} ORDER BY r.created_at DESC LIMIT 50`,
    partnerId ? [partnerId] : [],
  );
  return rows.map((r) => ({
    id: r.id,
    partnerId: r.partner_id,
    partnerName: r.partner_name,
    items: (r.items as { sku: string; qty: number }[]).map((i) => ({ ...i, name: PART_MAP.get(i.sku)?.name ?? i.sku })),
    status: r.status,
    note: r.note,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }));
}

/** Ops approves/rejects a refill. Approved refills are "delivered" by the hub shortly after. */
export async function updatePartRequest(id: string, status: 'approved' | 'rejected') {
  const req = await db.one(
    `UPDATE part_requests SET status = $2, updated_at = now() WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, status],
  );
  if (!req) throw notFound('Request not found or already processed');
  await notify(db, req.partner_id, {
    type: 'inventory',
    title: status === 'approved' ? 'Refill approved 📦' : 'Refill request declined',
    body: status === 'approved' ? 'Parts are being packed at the hub and will reach you shortly.' : 'Contact your hub manager for details.',
  });
  if (status === 'approved') {
    setTimeout(async () => {
      try {
        await db.tx(async (q) => {
          for (const it of req.items as { sku: string; qty: number }[]) {
            await q.query(
              `INSERT INTO partner_inventory (partner_id, sku, qty) VALUES ($1, $2, $3)
               ON CONFLICT (partner_id, sku) DO UPDATE SET qty = partner_inventory.qty + EXCLUDED.qty, updated_at = now()`,
              [req.partner_id, it.sku, it.qty],
            );
            await q.query(
              `INSERT INTO inventory_txns (partner_id, sku, delta, reason) VALUES ($1, $2, $3, 'hub_refill')`,
              [req.partner_id, it.sku, it.qty],
            );
          }
          await q.query(`UPDATE part_requests SET status = 'delivered', updated_at = now() WHERE id = $1`, [id]);
          await notify(q, req.partner_id, {
            type: 'inventory',
            title: 'Refill delivered ✅',
            body: 'Your kit has been topped up. Happy fixing!',
          });
        });
        emit(rooms.partner(req.partner_id), 'inventory:updated', {});
        emit(rooms.ops, 'ops:part-request', { id });
      } catch (err) {
        console.error('refill delivery failed', err);
      }
    }, 5_000);
  }
  emit(rooms.ops, 'ops:part-request', { id });
}
