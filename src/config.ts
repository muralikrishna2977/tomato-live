const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}
const num = (name: string, fallback: number) => {
  const v = env[name] ? Number(env[name]) : fallback;
  if (!Number.isFinite(v)) throw new Error(`${name} must be a number`);
  return v;
};

const role = env.ROLE ?? 'all';
if (!['all', 'api', 'worker'].includes(role)) throw new Error('ROLE must be all, api or worker');

export const config = {
  role: role as 'all' | 'api' | 'worker',
  port: num('PORT', 3000),
  logLevel: env.LOG_LEVEL ?? 'info',
  databaseUrl: required('DATABASE_URL'),
  redisUrl: required('REDIS_URL'),
  jwtSecret: required('JWT_SECRET'),
  webhookSecret: required('PAYMENT_WEBHOOK_SECRET'),
  webhookToleranceSec: 300,
  evalHooks: env.EVAL_HOOKS_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,

  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
  sweepMs: num('SWEEP_MS', 2_000),
  /** After this long without a rider, automatic dispatch stops and ops takes over. */
  dispatchStallMs: num('DISPATCH_STALL_MS', 15 * 60_000),
  /** How long a rider who ignored an order is left alone before seeing it again. */
  reofferCooldownMs: num('REOFFER_COOLDOWN_MS', 10_000),
  radiusM: num('DISPATCH_RADIUS_M', 10_000),
  surgeRadiusM: num('DISPATCH_SURGE_RADIUS_M', 15_000),
  heartbeatMs: num('SSE_HEARTBEAT_MS', 15_000),

  openrouterKey: env.OPENROUTER_API_KEY || undefined,
  openrouterModel: env.OPENROUTER_MODEL || 'anthropic/claude-haiku-5.5',
  openrouterUrl: env.OPENROUTER_URL || 'https://openrouter.ai/api/v1/chat/completions',
};
