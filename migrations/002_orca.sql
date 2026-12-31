CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.orca_requests (
  company_id uuid NOT NULL,
  request_id text NOT NULL,
  at timestamptz NOT NULL,
  combo text NOT NULL,
  model text NOT NULL,
  input_tokens bigint NOT NULL,
  cached_tokens bigint NOT NULL,
  cache_write_tokens bigint NOT NULL,
  output_tokens bigint NOT NULL,
  cost_num numeric NOT NULL,
  unpriced boolean NOT NULL DEFAULT false,
  PRIMARY KEY (company_id, request_id)
);

CREATE INDEX IF NOT EXISTS orca_requests_at_idx ON plugin_usage_pricing_ae562c4740.orca_requests (company_id, at);

CREATE TABLE IF NOT EXISTS plugin_usage_pricing_ae562c4740.orca_costs (
  company_id uuid NOT NULL,
  key text NOT NULL,
  occurred_at timestamptz NOT NULL,
  kind text NOT NULL,
  amount_cents numeric(24,7) NOT NULL,
  request_body jsonb NOT NULL,
  state text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  cost_event_id uuid,
  last_error text,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, key)
);

CREATE INDEX IF NOT EXISTS orca_costs_state_idx ON plugin_usage_pricing_ae562c4740.orca_costs (company_id, state);
