import { Type } from '@sinclair/typebox';
import { hashPassword, requireAuth, verifyPassword, type Role } from '../../lib/auth.js';
import { pool, tx, type Queryable } from '../../lib/db.js';
import { conflict, unauthorized } from '../../lib/errors.js';
import { bearer, LatLng, responses, type App } from '../../lib/http.js';

const Email = Type.String({ format: 'email', maxLength: 200 });
const Password = Type.String({ minLength: 8, maxLength: 200 });
const Name = Type.String({ minLength: 1, maxLength: 120 });
export const TOKEN_TTL = '24h';

interface NewUser { role: Role; name: string; email: string; password: string; location?: { lat: number; lng: number } }

async function insertUser(c: Queryable, u: NewUser): Promise<string> {
  const { rows } = await c.query(
    `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (email) DO NOTHING RETURNING id`,
    [u.role, u.name, u.email.toLowerCase(), await hashPassword(u.password), u.location?.lat ?? null, u.location?.lng ?? null]);
  if (!rows[0]) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
  return rows[0].id;
}

export async function seedAdmin(email?: string, password?: string) {
  if (!email || !password) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [email.toLowerCase(), await hashPassword(password)]);
}

export function authRoutes(app: App) {
  const session = (sub: string, role: Role) => ({
    token: app.jwt.sign({ sub, role }, { expiresIn: TOKEN_TTL }), user: { id: sub, role },
  });
  const strict = { rateLimit: { max: 20, timeWindow: '1 minute' } };

  app.post('/api/auth/register', {
    config: strict,
    schema: {
      tags: ['Auth'], summary: 'Create a customer account',
      body: Type.Object({ name: Name, email: Email, password: Password, address: Type.Optional(LatLng) }),
      response: responses(201, [400, 409, 429]),
    },
  }, async (req, reply) => {
    const { address, ...user } = req.body;
    const id = await insertUser(pool, { ...user, role: 'customer', location: address });
    return reply.status(201).send(session(id, 'customer'));
  });

  app.post('/api/auth/login', {
    config: strict,
    schema: {
      tags: ['Auth'], summary: 'Get an access token',
      body: Type.Object({ email: Email, password: Type.String({ maxLength: 200 }) }),
      response: responses(200, [400, 401, 429]),
    },
  }, async (req) => {
    const u = (await pool.query('SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email.toLowerCase()])).rows[0];
    // Hash even when the account is unknown, so response time does not reveal which emails exist.
    const valid = await verifyPassword(req.body.password, u?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`);
    if (!u?.password_hash || !valid) throw unauthorized('Email or password is incorrect');
    return session(u.id, u.role);
  });

  app.post('/api/admin/users', {
    onRequest: requireAuth('admin'),
    schema: {
      tags: ['Auth'], security: bearer, summary: 'Create a restaurant, rider or admin account',
      body: Type.Object({
        role: Type.Union([Type.Literal('restaurant'), Type.Literal('rider'), Type.Literal('admin')]),
        name: Name, email: Email, password: Password,
        location: Type.Optional(LatLng),
        prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 180 })),
        capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      }, { description: 'Restaurants need a location. Riders take an optional capacity (default 2).' }),
      response: responses(201, [400, 401, 403, 409]),
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.role === 'restaurant' && !b.location) throw Object.assign(new Error('location is required for a restaurant'), { statusCode: 400 });
    const id = await tx(async (c) => {
      const userId = await insertUser(c, b);
      if (b.role === 'restaurant') {
        await c.query('INSERT INTO restaurants (id, name, lat, lng, prep_minutes) VALUES ($1, $2, $3, $4, $5)',
          [userId, b.name, b.location!.lat, b.location!.lng, b.prep_minutes ?? 15]);
      }
      if (b.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [userId, b.capacity ?? 2]);
      return userId;
    });
    return reply.status(201).send({ id, role: b.role });
  });
}
