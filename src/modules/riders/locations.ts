import { config } from '../../config.js';
import type { Point } from '../../lib/geo.js';
import { redis, riderChannel } from '../../lib/redis.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const locKey = (id: string) => `riders:loc:${id}`;

export interface RiderLocation extends Point { updated_at: string; online: boolean }

/** One atomic round trip per ping, constant cost per rider, no database write. */
const PING = `
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[3], 'lng', ARGV[2], 'ts', ARGV[4])
redis.call('EXPIRE', KEYS[3], 86400)
redis.call('PUBLISH', ARGV[5], ARGV[6])
return 1`;

const EVICT = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
end
return #ids`;

export async function recordPing(riderId: string, p: Point) {
  const now = Date.now();
  await redis.eval(PING, 3, GEO, SEEN, locKey(riderId),
    riderId, p.lng, p.lat, now, riderChannel(riderId),
    JSON.stringify({ kind: 'location', rider_id: riderId, lat: p.lat, lng: p.lng, ts: now }));
}

/** Removes riders silent for longer than the limit from the search index. */
export const evictOffline = () =>
  redis.eval(EVICT, 2, GEO, SEEN, Date.now() - config.riderOfflineMs) as Promise<number>;

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(p: Point, radiusM: number, limit = 1000): Promise<{ id: string; distanceM: number }[]> {
  const hits = (await redis.geosearch(
    GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as unknown as [string, string][];
  if (!hits.length) return [];
  // Checked on read as well, so going offline takes effect at once and not at the next eviction.
  const seen = await redis.zmscore(SEEN, ...hits.map((h) => h[0]));
  const cutoff = Date.now() - config.riderOfflineMs;
  return hits.filter((_, i) => Number(seen[i] ?? 0) > cutoff).map(([id, d]) => ({ id, distanceM: Number(d) }));
}

export async function getLocations(ids: string[]): Promise<Map<string, RiderLocation>> {
  const out = new Map<string, RiderLocation>();
  if (!ids.length) return out;
  const p = redis.pipeline();
  ids.forEach((id) => p.hgetall(locKey(id)));
  const res = (await p.exec()) ?? [];
  ids.forEach((id, i) => {
    const h = res[i]?.[1] as Record<string, string> | undefined;
    if (!h?.ts) return;
    const ts = Number(h.ts);
    out.set(id, {
      lat: Number(h.lat), lng: Number(h.lng),
      updated_at: new Date(ts).toISOString(), online: Date.now() - ts < config.riderOfflineMs,
    });
  });
  return out;
}
export const getLocation = async (id: string) => (await getLocations([id])).get(id) ?? null;

export const countOnline = () => redis.zcount(SEEN, Date.now() - config.riderOfflineMs, '+inf');
