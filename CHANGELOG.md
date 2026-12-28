# Changelog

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
