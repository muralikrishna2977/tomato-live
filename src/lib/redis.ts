import { Redis } from 'ioredis';
import { config } from '../config.js';

const quiet = (r: Redis, name: string) => {
  r.on('error', (e: Error) => console.error(`redis ${name} error:`, e.message));
  return r;
};

export const redis = quiet(new Redis(config.redisUrl, { maxRetriesPerRequest: 2, family: 0 }), 'main');

/** Pub/sub needs its own connection. Channels are shared across Redis DBs, so prefix with the DB number. */
export const subscriber = quiet(new Redis(config.redisUrl, { maxRetriesPerRequest: null, family: 0 }), 'subscriber');

const prefix = `t${redis.options.db ?? 0}`;
export const orderChannel = (id: string) => `${prefix}:order:${id}`;
export const riderChannel = (id: string) => `${prefix}:rider:${id}`;

/** Connection options for BullMQ, which manages its own connections. */
export function bullConnection() {
  const u = new URL(config.redisUrl);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: Number(u.pathname.slice(1) || 0),
    family: 0,
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}
