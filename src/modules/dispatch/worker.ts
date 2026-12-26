import { Worker } from 'bullmq';
import { config } from '../../config.js';
import { bullConnection } from '../../lib/redis.js';
import { evictOffline } from '../riders/locations.js';
import { QUEUE, type DispatchJob } from './queue.js';
import { dispatchOrder, expireOffer, sweep } from './service.js';

/** Runs `fn` on a timer, never overlapping itself. */
function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running: Promise<unknown> | null = null;
  const timer = setInterval(() => {
    running ??= fn().catch((e: Error) => console.error(`${name} failed:`, e.message)).finally(() => { running = null; });
  }, ms);
  return async () => { clearInterval(timer); await running; };
}

export function startWorker() {
  const worker = new Worker<DispatchJob>(QUEUE, async (job) => {
    if (job.name === 'dispatch') return dispatchOrder(job.data.orderId!);
    if (job.name === 'expire') return expireOffer(job.data.offerId!);
    if (job.name === 'sweep') return sweep();
  }, { connection: { ...bullConnection(), maxRetriesPerRequest: null }, concurrency: 10 });
  worker.on('failed', (job, e) => console.error(`job ${job?.name} failed:`, e.message));
  worker.on('error', (e) => console.error('worker error:', e.message));

  const stops = [every(config.sweepMs, 'sweep', sweep), every(5000, 'offline eviction', evictOffline)];
  return async () => {
    await Promise.all(stops.map((s) => s()));
    await worker.close();
  };
}
