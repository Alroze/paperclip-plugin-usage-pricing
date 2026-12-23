CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.price_snapshots (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  source text NOT NULL,
  content_hash text NOT NULL,
  fetched_at timestamptz NOT NULL,
  effective_from timestamptz NOT NULL,
  model_count integer NOT NULL,
  complete boolean NOT NULL DEFAULT false,
  UNIQUE (company_id, source, content_hash, effective_from)
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.price_entries (
  snapshot_id uuid NOT NULL,
  company_id uuid NOT NULL,
  model_key text NOT NULL,
  input numeric(24,7),
  cache_read numeric(24,7),
  cache_write_5m numeric(24,7),
  cache_write_1h numeric(24,7),
  output numeric(24,7),
  flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (snapshot_id, model_key)
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.price_overrides (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  provider text NOT NULL,
  biller text NOT NULL,
  model text NOT NULL,
  effective_from timestamptz,
  effective_to timestamptz,
  input numeric(24,7) NOT NULL,
  cache_read numeric(24,7),
  cache_write numeric(24,7),
  output numeric(24,7) NOT NULL,
  blend jsonb,
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.route_rules (
  company_id uuid NOT NULL,
  provider text NOT NULL,
  biller text NOT NULL,
  model text NOT NULL,
  treatment text NOT NULL,
  price_source text NOT NULL,
  price_mode text NOT NULL,
  price_key text NOT NULL,
  confirmed_free boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, provider, biller, model)
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.priced_events (
  company_id uuid NOT NULL,
  cost_event_id uuid NOT NULL,
  run_id uuid,
  agent_id uuid,
  occurred_at timestamptz NOT NULL,
  kind text,
  amount_cents numeric(24,7),
  confidence text,
  reason_code text,
  snapshot_id uuid,
  calc jsonb,
  calc_hash text,
  state text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  batch_id uuid,
  request_body jsonb,
  adjustment_id uuid,
  last_error text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, cost_event_id)
);

CREATE INDEX IF NOT EXISTS priced_events_occurred_idx ON plugin_usage_pricing_ae562c4740.priced_events (company_id, occurred_at);

CREATE INDEX IF NOT EXISTS priced_events_state_idx ON plugin_usage_pricing_ae562c4740.priced_events (company_id, state);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.batches (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  kind text NOT NULL,
  trigger_type text NOT NULL,
  requested_by text NOT NULL,
  preview_hash text,
  filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  event_count integer NOT NULL,
  done_count integer NOT NULL DEFAULT 0,
  notional_cents numeric(24,7) NOT NULL DEFAULT 0,
  billed_cents numeric(24,7) NOT NULL DEFAULT 0,
  status text NOT NULL,
  error_code text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.sync_state (
  company_id uuid NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, key)
);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.subscription_fees (
  company_id uuid NOT NULL,
  provider text NOT NULL,
  monthly_cents numeric(24,7) NOT NULL,
  currency text NOT NULL DEFAULT 'USD',
  note text,
  PRIMARY KEY (company_id, provider)
);
