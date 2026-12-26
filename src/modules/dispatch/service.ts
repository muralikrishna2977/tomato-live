import { config } from '../../config.js';
import { pool, tx, type Tx } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { haversineM, type Point } from '../../lib/geo.js';
import { nearbyRiders } from '../riders/locations.js';
import { addEvent, dispatchState, findOrder, lockOrder, publishOrder, SYSTEM } from '../orders/repo.js';
import { detachRider } from '../orders/service.js';
import { enqueueDispatch, enqueueExpiry, enqueueSweep } from './queue.js';

/*
 * Locking rule for this file: take the order lock first, and hold at most one
 * rider row per transaction. Every path follows it, so they cannot deadlock.
 */

interface OfferRow {
  id: string; order_id: string; rider_id: string; status: string; live: boolean;
}

export interface Ranked { id: string; distanceM: number; batched: boolean }

/**
 * Orders candidates: riders not yet asked about this order come first, then by distance.
 * A rider already collecting from the same restaurant for a nearby dropoff gets a head start.
 */
export function rankCandidates(
  riders: { id: string; distanceM: number }[],
  timesAsked: Map<string, number>, batchable: Set<string>, batchBonusM: number,
): Ranked[] {
  return riders
    .map((r) => ({ ...r, batched: batchable.has(r.id), asked: timesAsked.get(r.id) ?? 0 }))
    .sort((a, b) =>
      a.asked - b.asked ||
      a.distanceM - (a.batched ? batchBonusM : 0) - (b.distanceM - (b.batched ? batchBonusM : 0)))
    .map(({ id, distanceM, batched }) => ({ id, distanceM, batched }));
}

/** Unassigned orders around a restaurant compared with free rider slots there. */
async function surgeNear(p: Point, freeSlots: number) {
  const d = 5 / 111; // about 5 km in degrees
  const { rows } = await pool.query(
    `SELECT count(*)::int AS waiting FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND o.dispatch_since > now() - make_interval(secs => $5)
       AND r.lat BETWEEN $1 AND $2 AND r.lng BETWEEN $3 AND $4
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')`,
    [p.lat - d, p.lat + d, p.lng - d, p.lng + d, config.dispatchStallMs / 1000]);
  return rows[0].waiting > freeSlots;
}

async function freeRiders(p: Point, radiusM: number) {
  const near = await nearbyRiders(p, radiusM);
  if (!near.length) return { riders: [], slots: 0 };
  const { rows } = await pool.query(
    `SELECT id, capacity - active_count - reserved_count AS free FROM riders
     WHERE id = ANY($1) AND active_count + reserved_count < capacity`, [near.map((r) => r.id)]);
  const free = new Map<string, number>(rows.map((r) => [r.id, r.free]));
  return { riders: near.filter((r) => free.has(r.id)), slots: rows.reduce((s, r) => s + r.free, 0) };
}

/**
 * Offers one READY order to the best available rider. Safe to run any number of
 * times in parallel for the same order: the row lock and the unique index allow one live offer.
 */
