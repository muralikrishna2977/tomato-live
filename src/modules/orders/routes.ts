import { Type } from '@sinclair/typebox';
import { requireAuth } from '../../lib/auth.js';
import { ApiError } from '../../lib/errors.js';
import { bearer, IdParams, LatLng, responses, Uuid, type App } from '../../lib/http.js';
import { assertCanView, findOrder, listOrders, presentOrder, presentOrders } from './repo.js';
import { changeStatus, createOrder } from './service.js';
import { STATUSES } from './state.js';

const StatusEnum = Type.Unsafe<(typeof STATUSES)[number]>({ type: 'string', enum: [...STATUSES] });
export const OrderSchema = Type.Object({
  id: Uuid, status: StatusEnum, total: Type.Number({ description: 'Order total in rupees' }),
  payment_status: Type.String(),
  dispatch_state: Type.Any({ description: 'SEARCHING, OFFERED, ASSIGNED, STALLED or null' }),
  rider_id: Type.Any(), eta_seconds: Type.Any(),
}, { additionalProperties: true, description: 'Order' });

const Item = Type.Object({
  menu_item_id: Type.Optional(Uuid),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 1 })),
  qty: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Alias of quantity' })),
  price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000, description: 'Used only for unlisted items at sandbox restaurants' })),
}, { anyOf: [{ required: ['menu_item_id'] }, { required: ['name'] }] });

export function orderRoutes(app: App) {
  app.post('/api/orders', {
    onRequest: requireAuth('customer'),
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Place an order (idempotent)',
      description: 'Retrying with the same Idempotency-Key and body returns the original order (200) instead of creating another.',
      headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ description: 'Required. 1 to 200 characters.' })) }),
      body: Type.Object({
        restaurant_id: Uuid,
        items: Type.Array(Item, { minItems: 1, maxItems: 50 }),
        dropoff: Type.Optional(LatLng),
        delivery_location: Type.Optional(LatLng),
      }, { examples: [{ restaurant_id: '7b0c6f0e-3a55-4b7e-9a70-0b4a5d3f1c11', items: [{ name: 'Margherita Pizza', quantity: 1 }], dropoff: { lat: 12.98, lng: 77.6 } }] }),
      response: responses(201, [400, 401, 403, 404, 409, 422], OrderSchema),
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key']?.trim();
    if (!key || key.length > 200) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 200 characters');
    }
    const { orderId, replayed } = await createOrder(req.user.sub, key, req.body);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send(await presentOrder(await findOrder(orderId)));
  });

  app.get('/api/orders', {
    onRequest: requireAuth(),
    schema: {
      tags: ['Orders'], security: bearer, summary: 'List your orders, newest first',
      querystring: Type.Object({
        status: Type.Optional(StatusEnum),
        limit: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}$' })),
      }),
      response: responses(200, [400, 401]),
    },
  }, async (req) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 200);
    return { orders: await presentOrders(await listOrders(req.user, req.query.status, limit)) };
  });

  app.get('/api/orders/:id', {
    onRequest: requireAuth(),
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Get an order',
      params: IdParams, response: responses(200, [400, 401, 403, 404], OrderSchema),
    },
  }, async (req) => {
    const order = await findOrder(req.params.id);
    await assertCanView(order, req.user);
    return presentOrder(order);
  });

  app.post('/api/orders/:id/status', {
    onRequest: requireAuth(),
    schema: {
      tags: ['Orders'], security: bearer, summary: 'Move an order through its lifecycle',
      description: 'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Payment moves PLACED to ACCEPTED; the restaurant then confirms once with ACCEPTED. Customers can cancel before READY; restaurants and admins before PICKED_UP.',
      params: IdParams, body: Type.Object({ status: StatusEnum }),
      response: responses(200, [400, 401, 403, 404, 409], OrderSchema),
    },
  }, async (req) => presentOrder(await changeStatus(req.params.id, req.user, req.body.status)));
}
