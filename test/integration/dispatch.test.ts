import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { boot, NEAR, north, sleep, until, type Actor, type Harness } from '../helpers.js';

let h: Harness;
let service: typeof import('../../src/modules/dispatch/service.js');
beforeAll(async () => {
  h = await boot();
  service = await import('../../src/modules/dispatch/service.js');
});
afterAll(() => h.stop());
beforeEach(async () => {
  // Start each test with no riders online and no orders waiting.
  await h.redis.del('riders:geo', 'riders:seen');
  await h.pool.query("UPDATE orders SET dispatch_since = now() - interval '1 day' WHERE status = 'READY'");
  await h.pool.query("UPDATE offers SET status = 'WITHDRAWN' WHERE status = 'PENDING'");
});

const firstOffer = (r: Actor, orderId?: string, ms?: number) =>
  until(async () => (await h.offers(r)).find((o) => !orderId || o.order_id === orderId), 'an offer', ms);
const noOversell = async () => {
  const { rows } = await h.pool.query(
    `SELECT r.id FROM riders r LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.id HAVING count(o.id) > r.capacity OR count(o.id) <> r.active_count`);
  expect(rows).toEqual([]);
};

describe('offers', () => {
  it('goes to the nearest online rider, in the documented shape', async () => {
    const a = await h.actors({ riders: 3 });
    await h.ping(a.riders[0]!, north(3));
    await h.ping(a.riders[1]!, north(0.5));
    await h.ping(a.riders[2]!, north(1.5));
    const o = await h.ready(a);
    const offer = await firstOffer(a.riders[1]!, o.id);
    expect(Object.keys(offer).sort()).toEqual(['offer_id', 'order_id']);
    expect(await h.offers(a.riders[0]!)).toEqual([]);
    expect(await h.offers(a.riders[2]!)).toEqual([]);

    expect((await h.accept(a.riders[1]!, offer.offer_id)).status).toBe(200);
    expect((await h.accept(a.riders[1]!, offer.offer_id)).status).toBe(200); // retry is safe
    const got = (await h.call('GET', `/api/orders/${o.id}`, a.customers[0]!.token)).body;
    expect(got).toMatchObject({ status: 'READY', dispatch_state: 'ASSIGNED', rider_id: a.riders[1]!.id });
    await noOversell();
  });

  it('refuses a late accept and moves the order to the next rider', async () => {
    const a = await h.actors({ riders: 2 });
    await h.ping(a.riders[0]!, north(0.2));
    await h.ping(a.riders[1]!, north(1));
    const o = await h.ready(a);
    const late = await firstOffer(a.riders[0]!, o.id);
    const next = await firstOffer(a.riders[1]!, o.id);
    const res = await h.accept(a.riders[0]!, late.offer_id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    expect((await h.accept(a.riders[1]!, next.offer_id)).status).toBe(200);
    await noOversell();
  });

  it('moves on at once when a rider declines', async () => {
    const a = await h.actors({ riders: 2 });
    await h.ping(a.riders[0]!, north(0.2));
    await h.ping(a.riders[1]!, north(1));
    const o = await h.ready(a);
    const { offer_id } = await firstOffer(a.riders[0]!, o.id);
    expect((await h.call('POST', `/api/riders/${a.riders[0]!.id}/offers/${offer_id}/reject`, a.riders[0]!.token)).status).toBe(200);
    await firstOffer(a.riders[1]!, o.id, 1200);
  });

  it('never offers to a rider who has gone silent', async () => {
    const a = await h.actors({ riders: 2 });
    await h.ping(a.riders[0]!, north(0.1));
    await sleep(4200);
    await h.ping(a.riders[1]!, north(2));
    const o = await h.ready(a);
    await firstOffer(a.riders[1]!, o.id);
    expect(await h.offers(a.riders[0]!)).toEqual([]);
    expect((await h.call('GET', `/api/riders/${a.riders[0]!.id}`, a.riders[0]!.token)).body.online).toBe(false);
  });

  it('hides offers from other riders', async () => {
    const a = await h.actors({ riders: 2 });
    await h.ping(a.riders[0]!);
    await h.ready(a);
    const { offer_id } = await firstOffer(a.riders[0]!);
    expect((await h.accept(a.riders[1]!, offer_id)).status).toBe(404);
    expect((await h.call('GET', `/api/riders/${a.riders[0]!.id}/offers`, a.riders[1]!.token)).status).toBe(403);
  });
});

describe('batching', () => {
  it('prefers a slightly farther rider already collecting from the same restaurant', async () => {
    const a = await h.actors({ riders: 2 });
    const [holder, other] = a.riders as [Actor, Actor];
    const dropoff = north(-1);
    const make = async () => {
      const o = (await h.place(a, undefined, { dropoff })).body;
      await h.webhook(h.paid(o));
      await h.setStatus(o.id, a.restaurants[0]!, 'READY');
      return o;
    };
    await h.ping(holder, north(0.4));
    const one = await make();
    await h.accept(holder, (await firstOffer(holder, one.id)).offer_id);
    await h.ping(other, north(0.2));
    const two = await make();
    await h.accept(holder, (await firstOffer(holder, two.id)).offer_id);
    const route = (await h.call('GET', `/api/riders/${holder.id}/route`, holder.token)).body;
    expect(route.batched).toBe(true);
    expect(route.stops.map((s: any) => s.type)).toEqual(['pickup', 'pickup', 'dropoff', 'dropoff']);
  });
});

it('stops searching for a rider once an order has stalled', async () => {
  const a = await h.actors({ riders: 1 });
  const o = await h.ready(a);
  await h.pool.query("UPDATE orders SET dispatch_since = now() - interval '1 day' WHERE id = $1", [o.id]);
  await h.ping(a.riders[0]!);
  expect(await service.dispatchOrder(o.id)).toBe('skipped');
  expect((await h.call('GET', `/api/orders/${o.id}`, a.customers[0]!.token)).body.dispatch_state).toBe('STALLED');
});

it('an admin can release an order from its rider', async () => {
  const { app } = h;
  const token = (app as any).jwt.sign({ sub: '00000000-0000-4000-8000-000000000000', role: 'admin' });
  const a = await h.actors({ riders: 1 });
  await h.ping(a.riders[0]!, NEAR);
  const o = await h.ready(a);
  await h.accept(a.riders[0]!, (await firstOffer(a.riders[0]!, o.id)).offer_id);
  const res = await h.call('POST', `/api/ops/orders/${o.id}/release`, token);
  expect(res.status).toBe(200);
  expect(res.body.rider_id).toBeNull();
  await noOversell();
});
