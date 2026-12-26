import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor { sub: string; role: Role }

declare module '@fastify/jwt' {
  interface FastifyJWT { payload: Actor; user: Actor }
}

const scrypt = promisify(scryptCb) as (p: string, s: string, n: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  return timingSafeEqual(await scrypt(password, salt, 32), Buffer.from(hash, 'hex'));
}

/** Verifies the token (never touches the database) and, if roles are given, enforces them. */
export const requireAuth = (...roles: Role[]) => async (req: FastifyRequest) => {
  try {
    await req.jwtVerify();
  } catch {
    throw unauthorized('Missing or invalid access token');
  }
  if (roles.length && !roles.includes(req.user.role)) {
    throw forbidden(`This action requires role: ${roles.join(' or ')}`);
  }
};

/** Browsers' EventSource cannot set headers, so the tracking route also takes ?token=. */
export const requireAuthOrQueryToken = (app: FastifyInstance) => async (req: FastifyRequest) => {
  const token = (req.query as { token?: string }).token;
  if (!req.headers.authorization && token) {
    try {
      req.user = app.jwt.verify<Actor>(token);
      return;
    } catch {
      throw unauthorized('Missing or invalid access token');
    }
  }
  await requireAuth()(req);
};

export function requireSelf(req: FastifyRequest, id: string) {
  if (req.user.role !== 'admin' && req.user.sub !== id) throw forbidden();
}
