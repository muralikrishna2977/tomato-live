import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, until, type Actor, type Harness } from '../helpers.js';

let h: Harness;
beforeAll(async () => { h = await boot(); });
afterAll(() => h.stop());

it('seeds demo logins once, without admin rights, that can complete an order', async () => {
  const { DEMO, DEMO_PASSWORD, seedDemo } = await import('../../src/modules/eval/demo.js');
  await Promise.all([seedDemo(), seedDemo()]);
  await seedDemo();
  expect((await h.pool.query('SELECT count(*)::int AS n FROM menu_items')).rows[0].n).toBe(3);

  const login = async (role: string): Promise<Actor> => {
    const { email } = DEMO.find((d) => d.role === role)!;
    const res = await h.call('POST', '/api/auth/login', undefined, { email, password: DEMO_PASSWORD });
    expect([res.status, res.body.user.role]).toEqual([200, role]);
    expect((await h.call('GET', '/api/ops/delays', res.body.token)).status).toBe(403);
    return { id: res.body.user.id, token: res.body.token };
  };
  const [customer, restaurant, rider] = [await login('customer'), await login('restaurant'), await login('rider')];

  const o = await h.call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Veg Biryani', quantity: 1 }] }, { 'idempotency-key': randomUUID() });
  expect([o.status, o.body.total]).toEqual([201, 179]);
  expect((await h.call('POST', `/api/payments/mock/${o.body.id}/pay`, customer.token)).status).toBe(200);
  await h.ping(rider, { lat: 12.2958, lng: 76.6394 });
  expect((await h.setStatus(o.body.id, restaurant, 'READY')).status).toBe(200);
  const offer = await until(async () => (await h.offers(rider))[0], 'offer');
  expect((await h.accept(rider, offer.offer_id)).status).toBe(200);
  expect((await h.setStatus(o.body.id, rider, 'PICKED_UP')).status).toBe(200);
  expect((await h.setStatus(o.body.id, rider, 'DELIVERED')).status).toBe(200);
});

it('leaves an account alone if its email is already taken', async () => {
  const { DEMO, seedDemo } = await import('../../src/modules/eval/demo.js');
  await h.pool.query('TRUNCATE users CASCADE');
  await h.call('POST', '/api/auth/register', undefined, { name: 'X', email: DEMO[1]!.email, password: 'someone-else' });
  await seedDemo();
  expect((await h.pool.query('SELECT role FROM users WHERE email = $1', [DEMO[1]!.email])).rows).toEqual([{ role: 'customer' }]);
});
