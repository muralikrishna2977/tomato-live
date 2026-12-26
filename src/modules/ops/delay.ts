import { travelSeconds } from '../../lib/geo.js';
import type { OrderView } from '../orders/repo.js';

export const DELAY_REASONS = {
  ON_TIME: 'The order is on schedule.',
  AWAITING_PAYMENT: 'Payment has not been completed, so the restaurant has not started.',
  RESTAURANT_SLOW: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is ready, but no rider nearby has been free to collect it.',
  OFFERS_IGNORED: 'Riders were offered the order but did not accept it in time.',
  RIDER_OFFLINE: 'The rider\'s app has stopped sending its location.',
  RIDER_SLOW_PICKUP: 'The rider is taking longer than expected to collect the food.',
  SLOW_DELIVERY: 'The trip from the restaurant is taking longer than expected.',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayFacts { unansweredOffers: number; riderOnline: boolean | null; etaSeconds: number | null }
export interface Delay {
  is_late: boolean; minutes_late: number; reason: DelayReason; explanation: string;
}

/**
 * Finds which stage overran its allowance the most. Fixed rules over recorded
 * timestamps, so the same order always gets the same reason.
 */
export function classifyDelay(o: OrderView, f: DelayFacts, now = Date.now()): Delay {
  const t = (d: Date | null) => d?.getTime() ?? null;
  const done = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  // An active order counts as late once it cannot arrive by the promised time.
  const arrival = t(o.delivered_at) ?? t(o.cancelled_at) ?? now + (f.etaSeconds ?? 0) * 1000;
  const lateMs = o.status === 'CANCELLED' ? 0 : arrival - o.promised_at.getTime();
  const is_late = lateMs >= 60_000;
  const result = (reason: DelayReason): Delay => ({
    is_late, minutes_late: is_late ? Math.round(lateMs / 60_000) : 0, reason, explanation: DELAY_REASONS[reason],
  });

  if (o.status === 'PLACED') return result('AWAITING_PAYMENT');
  if (!is_late) return result('ON_TIME');

  const accepted = t(o.accepted_at) ?? now;
  const ready = t(o.ready_at);
  const assigned = t(o.assigned_at);
  const picked = t(o.picked_up_at);
  const restaurant = { lat: o.restaurant_lat, lng: o.restaurant_lng };
  const trip = travelSeconds(restaurant, { lat: o.dropoff_lat, lng: o.dropoff_lng }) * 1000;
  const min = 60_000;

  const riderLost = !done && f.riderOnline === false;
  const overruns: [DelayReason, number][] = [
    ['RESTAURANT_SLOW', (ready ?? now) - accepted - o.prep_minutes * min],
    [f.unansweredOffers ? 'OFFERS_IGNORED' : 'NO_RIDER_AVAILABLE', ready ? (assigned ?? now) - ready - min : -Infinity],
    [riderLost && !picked ? 'RIDER_OFFLINE' : 'RIDER_SLOW_PICKUP', assigned ? (picked ?? now) - assigned - 8 * min : -Infinity],
    [riderLost ? 'RIDER_OFFLINE' : 'SLOW_DELIVERY', picked ? (t(o.delivered_at) ?? now) - picked - trip - 2 * min : -Infinity],
  ];
  return result(overruns.sort((a, b) => b[1] - a[1])[0]![0]);
}
