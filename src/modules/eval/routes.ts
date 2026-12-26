import { Type } from '@sinclair/typebox';
import type { Role } from '../../lib/auth.js';
import { tx } from '../../lib/db.js';
import { offset } from '../../lib/geo.js';
import { LatLng, responses, type App } from '../../lib/http.js';
import { TOKEN_TTL } from '../auth/routes.js';

const Count = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, default: 0 }));

/** Test hook: hands out ready-to-use accounts without login. Registered only when EVAL_HOOKS_ENABLED=true. */
export function evalRoutes(app: App) {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['Eval'], summary: 'Create test riders, restaurants and customers',
      description: 'Restaurants are placed exactly at `near`. Riders start offline until their first location ping. Customers get a saved address 1 to 3 km away.',
      body: Type.Object({
        riders: Count, restaurants: Count, customers: Count,
        near: Type.Optional(LatLng),
        rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 2 })),
      }),
      response: responses(200, [400]),
    },
  }, async (req) => {
    const { riders = 0, restaurants = 0, customers = 0, rider_capacity: capacity = 2 } = req.body;
    const near = req.body.near ?? { lat: 12.9716, lng: 77.5946 };

    return tx(async (c) => {
      const users = async (role: Role, n: number): Promise<string[]> =>
        (await c.query(
          "INSERT INTO users (role, name) SELECT $1::text, 'Test ' || $1::text || ' ' || g FROM generate_series(1, $2::int) g RETURNING id",
          [role, n])).rows.map((r) => r.id);
      const actor = (role: Role) => (id: string) => ({ id, token: app.jwt.sign({ sub: id, role }, { expiresIn: TOKEN_TTL }) });

      const riderIds = await users('rider', riders);
      await c.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2::int', [riderIds, capacity]);

      const restaurantIds = await users('restaurant', restaurants);
      await c.query(
        `INSERT INTO restaurants (id, name, lat, lng, sandbox)
         SELECT id, 'Test Kitchen ' || n, $2, $3, true FROM unnest($1::uuid[]) WITH ORDINALITY t (id, n)`,
        [restaurantIds, near.lat, near.lng]);
      await c.query(
        `INSERT INTO menu_items (restaurant_id, name, price_cents)
         SELECT r, m.name, m.price FROM unnest($1::uuid[]) r,
           (VALUES ('Margherita Pizza', 24900), ('Paneer Tikka', 19900), ('Veg Biryani', 17900)) m (name, price)`,
        [restaurantIds]);

      const customerIds = await users('customer', customers);
      const homes = customerIds.map((_, i) => offset(near, 1000 + ((i * 617) % 2000), i * 2.4));
      await c.query(
        `UPDATE users u SET lat = t.lat, lng = t.lng
         FROM unnest($1::uuid[], $2::float8[], $3::float8[]) t (id, lat, lng) WHERE u.id = t.id`,
        [customerIds, homes.map((h) => h.lat), homes.map((h) => h.lng)]);

      return {
        riders: riderIds.map((id) => ({ ...actor('rider')(id), capacity })),
        restaurants: restaurantIds.map(actor('restaurant')),
        customers: customerIds.map(actor('customer')),
      };
    });
  });
}
