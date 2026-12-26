import fastifyJwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import type { Actor } from './lib/auth.js';
import { pool } from './lib/db.js';
import { registerErrorHandling } from './lib/errors.js';
import type { App } from './lib/http.js';
import { redis } from './lib/redis.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { restaurantRoutes } from './modules/restaurants/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { closeAllStreams, trackingRoutes } from './modules/tracking/routes.js';

export async function buildApp({ api = true } = {}) {
  const base = Fastify({
    logger: {
      level: config.logLevel,
      // Tracking URLs may carry a token, so query strings never reach the logs.
      serializers: { req: (r) => ({ method: r.method, url: r.url?.split('?')[0], id: r.id }) },
    },
    disableRequestLogging: true,
    genReqId: () => randomUUID(),
    trustProxy: true,
    bodyLimit: 256 * 1024,
    // No silent conversions: "12" is not a number and null is not zero.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false, keywords: ['example'] } },
  });
  const app = base as unknown as App;
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  registerErrorHandling(base);

  app.get('/healthz', { schema: { hide: true } }, async (_req, reply) => {
    const ok = await Promise.all([pool.query('SELECT 1'), redis.ping()]).then(() => true, () => false);
    return reply.status(ok ? 200 : 503).send({ ok });
  });
  if (!api) return app;

  await app.register(fastifyJwt, { secret: config.jwtSecret, sign: { algorithm: 'HS256' }, verify: { algorithms: ['HS256'] } });
  await app.register(rateLimit, {
    global: true, redis, nameSpace: 'rl:', skipOnError: true, timeWindow: '1 minute',
    // High enough for a whole load test from one address; strict routes set their own limit.
    max: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 6000),
    keyGenerator: (req) => {
      const token = req.headers.authorization?.replace(/^Bearer /i, '');
      if (token) {
        try { return `u:${app.jwt.verify<Actor>(token).sub}`; } catch { /* fall back to the address */ }
      }
      return `ip:${req.ip}`;
    },
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API', version: '1.0.0',
        description: 'Order dispatch and live tracking. Every error has the shape `{"error": {"code", "message", "details", "request_id"}}`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live API', docs: '/docs', health: '/healthz' }));
  // Registered as a plugin so routes are defined after the rate limiter's hooks exist.
  await app.register(async (scope) => {
    const s = scope as unknown as App;
    for (const routes of [authRoutes, orderRoutes, paymentRoutes, restaurantRoutes, riderRoutes, trackingRoutes, supportRoutes, opsRoutes]) routes(s);
    if (config.evalHooks) evalRoutes(s);
  });
  app.addHook('preClose', async () => closeAllStreams());
  return app;
}
