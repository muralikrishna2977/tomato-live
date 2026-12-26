import { Type } from '@sinclair/typebox';
import { requireAuth, requireSelf } from '../../lib/auth.js';
import { pool } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { bearer, IdParams, responses, type App } from '../../lib/http.js';

export function restaurantRoutes(app: App) {
  app.get('/api/restaurants/:id/menu', {
    schema: { tags: ['Restaurants'], summary: 'Restaurant details and menu', params: IdParams, response: responses(200, [400, 404]) },
  }, async (req) => {
    const r = (await pool.query('SELECT id, name, lat, lng, prep_minutes FROM restaurants WHERE id = $1', [req.params.id])).rows[0];
    if (!r) throw notFound('Restaurant');
    const { rows } = await pool.query(
      'SELECT id, name, price_cents, available FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [r.id]);
    return { restaurant: r, items: rows.map(({ price_cents, ...i }) => ({ ...i, price: price_cents / 100 })) };
  });

  app.post('/api/restaurants/:id/menu', {
    onRequest: requireAuth('restaurant', 'admin'),
    schema: {
      tags: ['Restaurants'], security: bearer, summary: 'Add a menu item', params: IdParams,
      body: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 120 }),
        price: Type.Number({ minimum: 0.01, maximum: 100_000 }),
      }),
      response: responses(201, [400, 401, 403, 404]),
    },
  }, async (req, reply) => {
    requireSelf(req, req.params.id);
    const { rows } = await pool.query(
      `INSERT INTO menu_items (restaurant_id, name, price_cents)
       SELECT id, $2, $3 FROM restaurants WHERE id = $1 RETURNING id, name`,
      [req.params.id, req.body.name, Math.round(req.body.price * 100)]);
    if (!rows[0]) throw notFound('Restaurant');
    return reply.status(201).send({ ...rows[0], price: req.body.price });
  });
}
