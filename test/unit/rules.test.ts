import { describe, expect, it } from 'vitest';
import { bestRoute } from '../../src/modules/dispatch/route.js';
import { classifyDelay } from '../../src/modules/ops/delay.js';
import type { OrderView } from '../../src/modules/orders/repo.js';
import { checkTransition, STATUSES } from '../../src/modules/orders/state.js';
import { sign, verifySignature } from '../../src/modules/payments/signature.js';
import { isGrounded, templateAnswer } from '../../src/modules/support/grounding.js';
import { etaSeconds } from '../../src/modules/tracking/eta.js';

describe('state machine', () => {
  it('allows exactly the documented moves', () => {
    const legal = STATUSES.flatMap((f) => STATUSES.filter((t) => checkTransition(f, t, 'admin') === 'ok').map((t) => `${f}>${t}`));
    expect(legal.sort()).toEqual([
      'ACCEPTED>CANCELLED', 'ACCEPTED>READY', 'PICKED_UP>DELIVERED', 'PLACED>ACCEPTED',
      'PLACED>CANCELLED', 'READY>CANCELLED', 'READY>PICKED_UP',
    ]);
  });
  it('separates illegal moves from forbidden roles', () => {
    expect(checkTransition('PLACED', 'DELIVERED', 'restaurant')).toBe('illegal');
    expect(checkTransition('PLACED', 'ACCEPTED', 'customer')).toBe('forbidden');
    expect(checkTransition('READY', 'CANCELLED', 'customer')).toBe('forbidden');
  });
});

describe('webhook signature', () => {
  const body = Buffer.from('{"a":1}');
  const check = (header: string | undefined, now = 1000) => verifySignature('s', header, body, now, 300);
  const v1 = sign('s', 1000, body);
  it('checks presence, shape, HMAC and age', () => {
    expect(check(`t=1000,v1=${v1}`)).toBe('ok');
    expect(check(`t=1000,v1=${'0'.repeat(64)},v1=${v1}`)).toBe('ok');
    expect(check(undefined)).toBe('missing');
    expect(check(`v1=${v1}`)).toBe('malformed');
    expect(check(`t=1001,v1=${v1}`)).toBe('mismatch');
    expect(check(`t=1000,v1=${v1}`, 1301)).toBe('stale');
    expect(check(`t=1000,v1=${v1}`, 699)).toBe('stale');
  });
});

const R = { lat: 12.97, lng: 77.59 };
const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 12, min));
const order = (o: Partial<OrderView>) => ({
  id: 'o', status: 'ACCEPTED', rider_id: null, prep_minutes: 15, accepted_at: at(0), ready_at: null, assigned_at: null,
  picked_up_at: null, delivered_at: null, cancelled_at: null, promised_at: at(40),
  restaurant_lat: R.lat, restaurant_lng: R.lng, dropoff_lat: 12.99, dropoff_lng: 77.59, ...o,
}) as OrderView;

describe('eta', () => {
  it('shrinks as the rider approaches and is final when done', () => {
    const o = order({ status: 'PICKED_UP', rider_id: 'r' });
    const far = etaSeconds(o, R)!;
    expect(far).toBeGreaterThan(300);
    expect(far).toBeLessThan(900);
    expect(etaSeconds(o, { lat: 12.985, lng: 77.59 })!).toBeLessThan(far);
    expect(etaSeconds(order({ status: 'DELIVERED' }), null)).toBe(0);
    expect(etaSeconds(order({ status: 'CANCELLED' }), null)).toBeNull();
  });
  it('adds time for an earlier stop on a batched route', () => {
    const o = order({ status: 'PICKED_UP', rider_id: 'r' });
    const drop = { lat: 12.99, lng: 77.59 };
    const route = bestRoute(R, [
      { id: 'o', picked: true, restaurant: R, dropoff: drop },
      { id: 'first', picked: true, restaurant: R, dropoff: { lat: 12.98, lng: 77.592 } },
    ]);
    expect(route.map((s) => s.order_id)).toEqual(['first', 'o']);
    expect(etaSeconds(o, R, route)!).toBeGreaterThan(etaSeconds(o, R)!);
  });
});

describe('delay reasons', () => {
  const facts = { unansweredOffers: 0, riderOnline: null, etaSeconds: 600 };
  const why = (o: Partial<OrderView>, f = {}, min = 60) => classifyDelay(order(o), { ...facts, ...f }, at(min).getTime()).reason;
  it('blames the stage that overran most', () => {
    expect(why({}, {}, 10)).toBe('ON_TIME');
    expect(why({ status: 'PLACED' })).toBe('AWAITING_PAYMENT');
    expect(why({})).toBe('RESTAURANT_SLOW');
    const ready = { status: 'READY' as const, ready_at: at(15) };
    expect(why(ready)).toBe('NO_RIDER_AVAILABLE');
    expect(why(ready, { unansweredOffers: 3 })).toBe('OFFERS_IGNORED');
    const held = { ...ready, rider_id: 'r', assigned_at: at(16) };
    expect(why(held, { riderOnline: true })).toBe('RIDER_SLOW_PICKUP');
    expect(why(held, { riderOnline: false })).toBe('RIDER_OFFLINE');
    expect(why({ ...held, status: 'PICKED_UP', picked_up_at: at(20) }, { riderOnline: true })).toBe('SLOW_DELIVERY');
  });
});

describe('support grounding', () => {
  it('accepts every template for its own status', () => {
    for (const s of STATUSES) {
      const progress = { rider_assigned: true, eta_minutes: 12 };
      const text = templateAnswer(s, progress, { is_late: s === 'PICKED_UP', minutes_late: 7, explanation: 'Slow trip.' });
      expect([s, isGrounded(text, s, [progress, { minutes_late: 7 }])]).toEqual([s, true]);
    }
  });
  it('rejects other statuses and unsupported times', () => {
    expect(isGrounded('It has been delivered.', 'READY', [])).toBe(false);
    expect(isGrounded('Status: PICKED UP', 'READY', [])).toBe(false);
    expect(isGrounded('Arriving in 9 minutes', 'READY', [{ eta_minutes: 12 }])).toBe(false);
    expect(isGrounded('Arriving in about 12 minutes', 'READY', [{ eta_minutes: 12 }])).toBe(true);
    expect(isGrounded('It will be delivered soon.', 'READY', [])).toBe(true);
  });
});
