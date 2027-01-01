# Changelog

## 0.5.1

- **The Usage pricing page has tabs at the top:** Costs, Subscription limits and Combos, instead of one long page. Alerts stay above the tabs. The Costs tab keeps its own By model, By agent, Unpriced, Activity and Prices tabs. A `#limits` or `#combos` link opens that tab.

## 0.5.0

- **Orca worker usage.** Orca workers' spend now appears in Paperclip. Every 15 minutes the plugin asks the Orca bridge plugin (0.17.0 or later) which workers ran, prices what they used, reports it back for the Orca pages, and, when automatic recording is on, adds one cost event per worker, model and closed hour, under the launching agent, the task and its project. These count toward budgets.
- Workers on `orca-*` combos are measured from OmniRoute's request log (the same poll as combo reconciliation, so the management key is required). A request goes to the worker of that combo running at its time; several at once share it evenly and are marked estimated. Requests no worker can have made are shown on the Orca page and not recorded. Shared combos (for example `nvidia-free`) are not attributed, because Paperclip runs use them too.
- Claude workers are priced at list price from their Claude Code transcripts and recorded as subscription usage (not billed); "pause notional" holds them back. Codex workers are priced from their session files.
- Only hours from the first run of this version on are recorded; earlier usage is shown, never back-dated into budgets. Recording is idempotent: each request body is saved before it is sent, under a fixed key per worker, hour and model.
- Migration 002 adds `orca_requests` and `orca_costs` (additive). New allowed requests: `POST /api/companies/{id}/cost-events` and the Orca bridge's `GET /usage/workers` and `POST /usage`. No new plugin capabilities.

## 0.4.1

- Hours with a short hole in OmniRoute's request log are reconciled again. A burst of requests between two polls filled the 200-row log page, which marked the whole hour "incomplete" (11:00 and 12:00 on 29 Dec stayed at the combo's list price, which overstates cost because most requests are served by a cheaper upstream model). Such an hour is now corrected when the holes total at most 5 minutes and the key total agrees with OmniRoute's own analytics to within 5%; the evidence text on each adjustment says so. Longer holes, or a total that disagrees, stay incomplete.
- The request log is read every 2 minutes (was 5), so fewer holes occur.
- No new plugin capabilities and no new gateway requests.

## 0.4.0

- Combo reconciliation. OmniRoute combos such as `paperclip-agents-secure` were priced here at the combo's list price, but OmniRoute routes each request to a cheaper or dearer upstream model, so Paperclip overstated the cost. With an optional OmniRoute management key (a company secret, chosen on the page) the plugin now reads OmniRoute's own request log every 5 minutes, prices each request at what OmniRoute charges for the upstream model that served it, and keeps hourly totals per key and combo. Each hour (once closed, and only if the whole hour was seen) it corrects the combo's events in Paperclip to what OmniRoute charged, spread over the hour's events by tokens (input + 0.1 cached + 8 output), through the existing adjustments endpoint. Events still Unpriced are priced the same way. Reruns never apply an adjustment twice.
- Upstream model prices come from the OmniRoute price list already synced; a model it does not list uses an effective rate from OmniRoute's analytics for the last 24 hours. An hour whose total disagrees with OmniRoute's analytics by more than 15% is not changed.
- New "Combo reconciliation" card: log reading time, per combo today (requests, what OmniRoute charged, what Paperclip recorded, correction so far, upstream model mix), hours that were not seen completely, and a clear message when the key is missing or refused.
- New settings: `omnirouteManagementKey` (secret reference), `omnirouteManagementKeyOrigin`, `reconcileCombos` (default paperclip-agents-secure, paperclip-agents-unsecure), `reconcileApiKey` (default paperclip-app). New jobs: `collect-combo-logs` (every 5 minutes) and `reconcile-combos` (hourly). Only `GET /api/usage/call-logs?limit=N` and `GET /api/usage/analytics?startDate&endDate` were added to the allowed gateway requests. No new plugin capabilities.

## 0.3.0

- New card on the page: gateway spend and subscription quotas as OmniRoute reports them (from its status endpoint, using the saved gateway key), next to this plugin's own list-price estimate. Shows the age of the reading and keeps the last good one if the gateway is unreachable. Nothing about pricing or recording changed.

## 0.2.2

- The dashboard widget's Details link opens the plugin page again. The host passes no company prefix to dashboard widgets, so the link now takes it from the current URL.

## 0.2.1

- Links to the plugin page (dashboard widget, sidebar, settings) no longer end in "Organization not found".

## 0.2.0

Setup was rebuilt.

- One settings page with a card per goal, each saying what it is, why, and what happens if you skip it. Everything optional is under **Advanced**.
- The Paperclip access key is created, saved, tested, renewed and turned off from the page. No addresses, secrets or ids to fill in.
- The Paperclip server's address is found automatically. A wrong loopback address saved by 0.1.0 is ignored.
- The gateway address comes from your AI connection, and a shared connection's key can be reused. A gateway on a private IP address may use plain http.
- Gateway usage has a default billing label with **Change**, instead of a required question per model. Automatic adding skips usage whose label is only assumed until you confirm it.
- Public list prices are downloaded on the first visit, and also price gateway models whose exact id is on the list.
- "Record" is now called "Add" in the interface. The instance plugin page shows an explanation instead of a raw form.

Upgrading keeps saved keys, rules, price overrides, fees and the automatic switch. No new capability or migration.

## 0.1.0

First version: pricing from LiteLLM, OmniRoute, Claude Code's reported cost and manual rates; preview, record, reverse and optional automatic recording; budget and daily-cap warnings; page, settings checklist, dashboard widget, agent tab and run details button.
