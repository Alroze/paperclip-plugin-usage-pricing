# Usage Pricing: Paperclip plugin plan

Repo: `Alroze/paperclip-plugin-usage-pricing` (public, MIT). Plugin id: `mzaferyahsi.usage-pricing`.
Builder: work through section 10 in order. T0 is a gate. Do not commit private hostnames, IPs, company ids, secret names or real usage numbers to this public repo.

## 1. What it does

| Usage | Today | With the plugin |
|---|---|---|
| **Gateway**: Codex through a managed connection to OmniRoute (`biller=unknown`, `metered_api`) | `unpriced`, $0 | Priced from the OmniRoute catalog, or an override, and recorded in Paperclip |
| **Subscription**: `claude_local` / `codex_local` (`subscription_included`) | $0 by design | What it would have cost at API prices ("API-equivalent"), recorded in Paperclip and labelled as not billed |

User decision (this replaced the earlier "keep it out of the ledger" constraint): subscription API-equivalent cost **is recorded in Paperclip's cost records**. It must not stop work: recording assumes no budgets, and the plugin checks that (section 6).

Rules that hold everywhere:

1. Nothing is written until an owner or admin has seen a preview and pressed Record. After that, automatic recording is a separate switch.
2. Writes are idempotent, carry provenance, and can be reversed.
3. Unknown price means **Unpriced**. Never show or write $0 for it.
4. The plugin only touches events whose cost is currently exactly 0. It never changes a price that Paperclip or a provider set.
5. Plugin views always show "Billed" and "API-equivalent" as separate numbers. Never show only their sum.

## 2. Evidence

Paths are relative to `~/.paperclip/cli/current/node_modules/@paperclipai/`, read in one git install of Paperclip. Line numbers move between versions; re-check on upgrade.

### 2.1 What the SDK allows

| Need | Answer | Evidence |
|---|---|---|
| Use an existing AI connection's credential | **No.** `ctx.connections` returns only connections made with this plugin's own connector. The operator binds a company secret in plugin config instead. | `server/dist/services/plugin-connection-credentials.js:16-22`; `plugin-sdk/dist/types.d.ts:175-196` |
| Resolve a secret | Yes: `{type:"secret_ref",secretId,version}` bound in this plugin's company config; limit 30 resolves/min per company | `server/dist/services/plugin-secrets-handler.js:107,126-153` |
| Read cost events and run usage | Yes, by SQL. `cost_events`, `heartbeat_runs`, `agents`, `issues`, `projects`, `companies` are whitelisted. `cost_adjustments`, `budget_policies`, `ai_subscriptions` are not. | `shared/dist/constants.js:1313-1327`; `server/dist/services/plugin-database.js:199-223` |
| Write costs through the SDK | **No.** There is no write capability (only `costs.read`), and plugin SQL cannot write `public`. | `shared/dist/constants.js:1176-1296`; `plugin-database.js:224-248` |
| Write costs through HTTP | Yes: `POST /api/companies/:cid/accounting/events/:eventId/adjustments`. Board only; agent keys are refused. | `server/dist/routes/costs.js` (`router.use(".../accounting")` and the last two routes) |
| `ctx.http.fetch` to a private address | **Refused**, always (`allowPrivateNetwork: false`) | `server/dist/services/plugin-host-services.js:137-144`; `remote-http-fetch.js:203-210` |
| Node `fetch` in the worker | Works, and the SDK documents it as allowed. The worker is a plain forked process with a minimal env. | `plugin-sdk/dist/types.d.ts:547-567`; `plugin-worker-manager.js` `spawnProcess` |
| Scheduled jobs | Yes: 5-field cron in the manifest. A job times out after 5 minutes. | `plugin-job-scheduler.js:45,89` |
| Own tables | Yes. Additive migrations only: no drop, delete, trigger or function. | `plugin-database.js:135-198` |
| UI | `page`, `sidebar`, `dashboardWidget`, `detailTab` (agent, run, ...), `companySettingsPage`. No slot exists inside the built-in Costs page. | `shared/dist/constants.js:1341-1364,1467-1476` |

