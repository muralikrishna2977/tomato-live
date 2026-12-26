import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from '../config.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX ?? 20),
  idleTimeoutMillis: 120_000,
});
pool.on('error', (err) => console.error('idle postgres client error', err.message));

export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export async function tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  let broken: Error | undefined;
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    c.release(broken);
  }
}

/** Opens connections up front, so the first burst of traffic does not wait for them. */
export async function warmPool(n = 10) {
  await Promise.all(Array.from({ length: n }, () => pool.query('SELECT pg_sleep(0.05)')));
}

/** Applies migrations in filename order. The advisory lock makes parallel boots safe. */
export async function migrate(dir = new URL('../../migrations/', import.meta.url)) {
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(724001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
    const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await c.query(await readFile(new URL(name, dir), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
