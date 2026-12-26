import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { config } from '../../config.js';
import { requireAuth } from '../../lib/auth.js';
import { tx } from '../../lib/db.js';
import { ApiError, conflict, forbidden } from '../../lib/errors.js';
import { bearer, IdParams, responses, type App } from '../../lib/http.js';
import { addEvent, findOrder, lockOrder, publishOrder } from '../orders/repo.js';
import { sign, verifySignature } from './signature.js';

const PaymentEvent = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  type: Type.String({ minLength: 1, maxLength: 100 }),
  data: Type.Object({ order_id: Type.String(), amount: Type.Number() }),
});
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function processPayment(event: Static<typeof PaymentEvent>) {
  const orderId = event.data.order_id;
  if (!UUID.test(orderId)) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  const cents = Math.round(event.data.amount * 100);

  const result = await tx(async (c) => {
    // Recorded in the same transaction as the order change: both happen, or neither does.
    const { rowCount } = await c.query(
      'INSERT INTO payment_events (id, type, order_id, amount_cents) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [event.id, event.type, orderId, Number.isSafeInteger(cents) && Math.abs(cents) < 2 ** 31 ? cents : null]);
    if (!rowCount) return { duplicate: true, seq: 0 };
    const order = await lockOrder(c, orderId);
    if (event.type !== 'payment.succeeded') return { duplicate: false, seq: 0 };
    if (cents !== order.total_cents) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match the order total');
    }
    if (order.payment_status !== 'UNPAID') return { duplicate: false, seq: 0 };
    if (order.status === 'CANCELLED') {
      await c.query("UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1", [orderId]);
      await addEvent(c, orderId, 'REFUND_PENDING', { sub: null, role: 'payment' }, { event_id: event.id });
      return { duplicate: false, seq: 0 };
    }
    // The delivery promise starts when the order is paid, not when it was placed.
    await c.query(
      `UPDATE orders SET status = 'ACCEPTED', payment_status = 'PAID', accepted_at = now(),
         promised_at = promised_at + (now() - placed_at) WHERE id = $1`, [orderId]);
    return { duplicate: false, seq: await addEvent(c, orderId, 'ACCEPTED', { sub: null, role: 'payment' }, { event_id: event.id }) };
  });
  if (result.seq) await publishOrder(orderId, result.seq, 'ACCEPTED');
  return result;
}

export function paymentRoutes(app: App) {
  app.register(async (scope) => {
    // The signature covers the exact bytes sent, so this scope keeps the body unparsed.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post('/api/payments/webhook', {
      validatorCompiler: () => () => true,
      schema: {
        tags: ['Payments'], summary: 'Payment provider webhook',
        description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Events older than 5 minutes are rejected; a repeated event id is acknowledged and changes nothing.',
        headers: Type.Object({ 'x-signature': Type.String() }),
        body: PaymentEvent, response: responses(200, [400, 401, 404, 422]),
      },
    }, async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers['x-signature'];
      const check = verifySignature(config.webhookSecret, Array.isArray(header) ? header[0] : header, raw,
        Math.floor(Date.now() / 1000), config.webhookToleranceSec);
      if (check === 'stale') throw new ApiError(401, 'SIGNATURE_EXPIRED', 'Webhook timestamp is outside the allowed window');
      if (check !== 'ok') throw new ApiError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or invalid');

      let event: unknown;
      try { event = JSON.parse(raw.toString('utf8')); } catch { /* reported below */ }
      if (!Value.Check(PaymentEvent, event)) throw new ApiError(400, 'VALIDATION_ERROR', 'Webhook body is not a valid payment event');
      const { duplicate } = await processPayment(event);
      return { received: true, duplicate };
    });
  });

  app.post('/api/payments/mock/:id/pay', {
    onRequest: requireAuth('customer', 'admin'),
    schema: {
      tags: ['Payments'], security: bearer, summary: 'Mock provider: pay for an order',
      description: 'Plays the payment provider: signs a payment.succeeded event and delivers it to the webhook.',
      params: IdParams, response: responses(200, [401, 403, 404, 409]),
    },
  }, async (req) => {
    const order = await findOrder(req.params.id);
    if (req.user.role !== 'admin' && order.customer_id !== req.user.sub) throw forbidden();
    if (order.status !== 'PLACED') throw conflict('NOT_PAYABLE', `Order is ${order.status} and cannot be paid`);
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total_cents / 100 },
    });
    const t = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: 'POST', url: '/api/payments/webhook', payload,
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(config.webhookSecret, t, payload)}` },
    });
    if (res.statusCode !== 200) throw new ApiError(502, 'WEBHOOK_FAILED', 'Webhook delivery failed');
    return { paid: true, order_id: order.id };
  });
}