### 2.2 What an adjustment does

- **Works on `unpriced` and on `subscription_included` events.** The code checks company, exact current cents (`expectedCents`) and idempotency key, not status or billing type. `billing-reconciliation.js` `adjust`; `accounting-corrections.js:35-81`.
- `run-cost-accounting.js:381,411` forces subscription cost to 0 **only when the event is first created**. It does not run again for an accounted run, so it does not undo an adjustment.
- After it: `cost_cents` = corrected, `pricing_provenance` = ours, `cost_status` = `estimated` when `source="rate_card"`, otherwise `reported` (`accounting-corrections.js:67-74`). `billing_type` is unchanged, so subscription rows remain recognisable. **Always send `source: "rate_card"`**, so nothing looks like a provider bill.
- `reported_cost_cents` keeps the original, and the integrity check compares that one, so adjusted rows do not become findings (`accounting-integrity.js:39-61`).
- Idempotent: same key and same body returns the existing row; same key and different body is 409. The hash covers reason and pricing, so the body must be deterministic.
- Each adjustment writes one activity entry (`accounting.charge_corrected`) as the key's user. A backfill writes one per event.

**Reversal** is another adjustment back to 0:

| Event | After reversal | Exact? |
|---|---|---|
| Subscription | $0, `reported` (use `source:"unknown"`) | Yes, apart from provenance text and audit rows |
| Gateway | $0, but status **cannot** return to `unpriced`. Use `rate_card`, giving `estimated` $0. | **No.** Paperclip's unpriced warning for that event is gone. The plugin still lists it as Unpriced. |

**Late usage.** Once an event has a manual adjustment, usage arriving later for that run is not added automatically and stays as reconciliation debt (`usage-receipts.js:325-327,366-367,408-433`). So only record settled runs (section 4.1).

### 2.3 What reads those cents

Spend totals include them: dashboard month spend (`dashboard.js:61`), company and agent monthly spend (`companies.js:121`, `agents.js:25`, `lib/agent-records.js:299`), all Costs views (`costs.js`), the subscription report (`subscription-report.js:151`), user profiles, issue and skill totals. These built-in views do not separate API-equivalent from billed cost beyond billing type.

Two things can **stop work**:

1. **Budget policies** sum all `cost_cents` with no billing-type exclusion (`budget-exposure.js:121`), and every adjustment queues an evaluation (`accounting-corrections.js:75`). None configured means no effect. A budget added later counts API-equivalent cost already recorded in its window and can pause agents at once.
2. **An agent's own daily cost cap**, `runtimeConfig.heartbeat.maxDailyCostCents` (aliases `dailyCostCentsLimit`, `dailySpendCentsLimit`, `dailyBudgetCents`), works **without any budget policy** and stops timer heartbeats (`heartbeat/timer-policy.js:69-72,98-105,126-129`).

The plugin must check both. Separately: new budgets block unpriced usage by default (`budgets.js:205-219,846`), so pricing gateway usage also removes a reason for a future budget to stop work.

### 2.4 Usage data available

- Subscription events carry `input_tokens`, `cached_input_tokens`, `output_tokens` and the model. There is **no cache-write column**.
- Input excludes cache reads and **includes cache writes** (`codex-pricing.js` `counts`; `adapter-claude-local/dist/server/parse.js:139`). Old rows with `receipt_hash is null`, provider `openai` and model not like `openai/%` include cache reads in input: subtract them, as `costs.js:18-22` does.
- **Claude Code reports its own API-equivalent cost.** `claude_local` passes `total_cost_usd`, and per-model `costUSD`, even on a subscription (`parse.js:36-49,143-149`; `execute.js:1127`). The server stores it in `heartbeat_runs.usage_json` (`run-completion.js:496-535`) and ignores it only for the ledger. It already covers cache-write duration and context tiers, so it is the best source for Claude.
- `codex_local` always reports `costUsd: null`, so it needs a rate card. `usage_json.cacheWriteTokens` is optional.
- One run is either one event (`heartbeat:<run>:final`) or one per model (`heartbeat:<run>:model:<i>`, matching `usage_json.usageByModel[i]`), `run-cost-accounting.js:399-422`. Later growth uses `heartbeat:<run>:late:<id>`.

