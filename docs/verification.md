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

## End to end, in the disposable instance

With a fake OmniRoute on loopback, the real LiteLLM list and seeded runs, driven through the UI in headless Chrome:

| Step | Result |
|---|---|
| Setup: download prices, save the OmniRoute key, test, answer route questions, create a Paperclip key | Works |
| Preview, then record 54 costs | Preview's "month after" $40.07 equals Paperclip's cost summary |
| Automatic recording, run by triggering the `price-usage` job on a new run | Recorded; summary rose by exactly that cost |
| Reverse | Summary back to $0 for the reversed costs |
| `accounting/inspect` | No findings after record and after reverse |
| axe-core (WCAG 2.0/2.1 A and AA) on the plugin's part of each view | One finding (unfocusable scroll area at 380px), fixed |
| Keyboard | Escape closes dialogs; arrow keys move between tabs |
| 380px width | No page-level horizontal scroll; wide tables and the chart scroll inside themselves |

Not covered: a screen reader, browsers other than Chrome, a non-admin user in an authenticated deployment (covered by tests only), and a real OmniRoute.

The LiteLLM download failed as "unreachable" three times in this environment and succeeded on the next attempts. The cause was not identified; the download now retries once.

## Where the build differs from the plan

- `priced_events` holds only rows the plugin wrote or tried to write. Prices are computed when they are read, so a rule change shows at once and there is no stale calculation to reconcile. A `failed` state was added for requests Paperclip refuses (400 and similar).
- The `companies.read`, `agents.read` and `costs.read` capabilities are not requested; the plugin reads those tables through `coreReadTables`.
- Scheduled jobs visit the companies found in the plugin's own `sync_state` table, so no `ConfiguredCompanies` pattern is needed.
- The run view of this Paperclip build shows plugin toolbar buttons but no run detail tabs, so the planned run tab is a "Usage pricing" button that opens a dialog. This adds the `ui.action.register` capability.
