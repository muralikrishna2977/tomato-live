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

describe('races', () => {
  it('50 parallel dispatches of one order create one live offer', async () => {
    const a = await h.actors({ riders: 10 });
    await Promise.all(a.riders.map((r, i) => h.ping(r, north(0.1 * i))));
    const o = await h.ready(a);
    await Promise.all(Array.from({ length: 50 }, () => service.dispatchOrder(o.id)));
    const { rows } = await h.pool.query("SELECT count(*)::int n FROM offers WHERE order_id = $1", [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('a rider with capacity 2 never holds more than 2 of 10 ready orders', async () => {
    const a = await h.actors({ riders: 1 });
    const r = a.riders[0]!;
    const orders = await Promise.all(Array.from({ length: 10 }, () => h.ready(a)));
    await h.ping(r);
    const end = Date.now() + 2500;
    while (Date.now() < end) {
      const live = await h.offers(r);
      expect(live.length).toBeLessThanOrEqual(2);
      await Promise.all(live.flatMap((o) => [h.accept(r, o.offer_id), h.accept(r, o.offer_id)]));
      await noOversell();
      await sleep(50);
    }
    const held = await h.pool.query('SELECT count(*)::int n FROM orders WHERE rider_id = $1 AND id = ANY($2)', [r.id, orders.map((o) => o.id)]);
    expect(held.rows[0].n).toBe(2);
  });

  it('serves the oldest order first when demand exceeds supply, and reuses freed slots', async () => {
    const a = await h.actors({ riders: 1, rider_capacity: 1 });
    const r = a.riders[0]!;
    const first = await h.ready(a);
    await sleep(20);
    const second = await h.ready(a);
    await h.ping(r);
    const o1 = await firstOffer(r);
    expect(o1.order_id).toBe(first.id);
    await h.accept(r, o1.offer_id);
    await h.setStatus(first.id, r, 'PICKED_UP');
    expect(await h.offers(r)).toEqual([]);
    await h.ping(r);
    await h.setStatus(first.id, r, 'DELIVERED');
    await firstOffer(r, second.id);
  });

  it('accept racing expiry has one outcome', async () => {
    const a = await h.actors({ riders: 12, rider_capacity: 1 });
    await Promise.all(a.riders.map((r) => h.ping(r)));
    const orders = await Promise.all(Array.from({ length: 6 }, () => h.ready(a)));
    const ids = orders.map((o) => o.id);
    const live = await until(async () => {
      const { rows } = await h.pool.query("SELECT id, rider_id, expires_at FROM offers WHERE order_id = ANY($1) AND status = 'PENDING'", [ids]);
      return rows.length === 6 && rows;
    }, 'six offers');
    await Promise.all(live.flatMap((o) => {
      const r = a.riders.find((x) => x.id === o.rider_id)!;
      const wait = new Date(o.expires_at).getTime() - Date.now();
      return [sleep(wait - 5).then(() => h.accept(r, o.id)), sleep(wait).then(() => service.expireOffer(o.id)), sleep(wait + 2).then(() => h.accept(r, o.id))];
    }));
    const { rows } = await h.pool.query("SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1");
    expect(rows).toEqual([]);
    await noOversell();
  });

  it('accept racing cancel leaves no rider holding a cancelled order', async () => {
    const a = await h.actors({ riders: 8, rider_capacity: 1 });
    await Promise.all(a.riders.map((r) => h.ping(r)));
    const orders = await Promise.all(Array.from({ length: 8 }, () => h.ready(a)));
    await Promise.all(orders.map(async (o) => {
      const offer = await until(async () => (await h.pool.query("SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'", [o.id])).rows[0], 'offer');
      const r = a.riders.find((x) => x.id === offer.rider_id)!;
      const [acc, can] = await Promise.all([h.accept(r, offer.id), h.setStatus(o.id, a.restaurants[0]!, 'CANCELLED')]);
      expect([200, 409]).toContain(acc.status);
      expect(can.status).toBe(200);
    }));
    const { rows } = await h.pool.query(
      `SELECT r.active_count, r.reserved_count, f.status AS offer, o.status AS order_status, o.id = ANY($2) AS from_this_test
       FROM riders r LEFT JOIN offers f ON f.rider_id = r.id LEFT JOIN orders o ON o.id = f.order_id
       WHERE r.id = ANY($1) AND r.active_count + r.reserved_count > 0`, [a.riders.map((r) => r.id), orders.map((o) => o.id)]);
    expect(rows).toEqual([]);
  });

  it('the database refuses a second winner even if the application misbehaves', async () => {
    const a = await h.actors({ riders: 2 });
    const o = await h.ready(a);
    const insert = (r: Actor) => h.pool.query(
      "INSERT INTO offers (order_id, rider_id, status, distance_m, expires_at) VALUES ($1, $2, 'ACCEPTED', 1, now())", [o.id, r.id]);
    await insert(a.riders[0]!);
    await expect(insert(a.riders[1]!)).rejects.toThrow(/one_accepted_offer_per_order/);
    await expect(h.pool.query('UPDATE riders SET active_count = 3 WHERE id = $1', [a.riders[0]!.id])).rejects.toThrow(/rider_within_capacity/);
  });
});