### 2.5 Price sources

- **OmniRoute** `GET /v1/models` with a normal key. `pricing.{input,output,cached,cache_creation}` is USD per 1M tokens. A **combo shows the price of its first visible target only**; `auto/*` combos have none; a missing `pricing` key means unknown. These are list prices even if OmniRoute itself uses a subscription account. Documented in upstream `docs/reference/API_REFERENCE.md`, "Model prices". `/api/usage/*` and `/api/pricing` need a management credential.
- **LiteLLM** `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`: verified HTTP 200, about 6.5 MB, MIT outside `enterprise/`. Has current Claude and OpenAI models, cache read, 5-minute and 1-hour cache write, and long-context tiers. USD per token. Chosen public source.
- **models.dev** `https://models.dev/api.json`: verified, MIT. Reserve source behind the same interface; not built in v1.
- Sources can disagree. Example: for `gpt-5.6-sol`, Paperclip's card says $4/$20 and LiteLLM says $5/$30 per 1M. Show the source on every rate and allow an override.

## 3. Architecture

```
job sync-prices (daily) ── OmniRoute /v1/models, LiteLLM ──> price_snapshots, price_entries
job price-usage (15 min) ─ ctx.db.query(cost_events + heartbeat_runs) ─> priced_events (calculation only)
                          └ if automatic recording is on ─> POST .../adjustments ─> priced_events.state
UI ── usePluginData / usePluginAction ──> worker
UI setup ── browser session ──> Paperclip API (create secret, create key, save plugin config)
```

Follow `paperclip-plugin-azure-devops`: `manifest.json` as source, esbuild scripts, TypeScript with `erasableSyntaxOnly`, `node --test`, embedded Postgres tests, UI kit CSS on host variables. **Do not copy its hard-coded `PLUGIN_SDK_DIR` alias.** Copy `src/scope-retry.ts` (background host calls can be refused while another invocation runs) and the `ConfiguredCompanies` pattern. Pin the current published SDK and `@paperclipai/shared`; check they match the installed host.

**Capabilities:** `companies.read`, `agents.read`, `costs.read`, `access.members.read`, `database.namespace.read|write|migrate`, `jobs.schedule`, `http.outbound`, `secrets.read-ref`, `activity.log.write`, `instance.settings.register`, `ui.page.register`, `ui.sidebar.register`, `ui.dashboardWidget.register`, `ui.detailTab.register`. Remove any the final code does not use.

**coreReadTables:** `cost_events`, `heartbeat_runs`, `agents`, `companies`, `issues`, `projects`.

### Networking

- Public price source: `ctx.http.fetch`.
- Paperclip and OmniRoute are often on private or loopback addresses, so use one module, `src/net/trusted-fetch.ts`, around Node `fetch`, limited to the two origins saved in config:
  - compare the parsed origin exactly; accept `https:`, or `http:` only for a loopback literal
  - reject credentials, path, query or fragment in the configured origin
  - `redirect: "error"`; timeout 15 s; response cap 20 MB
  - fixed list of paths and methods; send each token only to its own origin
  - never log headers, tokens or response bodies. Map failures to error codes.
- This bypasses the host's SSRF guard on purpose, so state it in README and SECURITY.md. No other module may call `fetch` (add a source-scan test). Changing an origin in Settings requires choosing the credential again, so a saved token is never sent to a new host.

### Credentials (config, `secret_ref` only)

| Field | Use | Needed for |
|---|---|---|
| `omnirouteKey` | `GET /v1/models` | Gateway prices from the catalog |
| `paperclipKey` | Adjustments and budget overview | Recording. Viewing works without it. |
| `omnirouteManagementKey` | Optional observed combo mix (T10) | Nothing in v1 core |

The Paperclip key must be a **board** key. Create it with `companyId` set: that limits it to the company and removes instance-admin rights (`middleware/auth.js:345-361`). Key `scopes.actions` is enforced only by the headless routes, so it does **not** narrow this key; say so in the UI. It acts as the user who created it.

