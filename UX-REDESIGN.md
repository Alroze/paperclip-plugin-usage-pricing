# Setup redesign

Replaces section 7.2 of `PLAN.md` (the five-step checklist) and changes sections 3 (credentials) and 4.2 (no billing default). Pricing maths, recording, reversing and budget checks stay as they are.

Server paths are relative to the installed `@paperclipai/server/dist/`. Line numbers move between versions; re-check on upgrade.

## 1. What is wrong today

| Feedback | Cause in the current code |
|---|---|
| Too complex | Five steps, an Options card and up to about 20 controls, plus a billing question and a price form for every gateway model. All of it is visible at once. |
| Cannot create the access secret | A button exists ("Create a key for this company"), but it is secondary, sits below an address, a secret picker and a paste box, and never says that it creates and saves the secret. |
| Address not automatic | The page guesses `http://127.0.0.1:<browser port, or 3100>`. Behind a reverse proxy the browser has no port, so it guesses 3100. **This is wrong whenever the server listens elsewhere.** Nothing tests the address, so the error only shows up later, in Preview. |
| No explanations | Hints describe fields, not purpose. Nothing says what happens if an item is skipped. |
| Leftovers after a failure | If saving the plugin config is refused after the key and secret were created, both stay behind (`ui/api.ts` only undoes a failed secret). |

## 2. Result

One screen, two optional buttons, no required fields.

| Company | What the person does |
|---|---|
| Subscription usage only | Nothing to see costs. One click to set up recording, then Preview and Record. |
| Gateway on a **shared** AI connection | The same, plus one click to connect the gateway. |
| Gateway on a **personal** AI connection | The same, plus pasting the gateway key once (section 4.4 explains why). |

| Today's control | New behaviour |
|---|---|
| Download list prices | Automatic the first time an owner or admin opens the page, then daily. Off switch in Advanced. |
| Paperclip address | Detected by the worker. No field unless detection fails. |
| Paperclip key: picker, paste, create | One button that does everything. |
| OmniRoute address | Taken from the AI connection. Field only if not found. |
| OmniRoute key | Shared connection's saved key, or paste once. |
| Test connection | Runs as part of connecting. |
| Billing question per model | One sentence with a default and **Change**, for the whole gateway. Per-model exceptions in Advanced. |
| Price choice per model | Catalog price by default. Exceptions are set on the Usage pricing page, **Unpriced** and **Prices** tabs, which already have an editor. |
| Subscription fees | Read from Paperclip. Typed fees stay in Advanced as a fallback. |
| Two pause switches, settle delay | Advanced, with their current defaults. |

## 3. Screen

Width 720 px, one column, cards in this order. One primary button on the page at a time: the first unfinished card's. On 380 px, buttons go full width under the text.

```
Usage pricing                                        [Open usage pricing]
Paperclip shows $0 for subscription and gateway usage. This plugin works
out what that usage is worth. Nothing in Paperclip changes until you
approve a preview.

┌ Subscription usage ─────────────────────────────────────── ✓ Working ┐
│ $X at API prices, from N runs. You were not charged this.            │
│ This is what your Claude and Codex subscription runs would have      │
│ cost if you paid per token. There is nothing to set up.              │
└──────────────────────────────────────────────────────────────────────┘
┌ Gateway usage ───────────────────────────────────────────── Optional ┐
│ N runs went through your AI gateway. Paperclip does not know their   │
│ price. Connect the gateway to read its price list.                   │
│                                                                      │
│ Found: "<connection name>" at <gateway host>                         │
│ [Connect gateway]                              Use a different one   │
│                                                                      │
│ If you skip this: gateway usage stays Unpriced unless its model is   │
│ on the public price list.                                            │
└──────────────────────────────────────────────────────────────────────┘
┌ Add costs to Paperclip ──────────────────────────────────── Optional ┐
│ Put these amounts into Paperclip's own cost totals, so the Costs     │
│ page and dashboard show them too.                                    │
│                                                                      │
│ [Create access key and preview]                                      │
│ Creates a Paperclip key and saves it as a company secret. You do     │
│ not need to copy anything. You see a preview before anything is      │
│ written.                                          What can it do?    │
│                                                                      │
│ If you skip this: costs are shown only in this plugin.               │
└──────────────────────────────────────────────────────────────────────┘
▸ Advanced
```

