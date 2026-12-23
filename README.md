# Usage Pricing: a Paperclip plugin

Paperclip shows $0 for two kinds of agent usage. This plugin prices both, shows them, and, if you ask it to, adds them to Paperclip's cost records.

| Usage | Paperclip alone | With the plugin |
|---|---|---|
| Gateway: usage through a connection such as OmniRoute that Paperclip cannot price | unpriced, $0 | **Billed estimate** from the gateway's catalog or your own rate |
| Subscription: Claude or Codex runs on a subscription | $0 by design | **API-equivalent**: what it would have cost at API prices. You are not charged this |

The two are always shown as separate numbers. Usage without a price is **Unpriced**, never $0.

![The Usage pricing page, with API-equivalent and billed estimate shown separately](docs/screenshots/page.png)
![The settings page after setup](docs/screenshots/setup.png)

## Install

```
npm ci && npm run build
paperclipai plugin install --local <path to this folder>
```

## Set up

Open company settings, **Usage pricing**. There are no addresses or ids to fill in on a standard install.

| Card | What you do | If you skip it |
|---|---|---|
| **Subscription usage** | Nothing. Public list prices are downloaded and the amounts appear | |
| **Gateway usage** (only if agents used a gateway) | **Connect gateway**. The address comes from your AI connection, and a shared connection's key is reused. A personal connection's key cannot be read, so you paste a gateway key once | Gateway usage stays Unpriced unless its model is on the public list |
| **Add costs to Paperclip** | **Create access key and preview**. The page creates a Paperclip board key, saves it as a company secret and finds the server's address | Amounts are shown only in this plugin |

![The settings page before anything is set up](docs/screenshots/first-run.png)
![The preview shown before anything is added](docs/screenshots/preview.png)

Saving a key needs an **instance admin** who is also an owner or admin of the company. Company viewers cannot open plugin data at all; that is a Paperclip rule.

Gateway usage is counted as pay per token (Billed estimate) unless you say otherwise, or the model name shows a subscription account. Press **Change** to choose. While the label is only assumed, automatic adding leaves that usage alone.

Screenshots use made-up data. More: [connecting a gateway](docs/screenshots/gateway.png), [on a narrow screen](docs/screenshots/mobile.png), [advanced](docs/screenshots/advanced.png), [agent tab](docs/screenshots/agent.png).

## Rules it follows

1. Nothing is written until an owner or admin has seen a preview and pressed **Add**. Automatic adding is a separate switch, available after the first time by hand.
2. Writes are idempotent, carry provenance (`usage-pricing/1:<notional|billed>:<source>`) and can be reversed.
3. Only events whose cost is exactly 0 are touched.

## Price sources, in order

1. Your manual rate or blend.
2. For Claude subscriptions, the cost Claude Code reported.
3. The route's catalog: OmniRoute `GET /v1/models`, or LiteLLM's public price list.
4. Otherwise Unpriced, with the reason.

Price lists are stored as immutable snapshots. Added costs are never repriced; to correct one, reverse it, change the rate and add it again.

## Before you add costs

- **Budgets.** Paperclip counts added API-equivalent cost like any other cost. A budget policy, a monthly budget or an agent's daily cost cap can then pause agents or stop scheduled runs. The plugin checks for all of them and warns. Paperclip cannot tell a plugin when a budget is added, so up to one check (15 minutes) can pass before the warning. A budget added later counts cost already added in its window.
- **Built-in views** (Costs, dashboard) add API-equivalent and billed cost together. Only this plugin separates them.
- **Gateway events** cannot be returned to `unpriced` afterwards; reversing leaves them at $0.00 `estimated`.
- **Activity log.** Each added or reversed cost adds one entry.
- **Uninstalling does not reverse.** Reverse first if you want the records removed.

## Limits

- The access key is a board key. It cannot be limited to costs. It expires after one year, and only the person who created it can revoke it.
- Gateway cost is always an estimate. OmniRoute gives the price of a combo's first model only, and does not say how a model is billed.
- The server's address is found automatically on Linux. Elsewhere the page offers likely addresses to check, and asks only if none answers.
- Usage that arrives late for a run already added needs manual reconciliation in Paperclip.
- History before the first downloaded price list is priced with that first list, except costs Claude Code reported.
- List prices exclude discounts, tax, tool fees, service tiers and long-context surcharges.
- A subscription has rate limits, so API-equivalent cost is a comparison, not money saved.
- It depends on core table columns and Paperclip's accounting API, which can change between versions.

## Network access

The plugin calls Paperclip and OmniRoute with Node `fetch`, which bypasses the host's private-network guard on purpose. See [SECURITY.md](SECURITY.md).

## Development

```
npm ci
npm --prefix node_modules/@embedded-postgres/linux-x64 run postinstall
npm run typecheck && npm run build && npm test && npm run pack:check
```

Tests use a throwaway Postgres and fake servers. See [docs/verification.md](docs/verification.md) and [PLAN.md](PLAN.md). MIT licence.