Because the worker holds a stronger key than some callers, **every mutating action must check that the acting user is an active owner or admin** of that company, using `actionContext.actor.userId` and `ctx.access.members`. Fail closed. Take the company from host context, never from parameters.

## 4. Pricing rules

### 4.1 Which events

Always filter by `company_id`. Eligible when all are true:

- `cost_cents = 0`, tokens > 0, and a `heartbeat_run_id` is present
- `cost_status='unpriced'`, or `billing_type='subscription_included'`
- run has `cost_accounted_at`, `cost_accounting_pending=false`, and `accountingLateReceiptPending` is not true
- `occurred_at` is older than `settleMinutes` (default 60)
- the event is not already recorded or reversed by the plugin

Events without a run (internal decisions and similar) are out of scope and are counted in the UI as "not covered". `subscription_overage` is real money: show it, never adjust it.

### 4.2 Treatment

| Match | Treatment |
|---|---|
| `subscription_included` | **API-equivalent** |
| `metered_api` with `biller='unknown'` | Per route rule: **Billed estimate** or **API-equivalent**. The operator chooses in setup; there is **no default**, because the plugin cannot tell whether the gateway pays per token or uses a flat subscription. |
| Anything else unpriced | Unpriced until the operator adds a rule |

A route rule is keyed by `(provider, biller, model)`, so `combo-a` and `combo-b` are separate.

### 4.3 Price order (first match wins)

1. Manual override, effective on the event's date.
2. Claude subscription only: cost reported by Claude Code. For `:final`, the first non-null of `cacheAdjustedCostUsd`, `costUsdExact`, `costUsd`. For `:model:<i>`, `usageByModel[i].costUsd`, only if that model equals the event model. Skip if `accountingReceiptUnavailable` or `accountingCaptureFailed` is true, or if it is 0 while tokens > 0.
3. The rule's source: OmniRoute id for gateway usage, LiteLLM for direct provider models. Exact id, then with a trailing `-YYYYMMDD` removed. No fuzzy or family matching.
4. Otherwise **Unpriced**, with a reason: `model_not_found`, `no_price_in_catalog`, `combo_auto`, `mixed_models`, `cumulative_usage`, `invalid_tokens`, `route_not_configured`.

A catalog price of 0 is accepted only if the operator confirms "This model is free"; otherwise it is Unpriced.

### 4.4 Formula

BigInt only; no floats. Reuse the money helpers from `@paperclipai/shared` (`money.js`); if its exports do not allow that, copy them with tests.

```
plain  = input_tokens - cache_write_tokens
cost   = plain*input + cached*cache_read + cache_write*cache_write_rate + output*output_rate
```

Round once, half up, to 7 decimal places of a cent.

- Cache-write count unknown, OpenAI: price all input at the input rate; note "cache writes not reported".
- Cache-write count unknown, Claude rate-card fallback: price all input at the **1-hour cache-write rate** and label it "Upper estimate" (same convention as `anthropic-pricing.js`).
- Cache-read price missing and cached tokens > 0: Unpriced. Never use 0 or the input rate silently.
- Long context: run totals cannot show per-request context, so use the base tier and note "could be higher for long requests". Override available.

Confidence label: **Reported by Claude Code**, **List price**, **Combo estimate**, **Manual**, **Upper estimate**.

### 4.5 Combos

Three choices per route, always labelled as an estimate:

1. **First target** (catalog price). Warn: "OmniRoute gives only the price of the combo's first model. Fallbacks may cost more or less."
2. **Manual rate**: four numbers.
3. **Manual blend**: targets with weights adding to 100%; the result and the inputs are both stored.

An observed mix from OmniRoute call logs is T10, optional.

### 4.6 Versions

Each successful fetch with changed prices makes an immutable snapshot (content hash, source, fetch time). An event uses the snapshot in force at `occurred_at`; if none existed, use the earliest one and show "Priced with rates from <date>". Recorded events are **never repriced automatically**. To correct them: reverse, change the rate, record again. A failed fetch keeps the last good snapshot and shows its age.

