/**
 * Schema migrations (plain Postgres SQL). Applied in order at start-up and tracked in
 * schema_migrations, so adding a new entry at the end is all a schema change needs.
 */
import type { Database } from './index.js';

interface Migration {
  id: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    id: '001_core',
    sql: `
CREATE TABLE users (
  id          text PRIMARY KEY,
  role        text NOT NULL CHECK (role IN ('partner', 'admin')),
  phone       text NOT NULL UNIQUE,
  name        text NOT NULL,
  email       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE partners (
  id              text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code            text NOT NULL UNIQUE,
  city            text NOT NULL DEFAULT 'Chennai',
  home_zone       text NOT NULL,
  vehicle_type    text NOT NULL DEFAULT 'bike',
  vehicle_number  text,
  skills          text[] NOT NULL DEFAULT '{}',
  brands          text[] NOT NULL DEFAULT '{}',
  languages       text[] NOT NULL DEFAULT '{}',
  kyc_status      text NOT NULL DEFAULT 'pending',
  duty            text NOT NULL DEFAULT 'offline' CHECK (duty IN ('offline', 'online', 'busy')),
  tier            text NOT NULL DEFAULT 'bronze',
  rating_avg      double precision NOT NULL DEFAULT 5,
  rating_count    integer NOT NULL DEFAULT 0,
  jobs_completed  integer NOT NULL DEFAULT 0,
  last_lat        double precision,
  last_lng        double precision,
  last_seen_at    timestamptz,
  online_since    timestamptz,
  idle_since      timestamptz,
  cash_limit      integer NOT NULL DEFAULT 5000,
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
  bank            jsonb,
  is_bot          boolean NOT NULL DEFAULT false,
  joined_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX partners_duty_idx ON partners (duty);

CREATE TABLE partner_documents (
  id             text PRIMARY KEY,
  partner_id     text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  type           text NOT NULL,
  label          text NOT NULL,
  number_masked  text,
  status         text NOT NULL DEFAULT 'pending',
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  verified_at    timestamptz
);

CREATE TABLE otp_codes (
  phone       text PRIMARY KEY,
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0
);

CREATE TABLE refresh_tokens (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  phone       text NOT NULL,
  email       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE job_code_seq START 10001;

CREATE TABLE jobs (
  id                 text PRIMARY KEY,
  code               text NOT NULL UNIQUE,
  tracking_token     text NOT NULL UNIQUE,
  customer_id        text NOT NULL REFERENCES customers(id),
  service_key        text NOT NULL,
  device_brand       text NOT NULL,
  device_model       text,
  device_serial      text,
  issue              text,
  address            text NOT NULL,
  zone               text,
  lat                double precision NOT NULL,
  lng                double precision NOT NULL,
  priority           text NOT NULL DEFAULT 'normal',
  payment_pref       text NOT NULL DEFAULT 'cash',
  status             text NOT NULL,
  partner_id         text REFERENCES partners(id),
  surge              double precision NOT NULL DEFAULT 1,
  labour_price       integer NOT NULL,
  visit_fee          integer NOT NULL,
  parts_total        integer NOT NULL DEFAULT 0,
  total_amount       integer NOT NULL DEFAULT 0,
  partner_earning    integer NOT NULL DEFAULT 0,
  earning_breakdown  jsonb,
  trip_km            double precision,
  start_otp          text NOT NULL,
  end_otp            text NOT NULL,
  promised_eta_at    timestamptz,
  diagnosis          jsonb,
  quote              jsonb,
  photos             jsonb NOT NULL DEFAULT '[]'::jsonb,
  payment_method     text,
  payment_status     text NOT NULL DEFAULT 'pending',
  customer_rating    integer,
  customer_feedback  text,
  tip                integer NOT NULL DEFAULT 0,
  partner_rating     integer,
  cancel_reason      text,
  cancelled_by       text,
  dispatch_attempts  integer NOT NULL DEFAULT 0,
  last_dispatch_at   timestamptz,
  dispatch_reset_at  timestamptz,
  sim                boolean NOT NULL DEFAULT false,
  source             text NOT NULL DEFAULT 'ops',
  scheduled_for      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  accepted_at        timestamptz,
  trip_started_at    timestamptz,
  arrived_at         timestamptz,
  work_started_at    timestamptz,
  quote_sent_at      timestamptz,
  quote_decided_at   timestamptz,
  finished_at        timestamptz,
  completed_at       timestamptz,
  cancelled_at       timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_status_idx ON jobs (status);
CREATE INDEX jobs_partner_idx ON jobs (partner_id, status);
CREATE INDEX jobs_completed_idx ON jobs (completed_at);
CREATE INDEX jobs_created_idx ON jobs (created_at);

CREATE TABLE job_events (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id      text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  type        text NOT NULL,
  message     text NOT NULL,
  actor       text NOT NULL DEFAULT 'system',
  meta        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_events_job_idx ON job_events (job_id, id);

CREATE TABLE job_offers (
  id             text PRIMARY KEY,
  job_id         text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  partner_id     text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  attempt        integer NOT NULL,
  score          double precision NOT NULL DEFAULT 0,
  score_detail   jsonb,
  distance_km    double precision NOT NULL,
  eta_min        integer NOT NULL,
  earning        integer NOT NULL,
  status         text NOT NULL DEFAULT 'pending',
  reject_reason  text,
  offered_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  responded_at   timestamptz
);
CREATE INDEX job_offers_partner_idx ON job_offers (partner_id, offered_at);
CREATE INDEX job_offers_status_idx ON job_offers (status, expires_at);
CREATE INDEX job_offers_job_idx ON job_offers (job_id);

CREATE TABLE job_tracks (
  id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id  text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  lat     double precision NOT NULL,
  lng     double precision NOT NULL,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_tracks_job_idx ON job_tracks (job_id, id);

CREATE TABLE duty_sessions (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL,
  ended_at    timestamptz
);
CREATE INDEX duty_sessions_partner_idx ON duty_sessions (partner_id, started_at);

CREATE TABLE wallet_txns (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  type        text NOT NULL,
  amount      integer NOT NULL,
  job_id      text REFERENCES jobs(id) ON DELETE SET NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wallet_txns_partner_idx ON wallet_txns (partner_id, created_at);

CREATE TABLE payouts (
  id            text PRIMARY KEY,
  partner_id    text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  amount        integer NOT NULL,
  method        text NOT NULL,
  status        text NOT NULL DEFAULT 'processing',
  reference     text,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz
);

CREATE TABLE incentive_awards (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  rule_id     text NOT NULL,
  period_key  text NOT NULL,
  amount      integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (partner_id, rule_id, period_key)
);

CREATE TABLE partner_inventory (
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  sku         text NOT NULL,
  qty         integer NOT NULL DEFAULT 0 CHECK (qty >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, sku)
);

CREATE TABLE inventory_txns (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  sku         text NOT NULL,
  delta       integer NOT NULL,
  reason      text NOT NULL,
  job_id      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_txns_partner_idx ON inventory_txns (partner_id, id);

CREATE TABLE part_requests (
  id          text PRIMARY KEY,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  items       jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'pending',
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE slots (
  id             text PRIMARY KEY,
  zone           text NOT NULL,
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  capacity       integer NOT NULL,
  bonus_per_job  integer NOT NULL DEFAULT 0,
  demand         text NOT NULL DEFAULT 'medium'
);
CREATE INDEX slots_time_idx ON slots (starts_at);

CREATE TABLE slot_bookings (
  slot_id     text NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
  partner_id  text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slot_id, partner_id)
);

CREATE TABLE notifications (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        text NOT NULL,
  title       text NOT NULL,
  body        text NOT NULL,
  data        jsonb,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);

CREATE TABLE sos_alerts (
  id           text PRIMARY KEY,
  partner_id   text NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  job_id       text,
  lat          double precision,
  lng          double precision,
  note         text,
  status       text NOT NULL DEFAULT 'open',
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
`,
  },
  {
    // Play Store / App Store rule: users must be able to request account deletion in-app and on the web.
    id: '002_account_deletion',
    sql: `
CREATE TABLE account_deletion_requests (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  phone         text NOT NULL,
  role          text NOT NULL,
  reason        text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);
CREATE INDEX account_deletion_requests_status_idx ON account_deletion_requests (status, created_at DESC);
`,
  },
];

export async function migrate(database: Database): Promise<string[]> {
  await database.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await database.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await database.tx(async (q) => {
      // exec-style multi statement SQL: split on statement boundaries for drivers that need it
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      await q.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}

function splitSql(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
