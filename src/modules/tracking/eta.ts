import { travelSeconds, type Point } from '../../lib/geo.js';
import type { Stop } from '../dispatch/route.js';
import type { Status } from '../orders/state.js';

export interface EtaInput {
  id: string; status: Status; rider_id: string | null; prep_minutes: number;
  accepted_at: Date | null;
  restaurant_lat: number; restaurant_lng: number; dropoff_lat: number; dropoff_lng: number;
}

/** Seconds spent parking, collecting or handing over at each stop. */
const STOP_SEC = 90;
/** Typical time for an unassigned order to find a rider who then reaches the restaurant. */
const FIND_RIDER_SEC = 5 * 60;

/**
 * Seconds until delivery, or null once cancelled.
 * `route` is the rider's stop list when they carry several orders; earlier stops add time.
 */
export function etaSeconds(o: EtaInput, rider: Point | null, route: Stop[] = [], now = Date.now()): number | null {
  if (o.status === 'CANCELLED') return null;
  if (o.status === 'DELIVERED') return 0;
  const restaurant = { lat: o.restaurant_lat, lng: o.restaurant_lng };
  const dropoff = { lat: o.dropoff_lat, lng: o.dropoff_lng };

  if (o.rider_id && rider) {
    const end = route.findIndex((s) => s.type === 'dropoff' && s.order_id === o.id);
    const stops: Point[] = end >= 0 ? route.slice(0, end + 1)
      : o.status === 'PICKED_UP' ? [dropoff] : [restaurant, dropoff];
    let total = 0;
    let at: Point = rider;
    for (const s of stops) {
      total += travelSeconds(at, s);
      if (s !== stops[stops.length - 1]) total += STOP_SEC;
      at = s;
    }
    return Math.round(total);
  }

  const lastLeg = travelSeconds(restaurant, dropoff);
  if (o.status === 'PICKED_UP') return Math.round(lastLeg);
  const prepSec = o.prep_minutes * 60;
  const prepLeft = o.status === 'READY' ? 0
    : o.accepted_at ? Math.max(0, prepSec - (now - o.accepted_at.getTime()) / 1000) : prepSec;
  // Food keeps cooking while a rider is found, so only the longer of the two counts.
  return Math.round(Math.max(prepLeft, FIND_RIDER_SEC) + STOP_SEC + lastLeg);
}
