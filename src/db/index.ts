/**
 * Database adapter.
 *  - DATABASE_URL set  → real Postgres through `pg` (production)
 *  - otherwise          → embedded Postgres (PGlite, WASM) persisted to disk (development)
 *  - dir = null         → in-memory PGlite (tests)
 * Both speak the same SQL, so every query in the codebase is plain Postgres.
 *
 * IMPORTANT: inside `db.tx(fn)` only use the `q` handed to `fn`. PGlite runs a single
 * connection, so calling the global `db` from inside a transaction would wait forever.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(text: string, params?: unknown[]): Promise<T | null>;
}

export interface Database extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function normaliseParams(params?: unknown[]): unknown[] | undefined {
  if (!params) return params;
  return params.map((p) => {
    if (p === undefined) return null;
    // Plain objects (not arrays/dates) go to jsonb columns as JSON text.
    if (p !== null && typeof p === 'object' && !Array.isArray(p) && !(p instanceof Date)) return JSON.stringify(p);
    return p;
  });
}

async function openPglite(dir: string | null): Promise<Database> {
  let lite: PGlite;
  if (dir) {
    const abs = path.resolve(dir);
    mkdirSync(abs, { recursive: true });
    lite = await PGlite.create(abs);
  } else {
    lite = await PGlite.create();
  }
  await lite.exec(`SET TIME ZONE 'UTC'`);

  const wrap = (runner: { query: PGlite['query'] }): Queryable => ({
    async query<T = Row>(text: string, params?: unknown[]) {
      const res = await runner.query<T>(text, normaliseParams(params));
      return res.rows;
    },
    async one<T = Row>(text: string, params?: unknown[]) {
      const res = await runner.query<T>(text, normaliseParams(params));
      return res.rows[0] ?? null;
    },
  });

  const base = wrap(lite);
  return {
    kind: 'pglite',
    query: base.query,
    one: base.one,
    async exec(sql) {
      await lite.exec(sql);
    },
    tx(fn) {
      return lite.transaction((t) => fn(wrap(t)));
    },
    async close() {
      await lite.close();
    },
  };
}

async function openPostgres(url: string): Promise<Database> {
  // Return int8 / numeric as JS numbers (we only use them for counts and sums).
  pg.types.setTypeParser(20, (v) => Number(v));
  pg.types.setTypeParser(1700, (v) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 10, options: '-c TimeZone=UTC' });
  await pool.query('SELECT 1');

  const wrap = (runner: pg.Pool | pg.PoolClient): Queryable => ({
    async query<T = Row>(text: string, params?: unknown[]) {
      const res = await runner.query(text, normaliseParams(params) as unknown[]);
      return res.rows as T[];
    },
    async one<T = Row>(text: string, params?: unknown[]) {
      const res = await runner.query(text, normaliseParams(params) as unknown[]);
      return (res.rows[0] as T) ?? null;
    },
  });

  const base = wrap(pool);
  return {
    kind: 'postgres',
    query: base.query,
    one: base.one,
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

let current: Database | null = null;

export async function openDatabase(opts: { url?: string; dir?: string | null }): Promise<Database> {
  if (current) await current.close().catch(() => undefined);
  current = opts.url ? await openPostgres(opts.url) : await openPglite(opts.dir ?? null);
  return current;
}

function need(): Database {
  if (!current) throw new Error('Database not initialised – call openDatabase() first');
  return current;
}

/** Process-wide database handle (delegates to whichever backend was opened). */
export const db: Database = {
  get kind() {
    return need().kind;
  },
  query: <T = Row>(text: string, params?: unknown[]) => need().query<T>(text, params),
  one: <T = Row>(text: string, params?: unknown[]) => need().one<T>(text, params),
  exec: (sql: string) => need().exec(sql),
  tx: <T>(fn: (q: Queryable) => Promise<T>) => need().tx(fn),
  close: async () => {
    if (current) await current.close();
    current = null;
  },
};

/**
 * Run `fn` in a transaction and execute the collected side effects (socket emits,
 * timers) only after a successful commit.
 */
export async function withTx<T>(fn: (q: Queryable, after: (cb: () => void) => void) => Promise<T>): Promise<T> {
  const effects: Array<() => void> = [];
  const result = await db.tx((q) => fn(q, (cb) => effects.push(cb)));
  for (const effect of effects) {
    try {
      effect();
    } catch (err) {
      console.error('[tx effect]', err);
    }
  }
  return result;
}
