# Verification

All checks ran against a disposable `paperclipai test-drive` instance with its own home, data directory, embedded database and ports, with made-up data. Paperclip git build `2026.1106.0+5140`, plugin SDK `2026.1221.0`.

## T0 gate

| Check | Result |
|---|---|
| Plugin SQL reads `cost_events` joined to `heartbeat_runs`, plus `agents.runtime_config` | Works |
| Node `fetch` from the worker to a loopback address | Works (200) |
| Company-scoped board key (`POST /api/board-api-keys` with `companyId`) | Accepted by the accounting adjustment and budget overview routes; a bad token gets 401 |
| Adjustment on a seeded `subscription_included` event | 201; `estimated`, `billing_type` unchanged, our `pricing_provenance.version` |
| Adjustment on a seeded `unpriced` `metered_api` event | 201; `estimated` |
| Replay with the same key and body | 201, same adjustment |
| Same key, different body; new key, stale `expectedCents` | 409 in both cases |
| Reversal, subscription | back to $0, `reported` |
| Reversal, gateway | back to $0, stays `estimated` (cannot return to `unpriced`, as planned) |
| `accounting/inspect` after record and reverse | no findings |
| `ctx.access.members.list` | lists the local board user as active owner |
| `ctx.db.execute` with `insert ... select from jsonb_to_recordset ... on conflict` | accepted |
| `usage_json.costUsd` on a real Claude subscription run | **Not verified**: the disposable instance has no Claude subscription. The adapter source passes `total_cost_usd` through. If it is absent, the LiteLLM rate card is used and labelled "Upper estimate". |

## Where the build differs from the plan

- `priced_events` holds only rows the plugin wrote or tried to write. Prices are computed when they are read, so a rule change shows at once and there is no stale calculation to reconcile. A `failed` state was added for requests Paperclip refuses (400 and similar).
- Scheduled jobs visit the companies found in the plugin's own `sync_state` table, so no `ConfiguredCompanies` pattern is needed.
- The run view of this Paperclip build shows plugin toolbar buttons but no run detail tabs, so the planned run tab is a "Usage pricing" button that opens a dialog. This adds the `ui.action.register` capability.
