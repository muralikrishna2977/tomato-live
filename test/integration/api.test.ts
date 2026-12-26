import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sign } from '../../src/modules/payments/signature.js';
import { boot, type Actors, type Harness } from '../helpers.js';

let h: Harness;
let a: Actors;
beforeAll(async () => {
  h = await boot({ worker: false });
  a = await h.actors({ riders: 1, restaurants: 2, customers: 2 });
});
afterAll(() => h.stop());
const get = async (id: string) => (await h.call('GET', `/api/orders/${id}`, a.customers[0]!.token)).body;

describe('auth and validation', () => {
  it('uses one error format everywhere', async () => {
    const cases: [any, number, string][] = [
      [await h.call('GET', `/api/orders/${randomUUID()}`), 401, 'UNAUTHORIZED'],
      [await h.call('GET', `/api/orders/${randomUUID()}`, 'garbage'), 401, 'UNAUTHORIZED'],
      [await h.call('GET', `/api/orders/${randomUUID()}`, a.customers[0]!.token), 404, 'NOT_FOUND'],
      [await h.call('GET', '/api/orders/nope', a.customers[0]!.token), 400, 'VALIDATION_ERROR'],
      [await h.call('GET', '/nope'), 404, 'NOT_FOUND'],
      [await h.place({ ...a, customers: a.riders }), 403, 'FORBIDDEN'],
      [await h.place(a, undefined, { items: [] }), 400, 'VALIDATION_ERROR'],
      [await h.place(a, undefined, { items: [{ name: 'x', quantity: '2' }] }), 400, 'VALIDATION_ERROR'],
      [await h.call('POST', `/api/riders/${a.riders[0]!.id}/location`, a.riders[0]!.token, { lat: 200, lng: 1 }), 400, 'VALIDATION_ERROR'],
      [await h.call('POST', `/api/riders/${a.riders[0]!.id}/location`, a.riders[0]!.token, { lat: null, lng: 1 }), 400, 'VALIDATION_ERROR'],
      [await h.call('POST', `/api/riders/${randomUUID()}/location`, a.riders[0]!.token, { lat: 1, lng: 1 }), 403, 'FORBIDDEN'],
    ];
    for (const [res, status, code] of cases) {
      expect([res.status, res.body.error.code]).toEqual([status, code]);
      expect(Object.keys(res.body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
    }
    const bad = await fetch(`${h.base}/api/auth/login`, { method: 'POST', body: '{oops', headers: { 'content-type': 'application/json' } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBeTruthy();
  });

  it('registers customers only, logs in, and keeps orders private', async () => {
    const email = `c${Date.now()}@example.com`;
    const reg = await h.call('POST', '/api/auth/register', undefined, { name: 'C', email, password: 'long-enough', role: 'admin' });
    expect(reg.status).toBe(201);
    expect(reg.body.user.role).toBe('customer');
    expect((await h.call('POST', '/api/auth/login', undefined, { email, password: 'wrong-one' })).status).toBe(401);
    expect((await h.call('POST', '/api/auth/login', undefined, { email, password: 'long-enough' })).status).toBe(200);
    const o = (await h.place(a)).body;
    expect((await h.call('GET', `/api/orders/${o.id}`, a.customers[1]!.token)).status).toBe(403);
    expect((await h.call('GET', `/api/orders/${o.id}`, a.restaurants[1]!.token)).status).toBe(403);
    expect((await h.call('GET', `/api/orders/${o.id}`, a.riders[0]!.token)).status).toBe(403);
    expect((await h.call('GET', '/api/ops/delays', a.customers[0]!.token)).status).toBe(403);
  });

  it('rate limits login attempts', async () => {
    const codes = await Promise.all(Array.from({ length: 30 }, async () =>
      (await h.call('POST', '/api/auth/login', undefined, { email: 'x@example.com', password: 'nope' })).status));
    expect(codes).toContain(429);
  });
});

describe('order creation', () => {
  it('50 parallel requests with one key create one order', async () => {
    const key = randomUUID();
    const res = await Promise.all(Array.from({ length: 50 }, () => h.place(a, key)));
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(res[0]!.body).toMatchObject({ status: 'PLACED', total: 358 });
  });

  it('needs a key, rejects reuse with another body, and scopes keys per customer', async () => {
    const key = randomUUID();
    expect((await h.place(a, '')).status).toBe(400);
    const first = await h.place(a, key);
    const other = await h.place(a, key, { items: [{ name: 'Paneer Tikka', quantity: 1 }] });
    expect([other.status, other.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    const theirs = await h.place(a, key, {}, a.customers[1]!);
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(first.body.id);
  });

  it('ignores client prices for items on the menu', async () => {
    expect((await h.place(a, undefined, { items: [{ name: 'Veg Biryani', quantity: 1, price: 1 }] })).body.total).toBe(179);
  });
});

describe('payments', () => {
  it('rejects forged, unsigned, tampered and stale webhooks', async () => {
    const o = (await h.place(a)).body;
    const e = h.paid(o);
    const now = Math.floor(Date.now() / 1000);
    expect((await h.webhook(e, { secret: 'wrong' })).status).toBe(401);
    expect((await h.webhook(e, { sig: '' })).status).toBe(401);
    expect((await h.webhook(e, { sig: `t=${now},v1=zz` })).status).toBe(401);
    const good = sign('whsec_aiopen_r2_test', now, JSON.stringify(e));
    expect((await h.webhook({ ...e, id: 'evt_other' }, { sig: `t=${now},v1=${good}` })).status).toBe(401);
    expect((await h.webhook(e, { sig: `t=${now - 10},v1=${good}` })).status).toBe(401);
    const stale = await h.webhook(e, { t: now - 301 });
    expect([stale.status, stale.body.error.code]).toEqual([401, 'SIGNATURE_EXPIRED']);
    expect(await get(o.id)).toMatchObject({ status: 'PLACED', payment_status: 'UNPAID' });
  });

  it('applies one event once, even when delivered 20 times in parallel', async () => {
    const o = (await h.place(a)).body;
    const e = h.paid(o);
    const res = await Promise.all(Array.from({ length: 20 }, () => h.webhook(e)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.filter((r) => !r.body.duplicate)).toHaveLength(1);
    expect(await get(o.id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
    const { rows } = await h.pool.query("SELECT count(*)::int n FROM order_events WHERE order_id = $1 AND type = 'ACCEPTED'", [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('rejects a wrong amount without using up the event id', async () => {
    const o = (await h.place(a)).body;
    const e = h.paid(o, `evt_${randomUUID()}`);
    const wrong = { ...e, data: { ...e.data, amount: 1 } };
    expect((await h.webhook(wrong)).status).toBe(422);
    expect((await get(o.id)).status).toBe('PLACED');
    expect((await h.webhook(e)).body.duplicate).toBe(false);
  });

  it('refunds a payment that arrives after cancellation, and handles unknown orders', async () => {
    const o = (await h.place(a)).body;
    await h.setStatus(o.id, a.customers[0]!, 'CANCELLED');
    expect((await h.webhook(h.paid(o))).status).toBe(200);
    expect(await get(o.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' });
    expect((await h.webhook(h.paid({ id: randomUUID(), total: 5 }))).status).toBe(404);
    expect((await h.webhook(h.paid({ id: 'nope', total: 5 }))).status).toBe(404);
    expect((await h.webhook({ hello: 1 })).status).toBe(400);
  });

  it('the mock provider pays through the real webhook', async () => {
    const o = (await h.place(a)).body;
    expect((await h.call('POST', `/api/payments/mock/${o.id}/pay`, a.customers[0]!.token)).status).toBe(200);
    expect((await get(o.id)).status).toBe('ACCEPTED');
  });
});

describe('order lifecycle', () => {
  it('blocks acceptance until paid, then lets the restaurant confirm once', async () => {
    const [restaurant] = a.restaurants;
    const o = (await h.place(a)).body;
    const early = await h.setStatus(o.id, restaurant!, 'ACCEPTED');
    expect([early.status, early.body.error.code]).toEqual([409, 'PAYMENT_REQUIRED']);
    await h.webhook(h.paid(o));
    expect((await h.setStatus(o.id, restaurant!, 'ACCEPTED')).status).toBe(200);
    expect((await h.setStatus(o.id, restaurant!, 'ACCEPTED')).status).toBe(409);
  });

  it('rejects skipped steps and wrong roles', async () => {
    const [restaurant] = a.restaurants;
    const o = (await h.place(a)).body;
    for (const s of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
      const r = await h.setStatus(o.id, restaurant!, s);
      expect([r.status, r.body.error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
    }
    expect((await h.setStatus(o.id, restaurant!, 'NONSENSE')).status).toBe(400);
    expect((await h.setStatus(o.id, a.restaurants[1]!, 'CANCELLED')).status).toBe(403);
    await h.webhook(h.paid(o));
    expect((await h.setStatus(o.id, a.customers[0]!, 'READY')).status).toBe(403);
    expect((await h.setStatus(o.id, restaurant!, 'READY')).status).toBe(200);
    expect((await h.setStatus(o.id, a.riders[0]!, 'PICKED_UP')).status).toBe(403);
    expect((await h.setStatus(o.id, a.customers[0]!, 'CANCELLED')).status).toBe(403);
    expect((await h.setStatus(o.id, restaurant!, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' });
    expect((await h.setStatus(o.id, restaurant!, 'READY')).status).toBe(409);
  });
});
