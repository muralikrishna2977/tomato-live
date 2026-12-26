import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool, warmPool } from './lib/db.js';
import { redis, subscriber } from './lib/redis.js';
import { seedAdmin } from './modules/auth/routes.js';
import { dispatchQueue } from './modules/dispatch/queue.js';
import { seedDemo } from './modules/eval/demo.js';
import { startWorker } from './modules/dispatch/worker.js';

await migrate();
await warmPool();
await seedAdmin(config.adminEmail, config.adminPassword);
if (config.evalHooks) await seedDemo();

const app = await buildApp({ api: config.role !== 'worker' });
const stopWorker = config.role !== 'api' ? startWorker() : null;
await app.listen({ port: config.port, host: '0.0.0.0' });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal}: shutting down`);
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close();
  await stopWorker?.();
  await dispatchQueue.close();
  redis.disconnect();
  subscriber.disconnect();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