The status chip at top right always has text, never colour alone: `Working`, `Optional`, `Connected`, `Needs attention`, `Loading`.

### 3.1 Subscription usage

| State | Copy |
|---|---|
| Working | As drawn |
| Prices downloading | "N subscription runs found. Getting public list prices…" |
| Some unpriced | "$X at API prices so far. N runs have no price yet." [See which] (opens the Unpriced tab) |
| No usage | "No subscription runs yet. Amounts appear here after an agent on a subscription finishes a run. There is nothing to set up." |
| Download failed, never succeeded | Chip `Needs attention`. "Could not download the public price list: <reason>. Claude costs may still appear, because Claude Code reports its own. The plugin tries again every day." [Try again] |
| Download failed, older list kept | "Using prices from <date>. The last update failed: <reason>." [Try again] |

### 3.2 Gateway usage

Hidden when there is no gateway usage. If a gateway connection exists without usage, also hidden.

| State | Copy and controls |
|---|---|
| Found, key can be reused | As drawn. Under the button: "Uses the key already saved for this connection, only to read the list of models and prices." |
| Found, personal connection | "Found: "<name>" at <host>. Its key belongs to a personal connection, so the plugin cannot use it. Paste a gateway key once; it is saved as a company secret." Field **Gateway key** (password type), [Connect gateway] |
| Not found | "We could not find the gateway's address." Fields **Gateway address** (hint: "The address of your OmniRoute server, for example https://gateway.example.com") and **Gateway key** (hint: "A normal API key from OmniRoute. An admin key is not needed."), [Connect gateway] |
| Several found | One radio list, "Which gateway do your agents use?", with the one seen in recent runs selected |
| "Use a different one" | Opens the Not found form plus **Use a saved secret instead**, which shows the secret picker |
| Working | Button text: "Connecting…". Card `aria-busy`, status announced. |
| Connected | Chip `Connected`. "Reading prices from <host>. N of M models your agents used have a price. Updated <date>." then the billing sentence (3.3). Link: Disconnect |
| Partly priced | Chip `Connected`. "These models have no price: <up to 3 names>, and N more. Their usage stays Unpriced." [Set a price] (Unpriced tab). For `auto/*`: "<name> picks a model for each request, so it has no fixed price." |
| Combos | Hint: "Some of these are combos. OmniRoute gives only the price of a combo's first model, so the real cost may differ." |
| Key refused | "The gateway did not accept this key. Nothing was saved." with the key field shown |
| Not reachable | "Could not reach <host> from the Paperclip server. Check that the server can open this address, not only your browser." [Try again] [Use a different address] |
| Not a gateway | "<host> answered, but not with a model list. Check that this is the OmniRoute address." |
| Later failure | Chip `Needs attention`. "The gateway stopped accepting the key on <date>. Using prices from <date>." [Replace key] |

### 3.3 Billing: a default, not a question

Shown inside the connected card, and in the first Record preview:

> **Counted as: pay per token** (assumed). Paperclip records this usage as pay per use, so it is shown as **Billed estimate**. [Change]

Or, when detected:

> **Counted as: subscription** (from the model name). These models run on a subscription account in OmniRoute, so the amount is shown as **API-equivalent**: what it would have cost, not what you paid. [Change]

**Change** opens:

> **How do you pay for the models behind this gateway?**
> ( ) Per token. You get a bill based on usage. Shown as Billed estimate.
> ( ) A flat subscription, such as Claude Max or ChatGPT. Shown as API-equivalent, not as money spent.
> ( ) Do not price this usage. It stays Unpriced.
> This only changes the label and which total the amount goes into. The amount is the same.
> Costs already added to Paperclip keep their label. Reverse and record them again to change it.
> [Save] [Cancel] · Different for some models? Set it per model (opens Advanced)

If several models differ: "**Counted as:** pay per token for N models, subscription for M models. [Change]".

Rules, first match wins:

1. A saved per-model rule.
2. A saved answer for the whole gateway.
3. Model id starts with a known OmniRoute subscription prefix: `cc/`, `claude/`, `cx/`, `codex/`, `gh/`, `github/`, `cu/`, `cursor/`. These are OAuth providers in OmniRoute's `src/shared/constants/providers/oauth.ts`. Keep the list short; do not guess for other prefixes.
4. Pay per token, because Paperclip stored `billing_type = metered_api`.

