import type { Status } from '../orders/state.js';

/** Phrases that assert a status as current fact, and the statuses for which each is true. */
const CLAIMS: [RegExp, Status[]][] = [
  [/\b(has|have|was|were|is|been|already|got)\s+(now\s+|already\s+|been\s+|successfully\s+)*delivered\b|\bdelivered (at|on)\b/i, ['DELIVERED']],
  [/\bcancel(l)?ed\b/i, ['CANCELLED']],
  [/\b(picked|collected) (it )?up\b|\bhas (been )?(picked up|collected)\b|\bout for delivery\b|\bon (its|the|their|his|her) way to you\b/i, ['PICKED_UP', 'DELIVERED']],
  [/\b(is|are|food's|now|still) (now |still |currently |being )*(prepar(ing|ed)|cook(ing|ed))\b/i, ['ACCEPTED']],
  [/\b(awaiting|waiting for|pending) (your )?payment\b/i, ['PLACED']],
];

const normal = (s: string) => s.toUpperCase().replace(/[\s-]+/g, '_');

/**
 * True only if the text is consistent with the database: no other status asserted,
 * and no duration that a tool did not return. Errs towards rejecting.
 */
export function isGrounded(text: string, status: Status, facts: Record<string, unknown>[]): boolean {
  for (const [pattern, allowed] of CLAIMS) if (pattern.test(text) && !allowed.includes(status)) return false;
  for (const m of text.matchAll(/\b(PLACED|ACCEPTED|READY|PICKED[_ ]UP|DELIVERED|CANCELLED)\b/g)) {
    if (normal(m[0]) !== status) return false;
  }
  const minutes = new Set(facts.flatMap((f) => [f.eta_minutes, f.minutes_late]).filter((n) => typeof n === 'number'));
  for (const m of text.matchAll(/(\d+)(?:\s*(?:-|–|to)\s*(\d+))?[\s-]*(?:min|minute)/gi)) {
    if (!minutes.has(Number(m[1])) || (m[2] && !minutes.has(Number(m[2])))) return false;
  }
  return !/\b\d+\s*(hours?|hrs?|seconds?)\b/i.test(text);
}

/** The answer used when there is no model, or when its answer fails the check above. */
export function templateAnswer(status: Status, progress: Record<string, unknown>, delay: Record<string, unknown>): string {
  const eta = typeof progress.eta_minutes === 'number' ? ` Estimated arrival is in about ${progress.eta_minutes} min.` : '';
  const where: Record<Status, string> = {
    PLACED: 'Your order is placed and awaiting payment. The restaurant starts once payment succeeds.',
    ACCEPTED: `The restaurant has accepted your order and is preparing it.${eta}`,
    READY: progress.rider_assigned
      ? `Your food is ready and a rider is assigned to collect it.${eta}`
      : `Your food is ready and we are finding a rider.${eta}`,
    PICKED_UP: `Your rider has picked up your order and is on the way to you.${eta}`,
    DELIVERED: 'Your order has been delivered.',
    CANCELLED: 'Your order was cancelled.',
  };
  const late = delay.is_late
    ? ` It is running about ${delay.minutes_late} min late. ${delay.explanation}`.replace('is running', status === 'DELIVERED' ? 'arrived' : 'is running')
    : status === 'ACCEPTED' || status === 'READY' || status === 'PICKED_UP' ? ' It is on schedule.' : '';
  return where[status] + late;
}
