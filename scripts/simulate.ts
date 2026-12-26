/**
 * Load simulator. Drives the public API exactly as real clients would, and checks the
 * two dispatch guarantees from the outside: one rider per order, and no rider over capacity.
 *
 *   npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100 --seconds 30
 *
 * Exits with code 1 on any violation or unfinished order.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '30' }, // orders arrive evenly over this period
    capacity: { type: 'string', default: '2' },
    ignore: { type: 'string', default: '0.02' }, // share of offers a rider ignores, to exercise the 30 s timeout
    trackers: { type: 'string', default: '10' }, // customers watching their order over SSE
  },
});
const url = v.url!.replace(/\/$/, '');
const [ORDERS, RIDERS, SECONDS, CAPACITY, IGNORE, TRACKERS] =
  [v.orders, v.riders, v.seconds, v.capacity, v.ignore, v.trackers].map(Number) as [number, number, number, number, number, number];
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 12.9716, lng: 77.5946 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Actor { id: string; token: string }
interface Point { lat: number; lng: number }
const violations: string[] = [];
const errors = new Map<string, number>();
const note = (k: string) => errors.set(k, (errors.get(k) ?? 0) + 1);

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  try {
    const res = await fetch(url + path, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const data = (await res.json()) as any;
    if (res.status >= 400 && res.status !== 409) note(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} ${res.status} ${data?.error?.code}`);
    return { status: res.status, data };
  } catch (e) {
    note(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} ${(e as Error).name}`);
    return { status: 0, data: null };
  }
}

const winners = new Map<string, string>(); // order -> rider whose accept returned 200
const readyAt = new Map<string, number>();
const latency: number[] = [];
const seenOffers = new Set<string>();
const delivered = new Set<string>();
const orders: { id: string; customer: Actor; dropoff: Point }[] = [];
const byId = new Map<string, (typeof orders)[number]>();
let pings = 0;
let running = true;

async function rider(r: Actor, index: number) {
  const angle = index * 2.4;
  const d = 0.002 + (index / RIDERS) * 0.025;
  let at: Point = { lat: near.lat + d * Math.cos(angle), lng: near.lng + d * Math.sin(angle) };
  const held = new Set<string>();
  const ping = async () => { pings++; await call('POST', `/api/riders/${r.id}/location`, r.token, at); };
  await ping();

  const deliver = async (orderId: string) => {
    const to = byId.get(orderId)?.dropoff ?? near;
    await sleep(1500);
    at = { ...near };
    await call('POST', `/api/orders/${orderId}/status`, r.token, { status: 'PICKED_UP' });
    for (let step = 1; step <= 4; step++) {
      await sleep(1000);
      at = { lat: near.lat + ((to.lat - near.lat) * step) / 4, lng: near.lng + ((to.lng - near.lng) * step) / 4 };
    }
    held.delete(orderId); // the slot is free from the moment the server processes this call
    const res = await call('POST', `/api/orders/${orderId}/status`, r.token, { status: 'DELIVERED' });
    if (res.status === 200) delivered.add(orderId);
  };

  const pinger = (async () => { while (running) { await sleep(5000); await ping(); } })();
  while (running) {
    const res = await call('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of (res.data?.offers ?? []) as { offer_id: string; order_id: string }[]) {
      if (seenOffers.has(o.offer_id)) continue;
      seenOffers.add(o.offer_id);
      const ready = readyAt.get(o.order_id);
      if (ready) { latency.push(Date.now() - ready); readyAt.delete(o.order_id); }
      if (Math.random() < IGNORE) continue;
      // Two accepts at once, as from a double tap.
      const taps = await Promise.all([0, 1].map(() => call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token)));
      if (!taps.some((t) => t.status === 200)) continue;
      const other = winners.get(o.order_id);
      if (other && other !== r.id) violations.push(`order ${o.order_id} accepted by ${other} and ${r.id}`);
      winners.set(o.order_id, r.id);
      held.add(o.order_id);
      if (held.size > CAPACITY) violations.push(`rider ${r.id} holds ${held.size} orders`);
      void deliver(o.order_id);
    }
    await sleep(700 + Math.random() * 300);
  }
  await pinger;
}

async function placeOrder(i: number, customer: Actor, restaurant: Actor) {
  const angle = i * 1.7;
  const dropoff = { lat: near.lat + 0.015 * Math.cos(angle), lng: near.lng + 0.015 * Math.sin(angle) };
  const headers = { 'idempotency-key': randomUUID() };
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Margherita Pizza', quantity: 1 }], dropoff };
  const [a, b] = await Promise.all([0, 1].map(() => call('POST', '/api/orders', customer.token, body, headers)));
  const o = a!.data;
  if (!o?.id) return;
  if (b!.data?.id && b!.data.id !== o.id) violations.push(`duplicate order for one idempotency key: ${o.id}, ${b!.data.id}`);
  const order = { id: o.id as string, customer, dropoff };
  orders.push(order);
  byId.set(o.id, order);
  if (i < TRACKERS) void track(order);

  const payload = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  await call('POST', '/api/payments/webhook', undefined, payload, { 'x-signature': `t=${t},v1=${v1}` });
  await call('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  readyAt.set(o.id, Date.now());
  await call('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'READY' });
}

const streams = { opened: 0, finished: 0, locations: 0 };
async function track(o: { id: string; customer: Actor }) {
  try {
    const res = await fetch(`${url}/api/orders/${o.id}/track`, { headers: { authorization: `Bearer ${o.customer.token}` } });
    if (res.status !== 200) return note(`track ${res.status}`);
    streams.opened++;
    let text = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body!) text += dec.decode(chunk, { stream: true });
    streams.locations += text.split('event: location').length - 1;
    if (/"status":"DELIVERED"/.test(text)) streams.finished++;
  } catch (e) { note(`track ${(e as Error).name}`); }
}

const pct = (p: number) => {
  const s = [...latency].sort((a, b) => a - b);
  return s.length ? `${s[Math.min(s.length - 1, Math.floor(s.length * p))]} ms` : 'n/a';
};

const made = await call('POST', '/api/eval/actors', undefined,
  { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: CAPACITY });
if (made.status !== 200) { console.error('Could not create actors. Is EVAL_HOOKS_ENABLED=true?', made); process.exit(1); }
const { riders, restaurants, customers } = made.data as Record<string, Actor[]>;
console.log(`${ORDERS} orders over ${SECONDS}s, ${RIDERS} riders, against ${url}`);

const started = Date.now();
const riderLoops = riders!.map((r, i) => rider(r, i));
await sleep(1000);
const placing: Promise<void>[] = [];
for (let i = 0; i < ORDERS; i++) {
  placing.push(placeOrder(i, customers![i % customers!.length]!, restaurants![i % restaurants!.length]!));
  await sleep((SECONDS * 1000) / ORDERS);
}
await Promise.all(placing);
// Leaves room for an ignored offer to time out and be taken by the next rider.
const deadline = Date.now() + 75_000;
while (delivered.size < orders.length && Date.now() < deadline) await sleep(250);
running = false;
await Promise.all(riderLoops);
await sleep(500);

// Compare what riders were told with what the server recorded.
for (let i = 0; i < orders.length; i += 25) {
  await Promise.all(orders.slice(i, i + 25).map(async (o) => {
    const { data } = await call('GET', `/api/orders/${o.id}`, o.customer.token);
    if (winners.has(o.id) && data?.rider_id !== winners.get(o.id)) violations.push(`order ${o.id}: server says ${data?.rider_id}, rider ${winners.get(o.id)} was told yes`);
  }));
}

const complete = orders.length === ORDERS && delivered.size === ORDERS;
console.log({
  seconds: Math.round((Date.now() - started) / 1000), created: orders.length, assigned: winners.size, delivered: delivered.size,
  offers: seenOffers.size, pings, ready_to_offer_seen: { p50: pct(0.5), p95: pct(0.95), max: pct(1) },
  streams, unexpected_errors: Object.fromEntries(errors), violations: violations.length,
});
violations.slice(0, 20).forEach((x) => console.error('VIOLATION:', x));
console.log(violations.length || !complete ? 'FAIL' : 'PASS: no double assignment, no rider over capacity');
process.exit(violations.length || !complete ? 1 : 0);