Rules 3 and 4 are assumptions. **Automatic recording skips gateway usage whose label is only assumed** until someone has either pressed Change and saved, or recorded a preview showing the sentence. This also protects existing installs, where unanswered routes would otherwise start being recorded after the upgrade.

### 3.4 Add costs to Paperclip

**What can it do?** opens in place:

> The key lets this plugin act as you, in this company only. Paperclip has no "costs only" key, so it could do anything you can do here. The plugin uses it for two things: reading budgets and correcting $0 costs. It expires after one year, and you can revoke it here at any time.

| State | Copy and controls |
|---|---|
| Not set up | As drawn |
| Working | Button shows the current step: "Creating key…", "Saving secret…", "Testing…". Then the preview opens by itself. |
| Ready, nothing recorded | Chip `Connected`. "Ready. Nothing has been added yet." [Preview costs] |
| Recorded | "N costs added, $X. Last added <date>." [Preview new costs]. Switch **Add new costs automatically**, hint "Checks every 15 minutes and waits until a run has settled. You can turn it off or reverse costs at any time." |
| Nothing to add | "Everything that has a price is already added." |
| Key details line | "Access key created by <name>, expires <date>." Links: Renew, Turn off |
| Expires within 30 days | Chip `Needs attention`. "The access key expires on <date>. After that, new costs are no longer added." [Renew key] |
| Key refused | Chip `Needs attention`. "Paperclip no longer accepts the access key. It may have expired or been revoked. Adding costs is paused; nothing is lost." [Create a new key] |
| Budget exists | The existing warning from `PLAN.md` 7.6 |

Errors while setting up. Each one undoes the steps already done, then says so:

| Failure | Copy |
|---|---|
| Not signed in | "Your session has ended. Sign in again, then try once more." |
| Key refused by Paperclip | "Paperclip did not create the key: <reason>. Nothing was changed." |
| Secret not saved | "The key could not be saved as a secret, so it was revoked. Nothing was changed." [Try again] |
| Settings not saved | "The plugin settings could not be saved, so the key and its secret were removed." [Try again] |
| Undo also failed | "Setup failed and the new key could not be removed. Revoke "<key name>" in your Paperclip API keys." |
| Address not found | "The key is saved, but the plugin cannot reach Paperclip from the server." Then the only address field: **Paperclip address**, hint "The address the Paperclip server uses to reach itself, usually http://127.0.0.1 and a port. This can differ from the address in your browser." [Test and save] |

**Turn off** asks: "Stop adding costs and revoke the key? Costs already added stay in Paperclip. To remove them, reverse them first." [Reverse costs first] [Turn off] [Cancel]

### 3.5 Who can do this

Check once on load and explain it before a button is pressed.

| Person | Copy |
|---|---|
| Company owner or admin **and** instance admin | Full page |
| Owner or admin only | Buttons disabled. "Paperclip lets only an instance admin save plugin keys. Ask an instance admin to open this page." The billing choice and automatic switch still work. |
| Instance admin, not owner or admin here | "You manage this Paperclip, but you are not an owner or admin of this company. The key would have no access. Ask an owner to add you." |
| Everyone else | "You can view this page. An owner or admin can change it." |

### 3.6 Advanced (collapsed)

Intro: "The defaults work for most companies."

| Item | Default | Explanation shown |
|---|---|---|
| Public price list | On | "Downloads public Claude and OpenAI prices from LiteLLM once a day. No company data is sent. If off, runs that do not report their own cost stay Unpriced." |
| Billing per model | Follows gateway | Table: model, Counted as, price in use, [Change] |
| Wait after a run | 60 minutes | "Late usage cannot be added to a run after its cost is recorded, so the plugin waits. Shorter waits risk incomplete costs." |
| Never add API-equivalent amounts | Off | "Keeps amounts you were not charged out of Paperclip's totals. They stay visible in this plugin." |
| Stop when a budget appears | Off | "Paperclip counts these amounts toward budgets, which can pause agents. If on, adding API-equivalent amounts stops when a budget or daily cap is found." |
| Subscription fees | From Paperclip | "Used only to compare your fee with the API-equivalent." Fields appear only for a provider Paperclip has no USD price for. |
| Connections | Detected | Read-only addresses in use, with **Change** for each. Secret names shown, never values. |

