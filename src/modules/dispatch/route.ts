import { pool } from '../../lib/db.js';
import { haversineM, type Point } from '../../lib/geo.js';
import { getLocation } from '../riders/locations.js';

export interface Stop extends Point { type: 'pickup' | 'dropoff'; order_id: string }
export interface ActiveOrder { id: string; picked: boolean; restaurant: Point; dropoff: Point }

/** Shortest stop order with every pickup before its dropoff. Exact for two orders, greedy beyond three. */
export function bestRoute(start: Point | null, orders: ActiveOrder[]): Stop[] {
  const stops: Stop[] = orders.flatMap((o) => [
    ...(o.picked ? [] : [{ type: 'pickup' as const, order_id: o.id, ...o.restaurant }]),
    { type: 'dropoff' as const, order_id: o.id, ...o.dropoff },
  ]);
  const open = (left: Stop[]) =>
    left.filter((s) => s.type === 'pickup' || !left.some((p) => p.type === 'pickup' && p.order_id === s.order_id));
  const leg = (a: Point | null, b: Point) => (a ? haversineM(a, b) : 0);

  if (stops.length > 6) {
    const out: Stop[] = [];
    let at = start;
    while (stops.length) {
      const next = open(stops).sort((a, b) => leg(at, a) - leg(at, b))[0]!;
      stops.splice(stops.indexOf(next), 1);
      out.push(next);
      at = next;
    }
    return out;
  }
  let best: { len: number; path: Stop[] } = { len: Infinity, path: [] };
  const walk = (at: Point | null, left: Stop[], len: number, path: Stop[]) => {
    if (len >= best.len) return;
    if (!left.length) { best = { len, path }; return; }
    for (const s of open(left)) walk(s, left.filter((x) => x !== s), len + leg(at, s), [...path, s]);
  };
  walk(start, stops, 0, []);
  return best.path;
}

export async function activeOrders(riderId: string): Promise<ActiveOrder[]> {
  const { rows } = await pool.query(
    `SELECT o.id, o.status, o.dropoff_lat, o.dropoff_lng, r.lat, r.lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP') ORDER BY o.assigned_at`, [riderId]);
  return rows.map((o) => ({
    id: o.id, picked: o.status === 'PICKED_UP',
    restaurant: { lat: o.lat, lng: o.lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
  }));
}

export async function planRoute(riderId: string) {
  const [orders, start] = await Promise.all([activeOrders(riderId), getLocation(riderId)]);
  return { rider_id: riderId, batched: orders.length > 1, stops: bestRoute(start, orders) };
}
