# Usage Pricing: a Paperclip plugin

Paperclip shows $0 for two kinds of agent usage. This plugin prices both, shows them, and, if you ask it to, records them in Paperclip's cost records.

| Usage | Paperclip alone | With the plugin |
|---|---|---|
| Gateway: usage through a connection such as OmniRoute that Paperclip cannot price | unpriced, $0 | **Billed estimate** from the gateway's catalog or your own rate |
| Subscription: Claude or Codex runs on a subscription | $0 by design | **API-equivalent**: what it would have cost at API prices. You are not charged this |

The two are always shown as separate numbers. Usage without a price is **Unpriced**, never $0.

![The Usage pricing page, with API-equivalent and billed estimate shown separately](docs/screenshots/page.png)
![The preview shown before anything is recorded](docs/screenshots/preview.png)

Screenshots use made-up data. More: [setup](docs/screenshots/setup.png), [after recording](docs/screenshots/recorded.png), [agent tab](docs/screenshots/agent.png).

## Rules it follows

1. Nothing is written until an owner or admin has seen a preview and pressed **Record**. Automatic recording is a separate switch, available after the first recording by hand.
2. Writes are idempotent, carry provenance (`usage-pricing/1:<notional|billed>:<source>`) and can be reversed.
3. Only events whose cost is exactly 0 are touched.

## Install

```
npm ci && npm run build
paperclipai plugin install --local <path to this folder>
```

Then open company settings, **Usage pricing**. Steps 1 and 2 (see subscription usage, download list prices) need no key. Recording needs a Paperclip board key; gateway prices need an OmniRoute API key. Saving an address or key needs an instance admin.

## Price sources, in order

1. Your manual rate or blend.
2. For Claude subscriptions, the cost Claude Code reported.
3. The route's catalog: OmniRoute `GET /v1/models`, or LiteLLM's public price list.
4. Otherwise Unpriced, with the reason.

Price lists are stored as immutable snapshots. Recorded events are never repriced; to correct one, reverse it, change the rate and record again.

## Before you record

- **Budgets.** Paperclip counts recorded API-equivalent cost like any other cost. A budget policy, a monthly budget or an agent's daily cost cap can then pause agents or stop scheduled runs. The plugin checks for all of them and warns. Paperclip cannot tell a plugin when a budget is added, so up to one check (15 minutes) can pass before the warning. A budget added later counts cost already recorded in its window.
- **Built-in views** (Costs, dashboard) add API-equivalent and billed cost together. Only this plugin separates them.
- **Gateway events** cannot be returned to `unpriced` after recording; reversing leaves them at $0.00 `estimated`.
- **Activity log.** Each recorded or reversed cost adds one entry.
- **Uninstalling does not reverse.** Reverse first if you want the records removed.

## Limits

- The plugin cannot read your existing AI connections' credentials; you choose a secret once.
- The Paperclip key is a board key. It cannot be limited to costs.
- Gateway cost is always an estimate. OmniRoute gives the price of a combo's first model only.
- Usage that arrives late for an already recorded run needs manual reconciliation in Paperclip.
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
