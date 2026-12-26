import { createHmac, timingSafeEqual } from 'node:crypto';

export const sign = (secret: string, t: number, rawBody: string | Buffer) =>
  createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');

export type SignatureCheck = 'ok' | 'missing' | 'malformed' | 'mismatch' | 'stale';

/** Checks `t=<unix>,v1=<hex>`. The HMAC is checked before the age, so only real events are called stale. */
export function verifySignature(
  secret: string, header: string | undefined, rawBody: Buffer, nowSec: number, toleranceSec: number,
): SignatureCheck {
  if (!header) return 'missing';
  let t: string | undefined;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't') t = v;
    if (k === 'v1' && v) candidates.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || !candidates.length) return 'malformed';
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  const match = candidates.some((c) => /^[0-9a-f]{64}$/i.test(c) && timingSafeEqual(Buffer.from(c, 'hex'), expected));
  if (!match) return 'mismatch';
  return Math.abs(nowSec - Number(t)) > toleranceSec ? 'stale' : 'ok';
}