## 4. How it works

### 4.1 Creating the board key from the page

**Possible.** The page runs in the person's session on the same origin, and the UI's content policy allows `connect-src 'self'` (`ui-content-security-policy.js:121`). Three calls do it:

| Step | Endpoint | Who may call it | Evidence |
|---|---|---|---|
| Create key | `POST /api/board-api-keys` `{name, companyId, expiresAt}` | Any signed-in board user with write access to the company. Refused for cloud support sessions. Returns the token once. | `routes/access.js:2277-2392`, `services/board-auth.js` `createNamedBoardApiKey` |
| Store it | `POST /api/companies/:id/secrets` `{name, value, description}` | Board user of the company, not a viewer, not an agent. Duplicate names give a conflict. | `routes/secrets.js:767-799`, `routes/authz.js:190-242`, `services/secrets.js:2091-2104` |
| Bind it | `POST /api/plugins/:key/config` | **Instance admin.** Replaces the whole config and all its secret bindings. | `routes/plugins.js:1951-2010` |
| Revoke | `DELETE /api/board-api-keys/:keyId` | **Only the user who created it.** Others get 404. | `routes/access.js:2393-2416`, `services/board-auth.js` `revokeBoardApiKey` |
| Replace value | `POST /api/secrets/:id/rotate` | Board user of the company | `routes/secrets.js:881-908` |

- **Cross-site protection:** session writes need a trusted `Origin` or `Referer`. The browser sends it (`middleware/board-mutation-guard.js`, `boardMutationGuard`).
- **Expiry:** omitted means 30 days (`BOARD_API_KEY_TTL_MS`, `services/board-auth.js:14`); an explicit date or `null` (never) is accepted (`shared/dist/validators/access.js:51-55`). Use 365 days.
- **Company scope:** with `companyId`, the key loses instance-admin rights and keeps only that company's membership (`middleware/auth.js`, `authenticatedBoardKey` branch). If its creator is not a member, the key reaches nothing. Hence the third row in 3.5.
- **Cannot be narrowed to costs:** a key with action scopes is refused on ordinary company routes (`routes/authz.js:214-224`), so a scoped key would not work at all.
- **It follows its creator:** if that person leaves the company, the key stops working. The "Key refused" state covers this.
- **Visibility:** the token exists in page memory between the first two calls. It is never rendered, logged, stored in the browser or sent to the plugin worker. It is visible in the browser's own developer tools, as with any response.

Sequence for **Create access key and preview**:

1. Check rights with `GET /api/cli-auth/me` (`isInstanceAdmin`, `memberships`, `source`; `routes/access.js:2206`) and the worker's `whoami`. In local mode (`source: local_implicit`) treat the user as instance admin. Stop here if not allowed.
2. Create the key: name `Usage Pricing plugin <8 random characters>`, `companyId`, one year.
3. Create the secret: name `Usage Pricing: Paperclip access`. On a name conflict, add ` 2`, ` 3`, and so on. Description: "Lets the Usage Pricing plugin add costs. Created by the plugin's settings page."
4. Re-read the config with `GET /api/plugins/:key/config`, change only `paperclipKey`, and save. Do not save from stale page state.
5. Call the worker action `paperclip.connect` with `{keyId, secretId, expiresAt}`. It stores these non-secret details with the acting user's id, detects the address (4.2), reads the budget overview with the key, and clears `paperclipRejected`.
6. Open the preview.

Failure in step 3 revokes the key. Failure in step 4 deletes the secret and revokes the key. A failed address check in step 5 keeps them and shows the address field, because the key itself is fine.

**Renew:** create a key, rotate the existing secret, run `paperclip.connect`, then revoke the old key. The binding uses `latest`, so config does not change. `drain` compares secret ids to decide that a key was rejected, so clearing `paperclipRejected` in step 5 is required here. If the old key belongs to someone else: "The new key works. The old one was created by <name>, who can revoke it."

**Turn off:** switch automatic recording off, revoke the key, remove it from the config, delete the secret. If the person did not create the key, delete the secret and show the same sentence about revoking.

### 4.2 Paperclip address

The worker needs the **server's own local address**, not the public one. A sign-in proxy in front of the public address answers server requests with a redirect or a login page, and the plugin refuses redirects.

