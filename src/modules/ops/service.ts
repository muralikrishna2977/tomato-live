import { pool } from '../../lib/db.js';
import { activeOrders, bestRoute } from '../dispatch/route.js';
import { findOrder, type OrderView } from '../orders/repo.js';
import { getLocation } from '../riders/locations.js';
import { etaSeconds } from '../tracking/eta.js';
import { classifyDelay } from './delay.js';

/** Everything known about an order's progress. Used by ops and by the support tools. */
export async function inspectOrder(orderId: string, loaded?: OrderView) {
  const order = loaded ?? (await findOrder(orderId));
  const active = order.status === 'READY' || order.status === 'PICKED_UP';
  const riderId = active ? order.rider_id : null;
  const [location, held, offers] = await Promise.all([
    riderId ? getLocation(riderId) : null,
    riderId ? activeOrders(riderId) : [],
    pool.query("SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status IN ('EXPIRED', 'REJECTED')", [orderId]),
  ]);
  const eta = etaSeconds(order, location, held.length > 1 ? bestRoute(location, held) : []);
  const delay = classifyDelay(order, {
    unansweredOffers: offers.rows[0].n, riderOnline: riderId ? location?.online ?? false : null, etaSeconds: eta,
  });
  return { order, location, eta, delay, unansweredOffers: offers.rows[0].n as number };
}
