import { config } from '../../config.js';
import { requireAuth } from '../../lib/auth.js';
import { pool } from '../../lib/db.js';
import { bearer, IdParams, responses, type App } from '../../lib/http.js';
import { releaseOrder } from '../dispatch/service.js';
import { presentOrder } from '../orders/repo.js';
import { countOnline } from '../riders/locations.js';
import { inspectOrder } from './service.js';

export function opsRoutes(app: App) {
  const admin = { onRequest: requireAuth('admin') };

  app.get('/api/ops/delays', {
    ...admin,
    schema: {
      tags: ['Ops'], security: bearer, summary: 'Late orders with a classified reason',
      description: 'Covers up to 200 orders from the last 24 hours: active orders first, then those delivered late.',
      response: responses(200, [401, 403]),
    },
  }, async () => {
    const { rows } = await pool.query(
      `SELECT id FROM orders WHERE placed_at > now() - interval '24 hours'
         AND (status IN ('ACCEPTED', 'READY', 'PICKED_UP') OR (status = 'DELIVERED' AND delivered_at > promised_at))
       ORDER BY status = 'DELIVERED', promised_at LIMIT 200`);
    const by_reason: Record<string, number> = {};
    const orders = [];
    for (let i = 0; i < rows.length; i += 10) {
      for (const { order, delay } of await Promise.all(rows.slice(i, i + 10).map((r) => inspectOrder(r.id)))) {
        if (!delay.is_late) continue;
        by_reason[delay.reason] = (by_reason[delay.reason] ?? 0) + 1;
        orders.push({ order_id: order.id, status: order.status, promised_at: order.promised_at, ...delay });
      }
    }
    return { total: orders.length, by_reason, orders };
  });

  app.get('/api/ops/dispatch', {
    ...admin,
    schema: { tags: ['Ops'], security: bearer, summary: 'Dispatch health', response: responses(200, [401, 403]) },
  }, async () => {
    const { rows } = await pool.query(
      `SELECT count(*) FILTER (WHERE rider_id IS NULL AND dispatch_since > now() - make_interval(secs => $1))::int AS searching,
              count(*) FILTER (WHERE rider_id IS NULL AND dispatch_since <= now() - make_interval(secs => $1))::int AS stalled,
              count(*) FILTER (WHERE rider_id IS NOT NULL)::int AS awaiting_pickup
       FROM orders WHERE status = 'READY'`, [config.dispatchStallMs / 1000]);
    return { ...rows[0], riders_online: await countOnline() };
  });

  app.post('/api/ops/orders/:id/release', {
    ...admin,
    schema: {
      tags: ['Ops'], security: bearer, summary: 'Take a READY order off its rider, or restart a stalled search',
      params: IdParams, response: responses(200, [401, 403, 404, 409]),
    },
  }, async (req) => presentOrder(await releaseOrder(req.params.id, req.user.sub)));
}