Paperclip does not hand this address to plugins. It sets `PAPERCLIP_LISTEN_HOST` and `PAPERCLIP_LISTEN_PORT` in its own process (`index.js:881-885`), but workers get a minimal environment without them (`services/plugin-worker-manager.js:2197-2211`, `services/plugin-loader.js:130-141`). No API returns it either.

New worker module `src/net/self-address.ts`, tried in order:

1. **Ask the operating system (Linux, including containers).** The worker is a direct child of the server. Read the listening sockets of `process.ppid` from `/proc/<ppid>/net/tcp`, `tcp6` and `/proc/<ppid>/fd`. This gives the real port and proves that the listener is this Paperclip. Wildcard binds become `127.0.0.1` or `[::1]`.
2. **Ask the page (macOS, Windows, or `/proc` not readable).** Try loopback on the browser's port, then 3100 to 3110.
3. **The browser's own origin**, only if it is `https`.
4. Show the address field.

Accept a candidate only if `GET /api/health`, sent **without** a token, returns JSON with `status` and `deploymentMode` or `bootId`. For 2 and 3, also compare with the health data the page read in its own session: `bootId` when both have it (signed-in and local-mode responses include it), otherwise a non-null `commit` (public in every response, `routes/health.js:44-48` and the handler). No match means the token is not sent.

If the server listens only on one non-loopback address, the result is plain `http` to an address of the same machine. Allow that only when step 1 found it **and** it is in `os.networkInterfaces()`; that traffic does not leave the host. Paperclip's hostname guard accepts such requests (`middleware/private-hostname-guard.js`, `isDirectLocalApiRequest`).

Keep the result in memory, not in config. Detect again when the worker starts and once after a connection failure, because the server can move to a free port at startup.

`paperclipUrl` becomes an optional override. `credentialProblem` must accept "key without address" as automatic. An existing loopback override is ignored when detection succeeds, which repairs installs that saved the wrong guess; any other override is respected.

Checked with a server on a non-default loopback port: it was found, and its health endpoint answered without a token. Not yet checked: containers, macOS, Windows, non-loopback binds. Results are in `docs/verification.md`.

### 4.3 Gateway address

1. The worker returns the connection ids seen on gateway runs, from `heartbeat_runs.context_snapshot -> 'aiConnection' ->> 'connectionId'` (written in `services/heartbeat/execution-configuration.js:692`). The plugin already has read access to this table. Read only that one value.
2. The page calls `GET /api/companies/:id/ai-connections` (`routes/ai-connections.js:189-249`). Each connection has `routing.kind` and, for `gateway` and `local`, `routing.baseUrl` (`shared/dist/ai-provider-routing.js:48-129`).
3. Match by connection id; otherwise offer every `gateway` or `local` connection.
4. Remove a trailing `/v1` and use the origin. If another path remains, show the address field and explain: "This gateway uses a path. Enter an address without one, or set prices by hand."

The list contains only connections this person may use, so a colleague's personal connection is not found. That leads to the "Not found" form.

Paperclip allows plain `http` to a private network address for `local` connections. The plugin refuses it today. Allow it for the gateway when the host is a private IP address, and show: "This connection is not encrypted. Paperclip already uses it this way." Update `SECURITY.md`.

### 4.4 Gateway key

| Connection | Can its key be reused? | Why |
|---|---|---|
| Shared | Yes, one click | Stored as a company secret named `ai-<grantId>` (`services/ai-connections.js:614`). The connection list gives `grantId`, and `GET /api/companies/:id/secrets` gives the id. The page never sees the value. |
| Personal | **No** | Stored as a user-scoped secret, which plugins cannot resolve (`services/secrets.js:1313-1317`) and which is not in the company list. |
| Older, adopted credentials | Not detected | The secret has another name. Offer paste or the picker. |

Reuse needs the click, because it gives the plugin access to an existing key. When someone reconnects the AI connection, the plugin follows the new value.

A pasted key is saved as `Usage Pricing: gateway key`. Save the config, then run the test. If the gateway refuses the key, restore the previous config and delete the new secret, so "Nothing was saved" is true.

### 4.5 Prices without a gateway connection

For gateway models without an OmniRoute price, also try the public list by **exact** model id. Some companies then need no gateway connection at all. Prefixed ids and combos still need it. Show the source as today.

