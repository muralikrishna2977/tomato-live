import { Type } from '@sinclair/typebox';
import { config } from '../../config.js';
import { requireAuthOrQueryToken } from '../../lib/auth.js';
import { orderChannel, riderChannel } from '../../lib/redis.js';
import { bearer, ErrorBody, IdParams, type App } from '../../lib/http.js';
import { activeOrders, bestRoute, type ActiveOrder } from '../dispatch/route.js';
import { assertCanView, dispatchState, findOrder, presentOrder, type OrderView } from '../orders/repo.js';
import { isTerminal } from '../orders/state.js';
import { getLocation, type RiderLocation } from '../riders/locations.js';
import { etaSeconds } from './eta.js';
import { listen } from './hub.js';

const open = new Set<() => void>();
export const closeAllStreams = () => open.forEach((close) => close());

export function trackingRoutes(app: App) {
  app.get('/api/orders/:id/track', {
    onRequest: requireAuthOrQueryToken(app as never),
    schema: {
      tags: ['Tracking'], security: bearer, summary: 'Live order tracking (Server-Sent Events)',
      description: [
        'Events: `snapshot` (full order, sent on every connect), `status`, `location`, `eta`.',
        'Every event is JSON with `order_id` and `status`. The stream closes after DELIVERED or CANCELLED.',
        'Browsers can pass the token as `?token=` because EventSource cannot set headers.',
      ].join(' '),
      params: IdParams, querystring: Type.Object({ token: Type.Optional(Type.String()) }),
      response: { 200: { type: 'string', description: 'text/event-stream' }, 401: ErrorBody, 403: ErrorBody, 404: ErrorBody },
    },
  }, async (req, reply) => {
    const id = req.params.id;
    await assertCanView(await findOrder(id), req.user);

    let order: OrderView;
    let location: RiderLocation | null = null;
    let held: ActiveOrder[] = [];
    let closed = false;
    let stopOrder = () => {};
    let stopRider = () => {};
    let watching: string | null = null;
    let heartbeat: NodeJS.Timeout | undefined;
    const res = reply.raw;

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      stopOrder();
      stopRider();
      open.delete(close);
      if (res.headersSent) res.end();
    };
    const send = (event: string, data: object, seq?: number) => {
      if (closed) return;
      // Drop viewers that stop reading rather than buffering for them without limit.
      if (res.writableLength > 1_000_000) return close();
      res.write(`${seq ? `id: ${seq}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Messages are handled one at a time and in order, starting after the snapshot.
    let release!: () => void;
    let chain: Promise<void> = new Promise((r) => { release = r; });
    const enqueue = (fn: () => Promise<void> | void) => {
      chain = chain.then(() => (closed ? undefined : fn())).catch((err) => {
        req.log.error({ err }, 'tracking stream failed');
        close();
      });
    };

    const watchRider = async (riderId: string | null) => {
      if (riderId === watching) return;
      stopRider();
      stopRider = () => {};
      watching = riderId;
      location = null;
      if (!riderId) return;
      const stop = await listen(riderChannel(riderId), (m) => enqueue(() => onRider(m)));
      if (closed) return stop();
      stopRider = stop;
    };
    const load = async () => {
      order = await findOrder(id);
      await watchRider(isTerminal(order.status) ? null : order.rider_id);
      if (watching) [location, held] = await Promise.all([getLocation(watching), activeOrders(watching)]);
      else held = [];
    };
    const eta = () => {
      const seconds = etaSeconds(order, location, held.length > 1 ? bestRoute(location, held) : []);
      return { eta_seconds: seconds, eta_at: seconds === null ? null : new Date(Date.now() + seconds * 1000).toISOString() };
    };
    const base = () => ({ order_id: id, status: order.status });

    const onRider = async (m: { kind: string; lat: number; lng: number; ts: number; rider_id: string }) => {
      if (m.kind === 'route') {
        await load();
        send('eta', { ...base(), ...eta() });
        return;
      }
      if (m.rider_id !== watching) return;
      location = { lat: m.lat, lng: m.lng, updated_at: new Date(m.ts).toISOString(), online: true };
      const e = eta();
      send('location', { ...base(), rider_id: m.rider_id, lat: m.lat, lng: m.lng, updated_at: location.updated_at, ...e });
      send('eta', { ...base(), ...e });
    };
    let lastSeq = 0;
    const onOrder = async (m: { seq: number; status: OrderView['status'] }) => {
      if (m.seq <= lastSeq) return; // already part of the snapshot or a newer event
      lastSeq = m.seq;
      await load();
      send('status', {
        ...base(), status: m.status, dispatch_state: dispatchState(order), rider_id: order.rider_id,
        at: new Date().toISOString(),
      }, m.seq);
      if (isTerminal(m.status)) return close();
      send('eta', { ...base(), ...eta() });
    };

    res.on('close', close);
    open.add(close);
    try {
      // Subscribe before reading, so a change between the two is queued and not lost.
      const stop = await listen(orderChannel(id), (m) => enqueue(() => onOrder(m)));
      if (closed) stop(); else stopOrder = stop;
      await load();
    } catch (err) {
      close();
      throw err;
    }
    const snapshot = await presentOrder(order!);
    lastSeq = order!.last_event_id;

    reply.hijack();
    if (closed) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    send('snapshot', { order_id: id, ...snapshot, ...eta() }, lastSeq);
    if (isTerminal(order!.status)) return close();
    heartbeat = setInterval(() => { if (!closed) res.write(': heartbeat\n\n'); }, config.heartbeatMs);
    release();
  });
}