## 5. Recording and reversing

Request:

```json
{ "idempotencyKey": "usage-pricing:record:<eventId>:<revision>",
  "expectedCents": "0", "correctedCents": "<exact>",
  "reason": "Usage Pricing: API-equivalent cost of subscription usage. Not billed.",
  "pricing": { "source": "rate_card", "version": "usage-pricing/1:notional:claude-code",
    "evidence": "<source, snapshot date, assumptions; not an invoice>",
    "inputCentsPerMillion": "...", "cachedInputCentsPerMillion": "...",
    "cacheWriteCentsPerMillion": "...", "outputCentsPerMillion": "..." } }
```

- `version` is the marker: `usage-pricing/1:<notional|billed>:<source>[:<snapshot>]`, max 100 characters. It lets any reader separate the two kinds by SQL on `cost_events`, even if plugin tables are lost. Omit the rate fields when Claude Code's cost is used.
- Save the exact request body in `priced_events` with state `writing` **before** sending. Retry by resending the saved body.
- 201: `recorded`. Timeout or 5xx: `uncertain`; resend the same body, which is safe. 409: re-read the event. If its provenance is ours, `recorded`; if someone else changed it, `superseded` and leave it alone. 401 or 403: stop the batch and turn automatic recording off with a visible reason. 429: respect `Retry-After`.
- One writer per company: take a lease row in the plugin schema. One request at a time, about 4 per second, at most 200 per tick, stop at 4 minutes. Resume from the database.
- **Preview token:** Record sends the preview's hash (event ids, amounts, rules). If it no longer matches, refuse with "Usage changed since this preview. Review it again."
- **Reverse:** by date range, kind, agent or whole batch; also by preview then confirm. Use `expectedCents` = the recorded amount and a new idempotency key. If the amount differs now, mark `superseded` and skip. Reversed events are not recorded again automatically.
- Before uninstalling: README says to reverse first if wanted. Uninstall does not reverse.

## 6. Budget safety

Check on every tick, and before every Record:

- policies: `GET /budgets/overview` (`policies[]`, active only)
- `companies.budget_monthly_cents` and `agents.budget_monthly_cents` > 0
- per agent, `runtime_config.heartbeat` daily cost cap (all four names in 2.3)

If any exist, show a warning on the page, widget and settings (text in 7.6), with: **Pause API-equivalent recording**, **Reverse this month's API-equivalent costs**, **Keep recording**. Default is warn only. A setting "Pause API-equivalent recording when a budget or daily cap appears" is available, off by default. If the check itself fails, show "Could not check budgets" and hold recording until it works; do not assume there are none.

Paperclip cannot tell the plugin when a budget is added, so up to one tick can pass before the warning. State this in the README.

## 7. UX

Plain words. Same terms everywhere: **Billed estimate**, **API-equivalent** (tooltip: "What this subscription usage would have cost at API prices. You were not charged this."), **Unpriced**, **Recorded**, **Not recorded**.

### 7.1 Usage pricing page (`page`, route `usage-pricing`, sidebar entry)

```
Usage pricing                              [This month v]  [Refresh]
[banner area: setup / budget / stale prices / errors]

 API-equivalent          Billed estimate         Unpriced
 $0.00                   $0.00                   0 events
 not charged             gateway usage           0 tokens  [Fix]
 
 Subscription value: $X at API prices against $Y a month in fees   (only if a fee was entered)

[ Daily chart: two series, never stacked into one unlabelled total ]

Tabs: By model | By agent | Unpriced | Activity | Prices
Model            Source                     Input  Cached  Output  Cost   Kind            Ledger
claude-opus-...  Reported by Claude Code    ...                    $...   API-equivalent  Recorded
combo-a      Combo estimate (i)         ...                    $...   Billed estimate Not recorded
```

