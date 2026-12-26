import { createHash } from 'node:crypto';
import type { Actor } from '../../lib/auth.js';
import { pool, tx, type Tx } from '../../lib/db.js';
import { ApiError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { travelSeconds, type Point } from '../../lib/geo.js';
import { enqueueDispatch, enqueueSweep } from '../dispatch/queue.js';
import { addEvent, findOrder, lockOrder, publishOrder, type OrderItem, type OrderRow } from './repo.js';
import { checkTransition, type Status } from './state.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; quantity?: number; qty?: number; price?: number }[];
  dropoff?: Point;
  delivery_location?: Point;
}

/** Same JSON content gives the same hash, whatever the key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export async function createOrder(customerId: string, key: string, body: CreateOrderInput) {
  const hash = createHash('sha256').update(canonical(body)).digest('hex');

  // Check for a replay first: a retry must succeed even if the menu has changed since.
  const replay = await findByKey(customerId, key, hash);
  if (replay) return { orderId: replay, replayed: true };

  const restaurant = (await pool.query('SELECT * FROM restaurants WHERE id = $1', [body.restaurant_id])).rows[0];
  if (!restaurant) throw notFound('Restaurant');
  const customer = (await pool.query('SELECT lat, lng FROM users WHERE id = $1', [customerId])).rows[0];
  if (!customer) throw notFound('Customer');
  const dropoff: Point | null =
    body.dropoff ?? body.delivery_location ?? (customer.lat != null ? { lat: customer.lat, lng: customer.lng } : null);
  if (!dropoff) throw new ApiError(422, 'DROPOFF_REQUIRED', 'Send a dropoff location; you have no saved address');

  const items = await priceItems(restaurant.id, restaurant.sandbox, body.items);
  const total = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  if (total > 100_000_000) throw new ApiError(422, 'ORDER_TOO_LARGE', 'Order total is too large');

  const promisedSec = restaurant.prep_minutes * 60 + travelSeconds(restaurant, dropoff) + 15 * 60;

  const orderId = await tx(async (c) => {
    // A concurrent duplicate waits here for the first insert to commit, then inserts nothing.
    const { rows } = await c.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_cents, dropoff_lat, dropoff_lng,
                           prep_minutes, idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id`,
      [customerId, restaurant.id, JSON.stringify(items), total, dropoff.lat, dropoff.lng,
        restaurant.prep_minutes, key, hash, promisedSec],
    );
    if (!rows[0]) return null;
    await addEvent(c, rows[0].id, 'PLACED', { sub: customerId, role: 'customer' });
    return rows[0].id as string;
  });
  if (orderId) return { orderId, replayed: false };
  return { orderId: (await findByKey(customerId, key, hash))!, replayed: true };
}

async function findByKey(customerId: string, key: string, hash: string): Promise<string | null> {
  const { rows } = await pool.query(
    'SELECT id, request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
  if (!rows[0]) return null;
  if (rows[0].request_hash !== hash) {
    throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
  }
  return rows[0].id;
}

/** Prices come from the menu. Only sandbox restaurants (made by the eval hook) take unlisted items. */
async function priceItems(restaurantId: string, sandbox: boolean, input: CreateOrderInput['items']): Promise<OrderItem[]> {
  const { rows: menu } = await pool.query(
    'SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1 AND available ORDER BY name', [restaurantId]);
  return input.map((item, index) => {
    const quantity = item.quantity ?? item.qty ?? 1;
    const match = menu.find((m) =>
      item.menu_item_id ? m.id === item.menu_item_id : m.name.toLowerCase() === item.name?.trim().toLowerCase());
    if (match) return { menu_item_id: match.id, name: match.name, quantity, price: match.price_cents / 100 };
    if (sandbox && menu[0]) {
      const cents = item.price ? Math.max(1, Math.round(item.price * 100)) : menu[0].price_cents;
      return { menu_item_id: null, name: item.name ?? 'Item', quantity, price: cents / 100 };
    }
    throw new ApiError(422, 'ITEM_UNAVAILABLE', 'An item is not on this restaurant\'s menu', { index });
  });
}

/** Frees the rider's slot and withdraws any live offer. The caller holds the order lock. */
export async function detachRider(c: Tx, order: OrderRow, acceptedOfferStatus: 'WITHDRAWN' | 'RELEASED') {
  const { rows } = await c.query(
    "UPDATE offers SET status = 'WITHDRAWN', responded_at = clock_timestamp() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id",
    [order.id]);
  if (rows[0]) await c.query('UPDATE riders SET reserved_count = reserved_count - 1 WHERE id = $1', [rows[0].rider_id]);
  if (order.rider_id) {
    await c.query("UPDATE offers SET status = $2 WHERE order_id = $1 AND status = 'ACCEPTED'", [order.id, acceptedOfferStatus]);
    await c.query('UPDATE riders SET active_count = active_count - 1 WHERE id = $1', [order.rider_id]);
  }
}

const STAMP: Partial<Record<Status, string>> = {
  READY: 'ready_at = now(), dispatch_since = now()',
  PICKED_UP: 'picked_up_at = now()',
  DELIVERED: 'delivered_at = now()',
  CANCELLED: 'cancelled_at = now()',
};

export async function changeStatus(orderId: string, actor: Actor, to: Status) {
  const result = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    const related =
      actor.role === 'admin' ||
      (actor.role === 'customer' && order.customer_id === actor.sub) ||
      (actor.role === 'restaurant' && order.restaurant_id === actor.sub) ||
      (actor.role === 'rider' && order.rider_id === actor.sub);
    if (!related) throw forbidden('You do not have access to this order');

    // Payment already moved the order to ACCEPTED; the restaurant acknowledges it once.
    const acknowledges = to === 'ACCEPTED' && order.status === 'ACCEPTED' && !order.confirmed_at
      && (actor.role === 'restaurant' || actor.role === 'admin');
    if (acknowledges) {
      await c.query('UPDATE orders SET confirmed_at = now() WHERE id = $1', [order.id]);
      return { seq: await addEvent(c, order.id, 'RESTAURANT_CONFIRMED', actor), riderId: null };
    }

    const verdict = checkTransition(order.status, to, actor.role);
    if (verdict === 'illegal') {
      throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${order.status} to ${to}`, { from: order.status, to });
    }
    if (verdict === 'forbidden') throw forbidden(`A ${actor.role} cannot move an order from ${order.status} to ${to}`);
    // Payment is what moves PLACED to ACCEPTED, so a PLACED order is always unpaid.
    if (to === 'ACCEPTED') throw conflict('PAYMENT_REQUIRED', 'This order cannot be accepted until payment succeeds');
    if (to === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    if (to === 'CANCELLED') await detachRider(c, order, 'WITHDRAWN');
    if (to === 'DELIVERED') {
      await c.query('UPDATE riders SET active_count = active_count - 1 WHERE id = $1', [order.rider_id]);
    }
    await c.query(
      `UPDATE orders SET status = $2, ${STAMP[to]},
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
       WHERE id = $1`, [order.id, to]);
    return { seq: await addEvent(c, order.id, to, actor), riderId: order.rider_id };
  });

  const order = await findOrder(orderId);
  await publishOrder(orderId, result.seq, to, result.riderId);
  if (to === 'READY') await enqueueDispatch(orderId);
  if (to === 'DELIVERED' || to === 'CANCELLED') await enqueueSweep();
  return order;
}