export async function dispatchOrder(orderId: string, fromSweep = false): Promise<'offered' | 'no_rider' | 'skipped'> {
  const order = await findOrder(orderId);
  // STALLED means the search has run too long and ops must restart it.
  if (order.status !== 'READY' || order.has_offer || dispatchState(order) === 'STALLED') return 'skipped';
  if (order.rider_id) return 'skipped';
  const origin = { lat: order.restaurant_lat, lng: order.restaurant_lng };

  let { riders, slots } = await freeRiders(origin, config.radiusM);
  const surge = await surgeNear(origin, slots);
  if (surge) {
    // Demand exceeds supply. The sweep serves the oldest order first, so new orders do not jump ahead.
    if (!fromSweep) {
      await enqueueSweep();
      return 'no_rider';
    }
    ({ riders, slots } = await freeRiders(origin, config.surgeRadiusM));
  }
  if (!riders.length) return 'no_rider';

  const past = await pool.query(
    `SELECT rider_id, count(*)::int AS n,
            max(responded_at) > clock_timestamp() - make_interval(secs => $2) AS cooling
     FROM offers WHERE order_id = $1 GROUP BY rider_id`, [orderId, config.reofferCooldownMs / 1000]);
  const asked = new Map<string, number>(past.rows.map((r) => [r.rider_id, r.n]));
  const cooling = new Set(past.rows.filter((r) => r.cooling).map((r) => r.rider_id));

  const batch = await pool.query(
    `SELECT rider_id, dropoff_lat AS lat, dropoff_lng AS lng FROM orders
     WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2)`,
    [order.restaurant_id, riders.map((r) => r.id)]);
  const drop = { lat: order.dropoff_lat, lng: order.dropoff_lng };
  const batchable = new Set<string>(batch.rows.filter((b) => haversineM(b, drop) < 2000).map((b) => b.rider_id));

  const ranked = rankCandidates(riders.filter((r) => !cooling.has(r.id)), asked, batchable, surge ? 1000 : 400);
  if (!ranked.length) return 'no_rider';

  const made = await tx(async (c) => {
    const locked = await lockOrder(c, orderId);
    if (locked.status !== 'READY' || locked.rider_id) return null;
    const pending = await c.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    if (pending.rowCount) return null;

    for (const cand of ranked) {
      // The savepoint drops the row lock when a rider turns out to be full.
      await c.query('SAVEPOINT candidate');
      const slot = await c.query(
        'UPDATE riders SET reserved_count = reserved_count + 1 WHERE id = $1 AND active_count + reserved_count < capacity',
        [cand.id]);
      if (!slot.rowCount) {
        await c.query('ROLLBACK TO SAVEPOINT candidate');
        continue;
      }
      const { rows } = await c.query(
        `INSERT INTO offers (order_id, rider_id, distance_m, batched, surge, expires_at)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6)) RETURNING id`,
        [orderId, cand.id, Math.round(cand.distanceM), cand.batched, surge, config.offerTtlMs / 1000]);
      const seq = await addEvent(c, orderId, 'OFFERED', SYSTEM, {
        rider_id: cand.id, distance_m: Math.round(cand.distanceM), batched: cand.batched, surge,
      });
      return { offerId: rows[0].id as string, seq };
    }
    return null;
  });
  if (!made) return 'no_rider';
  await enqueueExpiry(made.offerId);
  await publishOrder(orderId, made.seq, 'READY');
  return 'offered';
}

async function lockOffer(c: Tx, offerId: string): Promise<OfferRow> {
  const { rows } = await c.query<OfferRow>(
    'SELECT id, order_id, rider_id, status, expires_at > clock_timestamp() AS live FROM offers WHERE id = $1 FOR UPDATE',
    [offerId]);
  return rows[0]!;
}

/** Ends a pending offer without a winner and returns the rider's reserved slot. */
async function closeOffer(c: Tx, offer: OfferRow, status: 'EXPIRED' | 'REJECTED') {
  await c.query('UPDATE offers SET status = $2, responded_at = clock_timestamp() WHERE id = $1', [offer.id, status]);
  await c.query('UPDATE riders SET reserved_count = reserved_count - 1 WHERE id = $1', [offer.rider_id]);
  return addEvent(c, offer.order_id, `OFFER_${status}`, SYSTEM, { rider_id: offer.rider_id });
}

async function findOffer(riderId: string, offerId: string) {
  const { rows } = await pool.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  // Another rider's offer looks the same as one that does not exist.
  if (!rows[0] || rows[0].rider_id !== riderId) throw notFound('Offer');
  return rows[0].order_id as string;
}

const unavailable = (status: string) =>
  status === 'EXPIRED'
    ? conflict('OFFER_EXPIRED', 'This offer expired; the order has moved to the next rider')
    : conflict('OFFER_UNAVAILABLE', `This offer is no longer available (${status.toLowerCase()})`);

