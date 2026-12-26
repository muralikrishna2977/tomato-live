import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, north, until, type Actor, type Harness } from '../helpers.js';

let h: Harness;
let model: Server;
let reply: (body: any) => any;
const config = async () => (await import('../../src/config.js')).config;
beforeAll(async () => {
  h = await boot();
  model = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      const message = reply(JSON.parse(raw));
      res.statusCode = message ? 200 : 500;
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => model.once('listening', r));
  (await config()).openrouterUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
});
afterAll(async () => { model.close(); await h.stop(); });

interface Event { event: string; data: any }
function track(orderId: string, who: Actor, viaQuery = false) {
  const events: Event[] = [];
  const ctl = new AbortController();
  const done = (async () => {
    const res = await fetch(`${h.base}/api/orders/${orderId}/track${viaQuery ? `?token=${who.token}` : ''}`,
      { signal: ctl.signal, headers: viaQuery ? {} : { authorization: `Bearer ${who.token}` } });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    let buf = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body!) {
      buf += dec.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const block = buf.slice(0, i);
        const event = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        if (event && data) events.push({ event, data: JSON.parse(data) });
      }
    }
  })();
  return { events, done, stop: () => { ctl.abort(); return done.catch(() => {}); } };
}
const wait = (t: { events: Event[] }, f: (e: Event) => boolean, what: string) => until(async () => t.events.find(f), what);

it('streams status, location and a falling ETA, then closes on delivery', async () => {
  const a = await h.actors({ riders: 1 });
  const [rider] = a.riders as [Actor];
  const o = (await h.place(a, undefined, { dropoff: north(-3) })).body;
  const t = track(o.id, a.customers[0]!);
  const q = track(o.id, a.customers[0]!, true);
  await wait(t, (e) => e.event === 'snapshot' && e.data.status === 'PLACED', 'snapshot');
  await wait(q, (e) => e.event === 'snapshot', 'snapshot by query token');
  await q.stop();

  await h.webhook(h.paid(o));
  await wait(t, (e) => e.event === 'status' && e.data.status === 'ACCEPTED', 'ACCEPTED');
  await h.ping(rider, north(1));
  await h.setStatus(o.id, a.restaurants[0]!, 'READY');
  const offer = await until(async () => (await h.offers(rider))[0], 'offer');
  await h.accept(rider, offer.offer_id);
  await wait(t, (e) => e.event === 'status' && e.data.dispatch_state === 'ASSIGNED', 'ASSIGNED');

  const etas: number[] = [];
  const move = async (km: number) => {
    const p = north(km);
    await h.ping(rider, p);
    const e = await wait(t, (x) => x.event === 'location' && Math.abs(x.data.lat - p.lat) < 1e-9, `location ${km}`);
    etas.push(e.data.eta_seconds);
  };
  await move(0.8);
  await move(0.1);
  await h.setStatus(o.id, rider, 'PICKED_UP');
  await wait(t, (e) => e.event === 'status' && e.data.status === 'PICKED_UP', 'PICKED_UP');
  await move(-1);
  await move(-2.9);
  expect(etas).toEqual([...etas].sort((x, y) => y - x));
  expect(etas[0]).toBeGreaterThan(600);
  expect(etas.at(-1)).toBeLessThan(60);

  await h.setStatus(o.id, rider, 'DELIVERED');
  await t.done; // the server ends the stream
  expect(t.events.at(-1)).toMatchObject({ event: 'status', data: { status: 'DELIVERED' } });
  const order: string[] = t.events.filter((e) => e.event === 'status').map((e) => e.data.status);
  expect([...new Set(order)]).toEqual(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
  expect((await h.call('GET', `/api/orders/${o.id}`, a.customers[0]!.token)).body.rider.location).toBeNull();
});

it('refuses to stream to strangers', async () => {
  const a = await h.actors({ customers: 2 });
  const o = (await h.place(a)).body;
  expect((await h.call('GET', `/api/orders/${o.id}/track`, a.customers[1]!.token)).status).toBe(403);
  expect((await h.call('GET', `/api/orders/${o.id}/track`)).status).toBe(401);
});

it('answers support questions from real data without a model', async () => {
  const a = await h.actors({ customers: 2 });
  const o = await h.accepted(a);
  const ask = (body: object, who = a.customers[0]!) => h.call('POST', '/api/support/ask', who.token, body);
  const where = (await ask({ question: 'Where is my order?' })).body;
  expect(where).toMatchObject({ order_id: o.id, status: 'ACCEPTED', source: 'template' });
  expect(where.answer).toMatch(/preparing/);
  expect((await ask({ question: 'why is it late?', order_id: o.id })).body).toMatchObject({ delay_reason: 'ON_TIME', delay: { is_late: false } });
  expect((await ask({ question: 'where?', order_id: o.id }, a.customers[1]!)).status).toBe(403);
  expect((await ask({ question: `where is ${o.id}` }, a.customers[1]!)).status).toBe(403);
  expect((await ask({ question: 'where?' }, a.customers[1]!)).status).toBe(404);

  await h.pool.query("UPDATE orders SET accepted_at = now() - interval '2 hours', promised_at = now() - interval '1 hour' WHERE id = $1", [o.id]);
  const late = (await ask({ question: 'Why is it late?', order_id: o.id })).body;
  expect(late).toMatchObject({ delay_reason: 'RESTAURANT_SLOW', delay: { is_late: true } });
  expect(late.answer).toMatch(/late/);
});

it('replaces invented model answers and keeps grounded ones', async () => {
  const c = await config();
  c.openrouterKey = 'test';
  try {
    const a = await h.actors({});
    const o = await h.accepted(a);
    const ask = async () => (await h.call('POST', '/api/support/ask', a.customers[0]!.token, { question: 'Where is my order?', order_id: o.id })).body;
    const say = (content: string) => (body: any) => body.messages.some((m: any) => m.role === 'tool')
      ? { role: 'assistant', content }
      : { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_delivery_progress', arguments: '{}' } }] };

    for (const lie of ['It was delivered already.', 'Your order is out for delivery!', 'It will arrive in 3 minutes.', 'Your order was cancelled.']) {
      reply = say(lie);
      expect(await ask()).toMatchObject({ source: 'template', status: 'ACCEPTED' });
    }
    reply = () => ({ role: 'assistant', content: 'The restaurant is preparing your food.' }); // never used a tool
    expect((await ask()).source).toBe('template');
    reply = () => null;
    expect((await ask()).source).toBe('template');
    reply = say('The restaurant is preparing your food.');
    expect(await ask()).toMatchObject({ source: 'model', answer: 'The restaurant is preparing your food.' });
  } finally {
    c.openrouterKey = undefined;
  }
});
