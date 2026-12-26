import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { sign } from '../src/modules/payments/signature.js';

export interface Actor { id: string; token: string; capacity?: number }
export interface Actors { riders: Actor[]; restaurants: Actor[]; customers: Actor[] }
export const NEAR = { lat: 12.9716, lng: 77.5946 };
/** A point roughly `km` north of the restaurant. */
export const north = (km: number) => ({ lat: NEAR.lat + km / 111.2, lng: NEAR.lng });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Boots the real app and (optionally) the real worker against a clean database. */
export async function boot({ worker = true } = {}) {
  const dbUrl = new URL(process.env.DATABASE_URL!);
  const admin = new pg.Client(process.env.TEST_ADMIN_URL);
  await admin.connect();
  const name = dbUrl.pathname.slice(1);
  // Creating a database is slow on some machines, so keep it and reset only its contents.
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const { migrate, pool, warmPool } = await import('../src/lib/db.js');
  const { redis, subscriber } = await import('../src/lib/redis.js');
  await redis.flushdb();
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  await warmPool(20);
  const { buildApp } = await import('../src/app.js');
  const { startWorker } = await import('../src/modules/dispatch/worker.js');
  const { dispatchQueue } = await import('../src/modules/dispatch/queue.js');
  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const stopWorker = worker ? startWorker() : null;
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const actors = async (n: Partial<Record<'riders' | 'restaurants' | 'customers' | 'rider_capacity', number>>) =>
    (await call('POST', '/api/eval/actors', undefined, { riders: 0, restaurants: 1, customers: 1, near: NEAR, ...n })).body as Actors;
  const place = (a: Actors, key: string = randomUUID(), extra = {}, customer = a.customers[0]!) =>
    call('POST', '/api/orders', customer.token,
      { restaurant_id: a.restaurants[0]!.id, items: [{ name: 'Veg Biryani', quantity: 2 }], ...extra }, { 'idempotency-key': key });
  const webhook = async (event: unknown, { t = Math.floor(Date.now() / 1000), secret = 'whsec_aiopen_r2_test', sig = undefined as string | undefined } = {}) => {
    const payload = JSON.stringify(event);
    const res = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST', body: payload,
      headers: { 'content-type': 'application/json', 'x-signature': sig ?? `t=${t},v1=${sign(secret, t, payload)}` },
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const paid = (o: { id: string; total: number }, id = `evt_${randomUUID()}`) =>
    ({ id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const setStatus = (id: string, who: Actor, status: string) => call('POST', `/api/orders/${id}/status`, who.token, { status });
  const ping = (r: Actor, p = NEAR) => call('POST', `/api/riders/${r.id}/location`, r.token, p);
  const offers = async (r: Actor) =>
    (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers as { offer_id: string; order_id: string }[];
  const accept = (r: Actor, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
  const accepted = async (a: Actors) => {
    const o = (await place(a)).body;
    await webhook(paid(o));
    return o as { id: string; total: number };
  };
  const ready = async (a: Actors) => {
    const o = await accepted(a);
    await setStatus(o.id, a.restaurants[0]!, 'READY');
    return o;
  };

  return {
    app, base, pool, redis, call, actors, place, webhook, paid, setStatus, ping, offers, accept, accepted, ready,
    async stop() {
      await app.close();
      await stopWorker?.();
      await dispatchQueue.close();
      redis.disconnect();
      subscriber.disconnect();
      await pool.end();
    },
  };
}
export type Harness = Awaited<ReturnType<typeof boot>>;
