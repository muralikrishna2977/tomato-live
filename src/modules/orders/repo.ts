import type { Queryable } from '../../lib/db.js';
import { pool } from '../../lib/db.js';
import { orderChannel, redis, riderChannel } from '../../lib/redis.js';
import { forbidden, notFound } from '../../lib/errors.js';
import type { Actor } from '../../lib/auth.js';
import { config } from '../../config.js';
import { getLocations, type RiderLocation } from '../riders/locations.js';
import { etaSeconds } from '../tracking/eta.js';
import type { Status } from './state.js';

export interface OrderItem { menu_item_id: string | null; name: string; quantity: number; price: number }

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  items: OrderItem[]; total_cents: number; status: Status;
  payment_status: 'UNPAID' | 'PAID' | 'REFUND_PENDING';
  dropoff_lat: number; dropoff_lng: number; prep_minutes: number;
  idempotency_key: string; request_hash: string;
  placed_at: Date; accepted_at: Date | null; confirmed_at: Date | null; ready_at: Date | null;
  dispatch_since: Date | null; assigned_at: Date | null; picked_up_at: Date | null;
  delivered_at: Date | null; cancelled_at: Date | null; promised_at: Date;
}
export interface OrderView extends OrderRow {
  restaurant_name: string; restaurant_lat: number; restaurant_lng: number;
  rider_name: string | null; has_offer: boolean; last_event_id: number;
}

const VIEW = `
  SELECT o.*, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         u.name AS rider_name,
         EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING'
                 AND f.expires_at > clock_timestamp()) AS has_offer,
         COALESCE((SELECT max(e.id) FROM order_events e WHERE e.order_id = o.id), 0)::int AS last_event_id
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN users u ON u.id = o.rider_id`;

export async function findOrder(id: string, db: Queryable = pool): Promise<OrderView> {
  const { rows } = await db.query<OrderView>(`${VIEW} WHERE o.id = $1`, [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export async function listOrders(actor: Actor, status: string | undefined, limit: number) {
  const scope = { customer: 'o.customer_id = $1', restaurant: 'o.restaurant_id = $1', rider: 'o.rider_id = $1', admin: '$1::uuid IS NOT NULL' }[actor.role];
  const { rows } = await pool.query<OrderView>(
    `${VIEW} WHERE ${scope} AND ($2::text IS NULL OR o.status = $2) ORDER BY o.placed_at DESC LIMIT $3`,
    [actor.sub, status ?? null, limit],
  );
  return rows;
}

export async function lockOrder(c: Queryable, id: string): Promise<OrderRow> {
  const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/** Customers, restaurants and riders only ever see orders they are part of. */
export async function assertCanView(order: OrderRow, actor: Actor) {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.sub) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.sub) return;
  if (actor.role === 'rider') {
    if (order.rider_id === actor.sub) return;
    const { rowCount } = await pool.query(
      "SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'",
      [order.id, actor.sub],
    );
    if (rowCount) return;
  }
  throw forbidden('You do not have access to this order');
}

export async function addEvent(
  c: Queryable, orderId: string, type: string,
  actor: { sub: string | null; role: string }, data: Record<string, unknown> = {},
): Promise<number> {
  const { rows } = await c.query(
    'INSERT INTO order_events (order_id, type, actor_id, actor_role, data) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [orderId, type, actor.sub, actor.role, data],
  );
  return Number(rows[0].id);
}

export const SYSTEM = { sub: null, role: 'system' };

/** Tells tracking connections that an order changed. Call after commit, never inside a transaction. */
export async function publishOrder(orderId: string, seq: number, status: Status, riderId?: string | null) {
  try {
    await redis.publish(orderChannel(orderId), JSON.stringify({ kind: 'order', seq, status }));
    // The rider's stop list changed too, so ETAs for their other orders need recalculating.
    if (riderId) await redis.publish(riderChannel(riderId), JSON.stringify({ kind: 'route' }));
  } catch (err) {
    console.error('publish failed', (err as Error).message);
  }
}

export function dispatchState(o: OrderView): string | null {
  if (o.rider_id) return 'ASSIGNED';
  if (o.status !== 'READY') return null;
  if (o.has_offer) return 'OFFERED';
  const waited = Date.now() - (o.dispatch_since?.getTime() ?? Date.now());
  return waited > config.dispatchStallMs ? 'STALLED' : 'SEARCHING';
}

export function serializeOrder(o: OrderView, loc: RiderLocation | null) {
  return {
    id: o.id,
    status: o.status,
    total: o.total_cents / 100,
    currency: 'INR',
    payment_status: o.payment_status,
    dispatch_state: dispatchState(o),
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    restaurant: { id: o.restaurant_id, name: o.restaurant_name, lat: o.restaurant_lat, lng: o.restaurant_lng },
    items: o.items,
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    rider_id: o.rider_id,
    rider: o.rider_id ? { id: o.rider_id, name: o.rider_name, location: loc } : null,
    eta_seconds: etaSeconds(o, loc),
    promised_at: o.promised_at,
    created_at: o.placed_at,
    accepted_at: o.accepted_at,
    restaurant_confirmed_at: o.confirmed_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}

export async function presentOrders(rows: OrderView[]) {
  // A finished order must not reveal where its rider is now.
  const visible = (o: OrderView) => (o.status === 'READY' || o.status === 'PICKED_UP' ? o.rider_id : null);
  const ids = [...new Set(rows.map(visible).filter((x): x is string => !!x))];
  const locs = await getLocations(ids);
  return rows.map((o) => serializeOrder(o, locs.get(visible(o) ?? '') ?? null));
}
export const presentOrder = async (o: OrderView) => (await presentOrders([o]))[0]!;
