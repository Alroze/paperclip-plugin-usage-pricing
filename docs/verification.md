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

## 0.2.0: the rebuilt setup

Run on 2026-12-23 against the same Paperclip build, in a disposable instance with its own home, data directory, embedded database and ports: mainly `authenticated` mode, reached through a small sign-in proxy on a different port that redirects any request without its cookie, with the server on a non-default port. Users, companies, runs, AI connections and the gateway were made up; the gateway was a fake OmniRoute on loopback. The LiteLLM list was real.

### Gate

| Check | Result |
|---|---|
| Worker finds the server from its parent's sockets in `/proc` | Works; the address was found on a non-default port with nothing entered |
| `context_snapshot` read through plugin SQL | Works |
| A shared AI connection's key resolves for the plugin | Works: **Connect gateway** was one click, with no new secret |
| The same in the official container image | **Not run** |

### Upgrade from 0.1.0

0.1.0 was installed, configured by hand (two keys, a loopback address, a rule, 30 costs added, automatic adding on) and upgraded in place. The plugin stayed `ready` with no approval hold, the config was unchanged, the settings page showed both cards as working, and a new run was added automatically.

### Flows driven in headless Chrome

| Flow | Result |
|---|---|
| First visit, company with no usage, then subscription usage only | Prices download without a click; amounts appear |
| Gateway: one click with a shared connection; several connections; personal connection with pasted key; nothing found | Works |
| Gateway: wrong key, nothing listening, `http` to a public host, address with a path | Explained; no secret or config left behind |
| Create access key, preview, add 33 costs, turn on automatic adding | Works. The token was not in the page or browser storage, and the only later request carrying it was the one saving the secret |
| Creating the key with the secret or the config write failing (simulated) | Key and secret removed; live key and secret counts unchanged |
| Renew; revoked key shown and replaced; turn off; reverse first; disconnect and reconnect gateway | Works |
| Non-instance admin; instance admin without an owner or admin role; viewer | Buttons disabled with the reason; a viewer is told Paperclip does not allow plugin data |
| `local_trusted` mode | Create key, preview, add 24 costs and turn off work; no key or secret left |
| axe-core (WCAG 2.0/2.1 A and AA) on the settings page, Advanced and the Usage pricing page, 1100px and 380px, light and dark | No violations |
| Keyboard: Tab order of the settings page | All controls reached |

The states "address not found" and "key about to expire" were rendered by altering the plugin's responses in the browser; the host did not produce them.

Found and fixed during this run: the three second limit on the health check was too short for a loaded server (6 seconds per answer), which made the address look unreachable.

Not covered: a real OmniRoute, macOS and Windows, a container deployment, a server bound only to a non-loopback address (unit tests only), a screen reader, and browsers other than Chrome.

## 0.1.0: end to end

The first version was driven the same way: 54 costs added with the preview's "month after" equal to Paperclip's cost summary, automatic recording and reversal checked, `accounting/inspect` clean. The LiteLLM download failed as "unreachable" three times in that environment and then succeeded; the cause was not identified and the download retries once.

## Where the build differs from the plan

- `priced_events` holds only rows the plugin wrote or tried to write. Prices are computed when they are read, so a rule change shows at once and there is no stale calculation to reconcile. A `failed` state was added for requests Paperclip refuses (400 and similar).
- The `companies.read`, `agents.read` and `costs.read` capabilities are not requested; the plugin reads those tables through `coreReadTables`.
- Scheduled jobs visit the companies found in the plugin's own `sync_state` table, so no `ConfiguredCompanies` pattern is needed.
- The run view of this Paperclip build shows plugin toolbar buttons but no run detail tabs, so the planned run tab is a "Usage pricing" button that opens a dialog. This adds the `ui.action.register` capability.
