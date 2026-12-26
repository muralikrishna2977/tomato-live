import { subscriber } from '../../lib/redis.js';

type Handler = (msg: any) => void;
const channels = new Map<string, { handlers: Set<Handler>; ready: Promise<unknown> }>();

subscriber.on('message', (channel: string, raw: string) => {
  const entry = channels.get(channel);
  if (!entry) return;
  const msg = JSON.parse(raw);
  for (const h of entry.handlers) h(msg);
});

/** One Redis connection serves every viewer; each channel is subscribed once per process. */
export async function listen(channel: string, handler: Handler): Promise<() => void> {
  let entry = channels.get(channel);
  if (!entry) {
    entry = { handlers: new Set(), ready: subscriber.subscribe(channel) };
    channels.set(channel, entry);
  }
  const current = entry;
  current.handlers.add(handler);
  const stop = () => {
    if (!current.handlers.delete(handler) || current.handlers.size) return;
    if (channels.get(channel) === current) {
      channels.delete(channel);
      subscriber.unsubscribe(channel).catch(() => {});
    }
  };
  try {
    await current.ready;
  } catch (e) {
    stop();
    throw e;
  }
  return stop;
}