- Row click opens a panel: rates, source, snapshot date, assumptions, formula with numbers, and links to the runs.
- **Unpriced** groups by route and reason, each with one action: "Set price", "Choose how this is billed", or "Not covered".
- **Activity** lists batches: who, when, count, total, and **Reverse**.
- **Prices** lists rates in use, source, age, override, and history. "Set price" opens the editor.
- Periods are UTC, like Paperclip's budgets; say so in a tooltip. Offer this month, last month, 7 days, 30 days, custom.
- Display to 2 decimals; below $0.01 show "<$0.01". Exact value in the tooltip.

### 7.2 First-run setup (`companySettingsPage`, route `usage-pricing`)

A checklist; each step saves by itself and can be revisited. **Steps 1 and 2 are enough to see value without any credential.**

1. **See subscription usage.** No input needed. Shows found usage: "500 subscription runs found. At API prices: $X."
2. **Get list prices.** "Download Claude and OpenAI list prices from LiteLLM once a day." [Download now]
3. **Connect OmniRoute** (only offered if gateway usage exists). Address, then choose an existing company secret or paste a key (creates a secret from the browser session). [Test connection] reports: "Connected. 42 models, 38 with a price. combo-a: priced as its first model, ..." 
4. **How is each route billed?** One question per gateway model: "Does OmniRoute pay per token for combo-a?" *Yes, pay per token* / *No, it uses a subscription* / *Not sure (leave unpriced)*. Then the price choice from 4.5.
5. **Record in Paperclip.** Address (suggest `http://127.0.0.1:<port>`; explain it is the server's own view of the address), then [Create a key for this company] or choose a secret. Explain: "This key can do what you can do in this company. Paperclip cannot limit it to costs only." Then **Preview**.

"Create a key" calls `POST /api/board-api-keys` with `companyId`, a clear name and an expiry (default 1 year), stores the returned token as a secret, and never displays it. If storing fails, revoke the new key.

### 7.3 Preview and record

```
Record costs in Paperclip
Range [All unrecorded v]   Include [x] API-equivalent  [x] Billed estimate

  Will be recorded      1,240 events     $X API-equivalent   $Y billed estimate
  Will stay unpriced       12 events     [See why]
  Skipped                   3 events     still settling, or changed by someone else

Paperclip spend for December goes from $0.00 to $Z.
Budgets: none. Agent daily cost caps: none. Nothing will be paused.
This adds 1,240 entries to the activity log. You can reverse it later.

                                   [Cancel]  [Record 1,240 costs]
```

Progress: "Recording 340 of 1,240", with **Stop** (keeps what is done). Finish: "Recorded 1,238 costs. 2 need attention." with [Show] [Reverse]. Then offer the switch **Record new usage automatically**, off until the first manual recording succeeds.

Reverse confirmation: "Set 1,240 costs back to $0.00?" and, for gateway events, "Paperclip will show these as $0.00 estimated, not as unpriced. This plugin will still list them as unpriced."

### 7.4 Smaller surfaces

- **Dashboard widget:** API-equivalent, billed estimate and unpriced count this month; last sync; one status line; link to the page.
- **Agent tab "Usage pricing":** this month by model, both kinds, and a daily-cap warning if set.
- **Run tab "Usage pricing":** tokens, rate, source, amount, recorded or not. While running: "Priced after the run finishes."

### 7.5 States (build and test each)

| State | Text and action |
|---|---|
| Loading | Skeleton rows; keep old data visible while refreshing |
| No usage | "No agent usage in this period." [Change period] |
| No prices yet | "No list prices yet." [Download prices] |
| Not recorded | "These costs are only shown here. Paperclip's own totals do not include them." [Preview recording] |
| Partly unpriced | "12 events have no price, so the total is incomplete." [Fix] |
| Stale prices (> 7 days) | "Prices are from <date>. The last update failed: <reason>." [Try again] |
| OmniRoute 401 / 403 | "OmniRoute did not accept the key." [Choose another key] |
| OmniRoute unreachable | "Could not reach OmniRoute at <host>. Using prices from <date>." |
| Paperclip key rejected | "Automatic recording is off because Paperclip did not accept the key." [Replace key] |
| Viewer | Read-only page; no Record, Reverse or Settings actions |
| Worker error | Short message, error code, [Try again]; never a stack trace |

### 7.6 Budget warning

> **A budget is set, and it counts API-equivalent costs.**
> $X recorded this month was not charged, but Paperclip counts it toward this budget. It can pause agents.
> [Pause API-equivalent recording] [Reverse this month's] [Keep recording]

For an agent cap: "<Agent> has a daily cost cap. API-equivalent costs count toward it and can stop its scheduled runs."

### 7.7 Quality bar

Keyboard use, visible focus, labels on inputs, tables with headers, no meaning by colour alone, chart data also in a table, `aria-live` for progress, light and dark themes, usable at 380 px. No secret value is ever sent to the browser.

## 8. Data model (`migrations/001_init.sql`)

All tables have `company_id uuid not null`, and every query filters on it. No foreign keys to core tables are needed. Money is `numeric(24,7)` cents, passed as text.

- `price_snapshots`: `id`, `source` (`omniroute|litellm|manual`), `content_hash`, `fetched_at`, `effective_from`, `model_count`. Unique `(company_id, source, content_hash, effective_from)`.
- `price_entries`: `snapshot_id`, `model_key`, `input`, `cache_read`, `cache_write_5m`, `cache_write_1h`, `output` (nullable, cents per 1M), `flags jsonb` (combo, free, has tiers). Primary key `(snapshot_id, model_key)`. Store only models seen in usage or rules, plus the Claude and OpenAI lists.
- `price_overrides`: `id`, `provider`, `biller`, `model`, `effective_from`, `effective_to`, rates, `blend jsonb`, `note`, `created_by`, `created_at`. Edits create a new row.
- `route_rules`: `provider`, `biller`, `model`, `treatment` (`billed|notional|ignore`), `price_mode` (`catalog|override`), `price_key`, `confirmed_free`, `updated_by`. Unique per route.
- `priced_events`: `cost_event_id` (unique with company), `run_id`, `agent_id`, `occurred_at`, `kind`, `amount_cents` (null when unpriced), `confidence`, `reason_code`, `snapshot_id`, `calc jsonb`, `calc_hash`, `state` (`calculated|unpriced|writing|recorded|uncertain|superseded|reversing|reversed`), `revision`, `batch_id`, `request_body jsonb`, `adjustment_id`, `last_error`, `updated_at`. Indexes on `(company_id, occurred_at)` and `(company_id, state)`.
- `batches`: `id`, `kind` (`record|reverse`), `trigger` (`manual|auto`), `requested_by`, `preview_hash`, `filters jsonb`, counts, totals, `status`, timestamps.
- `sync_state`: `key`, `value jsonb`, `updated_at`; also holds the writer lease.
- `subscription_fees`: `provider`, `monthly_cents`, `currency`, `note`. Optional and typed in by the user, because `ai_subscriptions` is not readable.

Display totals from live `cost_events` joined to `priced_events` in worker memory, so a change made elsewhere shows. Plugin SQL limits: one statement per call, `public.`-qualified tables, every parameter used, and `execute` cannot reference `public`.

## 9. Source layout

```
src/worker.ts  config.ts  host.ts  scope-retry.ts  errors.ts
src/net/trusted-fetch.ts
src/sources/{types,omniroute,litellm,manual}.ts     PriceSource { id; fetch(): Snapshot; lookup() }
src/pricing/{money,classify,resolve,calculate}.ts   pure functions, no I/O
src/ledger/{client,recorder,reverse,budget-check}.ts
src/store/*.ts   src/data.ts   src/actions.ts
src/ui/{index,Page,Settings,Preview,Widget,AgentTab,RunTab,PriceEditor,kit}.tsx
migrations/  scripts/  tests/  docs/
```

## 10. Tasks

Each task ends with typecheck, tests and a commit. Commits use the personal GitHub identity `mzaferyahsi` and its noreply address, set in the repo's local git config. Check `gh api user` shows that account before creating the repo or pushing.

| # | Task | Done when |
|---|---|---|
| T0 | **Gate, read-only.** Scaffold and install in a disposable `paperclipai test-drive` instance. Confirm: SQL read of `cost_events` joined to `heartbeat_runs`; `usage_json.costUsd` present on a Claude subscription run; Node `fetch` from the worker to loopback; adjustment and reversal on seeded `subscription_included` and `unpriced` events; company-scoped board key accepted | Written results in `docs/verification.md` with no private data. If `costUsd` is absent, use the rate-card fallback and tell the user. If anything else fails, stop and report. |
| T1 | Repo, manifest, build, CI, manifest validation, migration | Installs and enables; CI green |
| T2 | Money and calculation, pure | Table tests pass |
| T3 | Sources and snapshots; `sync-prices` job | Fixtures parse; failure keeps last good |
| T4 | Classify and resolve; `price-usage` job, no writes | Correct result for every reason code |
| T5 | Page, tabs, details, widget, agent and run tabs | All states in 7.5 |
| T6 | Settings: checklist, tests, route rules, price editor | A new user reaches step 2 with no credential |
| T7 | Recorder, budget check, preview, progress | Crash, timeout and 409 tests pass |
| T8 | Reverse; automatic recording | Round trip restores totals |
| T9 | README, SECURITY, CHANGELOG, screenshots with sample data; accessibility pass; security review | Release checklist done |
| T10 | Optional: observed combo mix via `GET /api/usage/call-logs` with a management key; read model, combo and token fields only, never prompts | Blend shown with sample size and dates; falls back cleanly |

Usable without writes after T6. Do not install on the live instance, or record anything there, without the user's go-ahead. The first live Record is the user's click.

## 11. Tests

**Never run Paperclip's own `cli/` tests: they uninstall the live service.** Run only this repo's tests. Use a disposable instance, never the live database.

- **Calculation:** each formula line, rounding, very large counts, cache writes above input, legacy OpenAI rows, dated model ids, zero and missing prices, blends not adding to 100%.
- **Contract:** parse request bodies with `adjustCostSchema` from `@paperclipai/shared`; validate the manifest with `pluginManifestV1Schema`; run our SQL through the same rules as `plugin-database.js`.
- **Postgres:** minimal copies of the core tables; settling filter, company isolation, unique keys, lease, resume.
- **Fake Paperclip API:** 201, replay, 409 ours, 409 foreign, 401, 429, 500, and a timeout after commit. Assert one adjustment per event in every case.
- **Fake OmniRoute:** priced model, combo, `auto/*`, no `pricing`, price 0, 401, oversized body, redirect.
- **Security:** viewer and other-company callers refused; redirects and other origins refused; origin change drops the credential; seeded fake tokens never appear in logs, errors, activity, database or UI data; source scan finds `fetch` only in `trusted-fetch.ts` and the UI API module.
- **Budget:** policy, monthly budget, each cap name, and check failure.
- **UI:** each state; keyboard run through setup and preview; 380 px; dark theme.
- **End to end in the disposable instance:** seed, preview, record, compare Paperclip's cost summary with the preview, confirm no findings from `GET /accounting/inspect` that were not there before, reverse, compare again.

## 12. Limits

1. The plugin cannot read existing AI connections' credentials. A secret must be chosen once.
2. Recording needs a board key that cannot be limited to costs.
3. Built-in Costs and dashboard totals mix API-equivalent and billed cost. Only the plugin separates them, and it cannot add anything inside the Costs page.
4. Gateway events cannot be returned to `unpriced` after recording.
5. Late usage for a run already recorded needs manual reconciliation in Paperclip. The settling delay makes this rare.
6. Gateway cost is always an estimate: OmniRoute's catalog gives the first target only, its cost header is not available for streaming, and runs carry no id to match with OmniRoute's logs.
7. Prices before the first snapshot are unknown, so history uses the first snapshot, except where Claude Code reported a cost.
8. List prices exclude discounts, tax, tool fees, service tiers and long-context surcharges.
9. A plan's rate limits mean API-equivalent cost is a comparison, not money saved.
10. Each recorded cost adds an activity entry.
11. Reads depend on core table columns and the accounting API, which can change. On start, check them and show "This Paperclip version is not supported yet" instead of guessing.