### 4.6 Subscription fees

`GET /api/companies/:id/costs/subscriptions` returns accounts with `price.monthlyCents`, `currency` and `source` (`routes/costs.js:136`, `services/subscription-report.js`). The page reads it in the person's session and sums active USD accounts per provider. Fees typed earlier are used only where Paperclip has none.

## 5. Changes by file

| File | Change |
|---|---|
| `src/ui/Settings.tsx` | Rewrite: three cards and Advanced. Remove `Step`, `Connection`, `RouteQuestion`. |
| `src/ui/api.ts` | Rights check, connection list, key create, renew and revoke with undo, config read-then-merge, fees |
| `src/ui/Preview.tsx` | Billing sentence; rename the switch to "Add new costs automatically" |
| `src/ui/Page.tsx` | Banners link to the matching card (`#gateway`, `#recording`) |
| `src/net/self-address.ts` | New (4.2) |
| `src/net/trusted-fetch.ts` | `GET /api/health` without a token; the two narrow `http` exceptions |
| `src/ledger/client.ts`, `src/config.ts` | Automatic Paperclip address |
| `src/pricing/classify.ts`, `resolve.ts` | Billing rules in 3.3; exact-id fallback in 4.5 |
| `src/ledger/recorder.ts` | Automatic recording skips assumed labels |
| `src/settings.ts` | `litellmEnabled` default on, but keep an explicit saved "off"; add `gatewayBilling` and `gatewayBillingConfirmed` |
| `src/actions.ts`, `views.ts` | `setup.begin`, `paperclip.connect`, `paperclip.disconnect`, `gateway.billing`; setup view returns the states above |
| `README.md`, `SECURITY.md`, `PLAN.md` | New setup, address detection, `http` exceptions, billing default |

No new plugin capability, config field or migration is needed. That matters: an upgrade that adds a capability is held for approval (`services/plugin-lifecycle.js`, `addedCaps`).

Existing installs keep saved keys, rules, overrides and fees. A company that already works shows two `Connected` cards.

## 6. Build order

| # | Task | Done when |
|---|---|---|
| U0 | **Gate**, in a disposable instance only: worker reads its parent's sockets through `/proc`; same in the official container image; `context_snapshot` readable through plugin SQL; shared connection secret resolves for the plugin | Results in `docs/verification.md` without private data. If `/proc` fails in the container, step 2 of 4.2 becomes the main path there. |
| U1 | Address detection and `paperclip.connect` | Works on default port, other port, and behind a proxy that redirects to a login page |
| U2 | Key create, undo, renew, turn off | Every failure row in 3.4 tested, with no key or secret left behind |
| U3 | Gateway detection, reuse, paste, billing rules | Every row in 3.2 tested |
| U4 | New page and copy | All states render at 380 px and 720 px, light and dark |
| U5 | Upgrade test from 0.1.0 config, docs, screenshots with made-up data, release | Old install works without any action |

Keep the repository rules: never run Paperclip's own `cli/` tests, use a disposable instance, and put no real hostnames, ids, secret names or amounts in files.

## 7. Acceptance

- A new subscription-only company sees amounts without a click, and reaches the Record preview with one.
- No address is typed in the standard install, behind a reverse proxy, or on a non-default port.
- The board key never appears on screen, in logs, in worker messages or in plugin tables.
- Every visible item says what it is, why it exists and what happens if it is skipped.
- Each error says what happened, what was kept or undone, and what to do next.
- Tests: token never sent to a candidate that failed the health check; every undo path; a non-instance admin creates nothing; assumed labels are never recorded automatically; a second admin can renew a key they did not create.
- Keyboard only, screen-reader status messages for each step, WCAG AA contrast.

## 8. Not possible in this Paperclip version

1. **A key limited to costs.** Scoped keys are refused by the routes the plugin needs.
2. **Setup by a company admin who is not an instance admin.** Saving plugin config requires instance admin.
3. **Reusing the key of a personal AI connection.** Paste once instead.
4. **Knowing for certain how a gateway is billed.** OmniRoute's documented model list has no field for it, and combos hide their members. Hence a default with **Change**.
5. **Revoking a key someone else created.** Only its creator can.
6. **Official address discovery.** Detection relies on the operating system or on checked guesses. Worth an upstream request: pass the local API address to plugin workers.