export async function acceptOffer(riderId: string, offerId: string) {
  const orderId = await findOffer(riderId, offerId);
  const result = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    const offer = await lockOffer(c, offerId);
    if (offer.status === 'ACCEPTED') return { outcome: 'repeat' as const };
    if (offer.status !== 'PENDING') throw unavailable(offer.status);
    if (!offer.live) {
      // Too late, even though the expiry job has not run. Commit the expiry, then refuse.
      return { outcome: 'expired' as const, seq: await closeOffer(c, offer, 'EXPIRED') };
    }
    if (order.status !== 'READY' || order.rider_id) throw unavailable('WITHDRAWN');
    await c.query("UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1", [offerId]);
    await c.query('UPDATE riders SET reserved_count = reserved_count - 1, active_count = active_count + 1 WHERE id = $1', [riderId]);
    await c.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [orderId, riderId]);
    return { outcome: 'accepted' as const, seq: await addEvent(c, orderId, 'ASSIGNED', { sub: riderId, role: 'rider' }) };
  });

  if (result.outcome === 'expired') {
    await publishOrder(orderId, result.seq, 'READY');
    await enqueueDispatch(orderId);
    throw unavailable('EXPIRED');
  }
  if (result.outcome === 'accepted') await publishOrder(orderId, result.seq, 'READY', riderId);
  return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: 'ACCEPTED' };
}

export async function rejectOffer(riderId: string, offerId: string) {
  const orderId = await findOffer(riderId, offerId);
  const seq = await tx(async (c) => {
    await lockOrder(c, orderId);
    const offer = await lockOffer(c, offerId);
    if (offer.status !== 'PENDING') throw unavailable(offer.status);
    return closeOffer(c, offer, 'REJECTED');
  });
  await publishOrder(orderId, seq, 'READY');
  await enqueueDispatch(orderId);
  return { offer_id: offerId, order_id: orderId, status: 'REJECTED' };
}

/** Runs when an offer's time is up. Does nothing if the rider answered in time. */
export async function expireOffer(offerId: string) {
  const { rows } = await pool.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!rows[0]) return;
  const orderId = rows[0].order_id as string;
  const seq = await tx(async (c) => {
    await lockOrder(c, orderId);
    const offer = await lockOffer(c, offerId);
    if (offer.status !== 'PENDING' || offer.live) return null;
    return closeOffer(c, offer, 'EXPIRED');
  });
  if (seq === null) return;
  await publishOrder(orderId, seq, 'READY');
  await dispatchOrder(orderId);
}

/**
 * Safety net and retry loop. Works from Postgres alone, so it also repairs
 * anything lost in a crash or a Redis outage. Oldest orders go first.
 */
export async function sweep() {
  const overdue = await pool.query(
    "SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < clock_timestamp() - interval '1 second' LIMIT 500");
  for (const { id } of overdue.rows) await expireOffer(id);

  const waiting = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
       AND dispatch_since > now() - make_interval(secs => $1)
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY dispatch_since LIMIT 1000`, [config.dispatchStallMs / 1000]);
  for (const { id } of waiting.rows) await dispatchOrder(id, true);
}

/** Ops action: take an order off its rider, or restart a stalled search. */
export async function releaseOrder(orderId: string, adminId: string) {
  const { seq, riderId } = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    if (order.status !== 'READY') throw conflict('NOT_RELEASABLE', `Order is ${order.status}; only READY orders can be re-dispatched`);
    await detachRider(c, order, 'RELEASED');
    await c.query('UPDATE orders SET rider_id = NULL, assigned_at = NULL, dispatch_since = now() WHERE id = $1', [orderId]);
    return { seq: await addEvent(c, orderId, 'RELEASED', { sub: adminId, role: 'admin' }), riderId: order.rider_id };
  });
  await publishOrder(orderId, seq, 'READY', riderId);
  await enqueueDispatch(orderId);
  return findOrder(orderId);
}
