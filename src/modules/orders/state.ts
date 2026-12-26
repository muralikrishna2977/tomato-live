import type { Role } from '../../lib/auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** Every legal move, and who may make it. Anything not listed here is rejected. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export type Verdict = 'ok' | 'illegal' | 'forbidden';

export function checkTransition(from: Status, to: Status, role: Role): Verdict {
  const roles = TRANSITIONS[from][to];
  if (!roles) return 'illegal';
  return roles.includes(role) ? 'ok' : 'forbidden';
}

export const isTerminal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';
