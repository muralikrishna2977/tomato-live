import { hashPassword, type Role } from '../../lib/auth.js';
import { tx } from '../../lib/db.js';

/** Published in the README, so none of these may ever be an admin. */
export const DEMO_PASSWORD = 'tomato-demo-2026';
const NEAR = { lat: 12.2958, lng: 76.6394 }; // Mysuru, away from the eval hook's default location
export const DEMO: { id: string; role: Exclude<Role, 'admin'>; name: string; email: string }[] = [
  { id: '00000000-0000-4000-8000-000000000001', role: 'customer', name: 'Demo Customer', email: 'customer@demo.tomato.live' },
  { id: '00000000-0000-4000-8000-000000000002', role: 'restaurant', name: 'Demo Kitchen', email: 'restaurant@demo.tomato.live' },
  { id: '00000000-0000-4000-8000-000000000003', role: 'rider', name: 'Demo Rider', email: 'rider@demo.tomato.live' },
];

/** Creates the demo logins once. Later boots, and parallel ones, change nothing. */
export async function seedDemo() {
  const hash = await hashPassword(DEMO_PASSWORD);
  await tx(async (c) => {
    for (const u of DEMO) {
      const home = u.role === 'customer' ? { lat: NEAR.lat + 0.015, lng: NEAR.lng } : null;
      const added = await c.query(
        `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`, [u.id, u.role, u.name, u.email, hash, home?.lat ?? null, home?.lng ?? null]);
      if (!added.rowCount) continue;
      if (u.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [u.id]);
      if (u.role === 'restaurant') {
        await c.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)', [u.id, u.name, NEAR.lat, NEAR.lng]);
        await c.query(
          `INSERT INTO menu_items (restaurant_id, name, price_cents)
           VALUES ($1, 'Margherita Pizza', 24900), ($1, 'Paneer Tikka', 19900), ($1, 'Veg Biryani', 17900)`, [u.id]);
      }
    }
  });
}
