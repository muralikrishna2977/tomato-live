// Each worker process gets its own database and Redis DB, so test files can run in parallel.
const slot = process.env.VITEST_POOL_ID ?? '1';
const pgBase = process.env.TEST_DATABASE_URL ?? 'postgres://tomato@127.0.0.1:5433/postgres';
const redisBase = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380';

const url = new URL(pgBase);
url.pathname = `/tomato_test_${slot}`;
Object.assign(process.env, {
  TEST_ADMIN_URL: pgBase,
  DATABASE_URL: url.toString(),
  REDIS_URL: `${redisBase}/${slot}`,
  JWT_SECRET: 'test-secret',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  EVAL_HOOKS_ENABLED: 'true',
  LOG_LEVEL: 'silent',
  // Short timings keep the suite fast. The live defaults are 30 s and 60 s.
  OFFER_TTL_MS: process.env.OFFER_TTL_MS ?? '1500',
  RIDER_OFFLINE_MS: '4000',
  SWEEP_MS: '250',
  REOFFER_COOLDOWN_MS: '500',
  OPENROUTER_API_KEY: '',
});
