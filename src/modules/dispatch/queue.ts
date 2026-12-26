import { Queue } from 'bullmq';
import { config } from '../../config.js';
import { bullConnection } from '../../lib/redis.js';

export const QUEUE = 'dispatch';
export type DispatchJob = { orderId?: string; offerId?: string };

export const dispatchQueue = new Queue<DispatchJob>(QUEUE, {
  connection: { ...bullConnection(), maxRetriesPerRequest: 2 },
  defaultJobOptions: {
    attempts: 5, backoff: { type: 'exponential', delay: 100 },
    removeOnComplete: true, removeOnFail: { count: 500 },
  },
});
dispatchQueue.on('error', (e) => console.error('queue error:', e.message));

/** A lost job only delays dispatch: the worker's sweep finds the order in Postgres. */
async function add(name: string, data: DispatchJob, opts = {}) {
  try {
    await dispatchQueue.add(name, data, opts);
  } catch (e) {
    console.error(`could not enqueue ${name}:`, (e as Error).message);
  }
}
export const enqueueDispatch = (orderId: string) => add('dispatch', { orderId });
export const enqueueExpiry = (offerId: string) => add('expire', { offerId }, { delay: config.offerTtlMs + 50 });
export const enqueueSweep = () => add('sweep', {}, { deduplication: { id: 'sweep', ttl: 250 } });
