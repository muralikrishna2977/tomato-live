import { config } from '../../config.js';
import type { Actor } from '../../lib/auth.js';
import { haversineM } from '../../lib/geo.js';
import { assertCanView, dispatchState, findOrder } from '../orders/repo.js';
import { inspectOrder } from '../ops/service.js';

const none = { type: 'object', properties: {}, additionalProperties: false };
export const TOOLS = [
  { name: 'get_order', description: 'Current status, payment state, items and timestamps of the order being discussed.' },
  { name: 'get_delivery_progress', description: 'Rider assignment, rider distance and the current ETA for the order being discussed.' },
  { name: 'get_delay_analysis', description: 'Whether the order is late, by how many minutes, and the classified reason.' },
].map((t) => ({ type: 'function' as const, function: { ...t, parameters: none } }));
export type ToolName = 'get_order' | 'get_delivery_progress' | 'get_delay_analysis';

/** Tools take no arguments: the server fixes the order and the caller, so a prompt cannot reach other data. */
export async function runTool(name: string, orderId: string, actor: Actor): Promise<Record<string, unknown>> {
  const order = await findOrder(orderId);
  await assertCanView(order, actor);
  const { delay, eta, location } = await inspectOrder(orderId, order);
  switch (name) {
    case 'get_order':
      return {
        status: order.status, payment_status: order.payment_status, total: order.total_cents / 100,
        restaurant: order.restaurant_name, items: order.items.map((i) => `${i.quantity} x ${i.name}`),
        placed_at: order.placed_at, accepted_at: order.accepted_at, ready_at: order.ready_at,
        picked_up_at: order.picked_up_at, delivered_at: order.delivered_at, cancelled_at: order.cancelled_at,
      };
    case 'get_delivery_progress': {
      const target = order.status === 'PICKED_UP'
        ? { lat: order.dropoff_lat, lng: order.dropoff_lng } : { lat: order.restaurant_lat, lng: order.restaurant_lng };
      return {
        status: order.status, dispatch_state: dispatchState(order), rider_assigned: !!order.rider_id,
        rider_online: location ? location.online : null,
        rider_distance_km: location ? Math.round(haversineM(location, target) / 100) / 10 : null,
        distance_is_to: order.status === 'PICKED_UP' ? 'customer' : 'restaurant',
        eta_minutes: eta === null ? null : Math.max(eta === 0 ? 0 : 1, Math.round(eta / 60)),
        offline_after_seconds: config.riderOfflineMs / 1000,
      };
    }
    case 'get_delay_analysis':
      return { status: order.status, ...delay, promised_at: order.promised_at };
    default:
      return { error: 'unknown tool' };
  }
}
