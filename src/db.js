import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Keep Tomato isolated when it shares a Neon database with another app.
  options: '-c search_path=tomato,public',
  ssl: process.env.DATABASE_URL?.includes('neon.tech') || process.env.PGSSL === 'require'
    ? { rejectUnauthorized: false }
    : undefined,
  max: Number(process.env.PGPOOL_MAX || 20),
  idleTimeoutMillis: 30_000
});

export async function query(text, params) {
  return pool.query(text, params);
}

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate() {
  await query(`
    CREATE SCHEMA IF NOT EXISTS tomato;
    SET search_path TO tomato, public;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS riders (
      id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity > 0),
      status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      last_seen_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES users(id),
      restaurant_id TEXT NOT NULL REFERENCES users(id),
      assigned_rider_id TEXT REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
      payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
      total NUMERIC(12,2) NOT NULL CHECK (total >= 0),
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      delivery_lat DOUBLE PRECISION,
      delivery_lng DOUBLE PRECISION,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      response JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (actor_id, key)
    );
    CREATE TABLE IF NOT EXISTS dispatch_jobs (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'DONE')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED')),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order
      ON offers(order_id) WHERE status = 'PENDING';
    CREATE INDEX IF NOT EXISTS offers_rider_status_idx ON offers(rider_id, status, expires_at);
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES riders(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS assignments_rider_active_idx
      ON assignments(rider_id) WHERE completed_at IS NULL;
    CREATE TABLE IF NOT EXISTS rider_location_history (
      id BIGSERIAL PRIMARY KEY,
      rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS rider_location_history_rider_time_idx
      ON rider_location_history(rider_id, recorded_at DESC);
    CREATE TABLE IF NOT EXISTS payment_events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload JSONB NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'restaurants'
          AND column_name = 'lat'
          AND column_default IS NOT NULL
      ) THEN
        UPDATE restaurants SET lat = NULL, lng = NULL WHERE lat = 0 AND lng = 0;
      END IF;
    END $$;
    ALTER TABLE restaurants ALTER COLUMN lat DROP NOT NULL;
    ALTER TABLE restaurants ALTER COLUMN lng DROP NOT NULL;
    ALTER TABLE restaurants ALTER COLUMN lat DROP DEFAULT;
    ALTER TABLE restaurants ALTER COLUMN lng DROP DEFAULT;
  `);
}
