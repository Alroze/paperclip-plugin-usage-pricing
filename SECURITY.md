# Security

## Network

`src/net/trusted-fetch.ts` is the only worker module that calls `fetch` (a test scans the source). It deliberately bypasses the host's SSRF guard, because Paperclip and OmniRoute are often on loopback or private addresses. It is limited to:

- two targets, Paperclip and the gateway, each with a fixed list of paths and methods; each token is sent only to its own target
- `https` anywhere; plain `http` only for `127.0.0.1`, `[::1]` or `localhost`, with two exceptions:
  - a gateway on a **private IP address**, as Paperclip itself allows for local connections. The page says the connection is not encrypted
  - the **Paperclip server's own address**, only when it was read from the server's listening sockets and is an address of this machine, so the traffic does not leave the host
- no credentials, path, query or fragment in an address; no redirects; a 15 second timeout; a 20 MB response cap
- no logging of headers, tokens or bodies; failures become error codes

The Paperclip paths include, for Orca worker usage, `POST /api/companies/{id}/cost-events` and the Orca bridge plugin's `GET /usage/workers` and `POST /usage`, all with the board key. From the gateway's request log only ids, times, model and combo names and token counts of `orca-*` requests are stored.

A gateway key is used only for the address it was chosen for. The LiteLLM price list is downloaded through the host's guarded `ctx.http.fetch`.

### Finding the Paperclip server

The worker is a child of the server, so it reads the parent's listening sockets from `/proc` and needs no saved address. Where that is not possible, the settings page sends likely addresses (loopback ports, and the page's own `https` origin). Each is first asked for `/api/health` **without a token**, and is used only if it reports the same build as the server the browser is talking to. That check stops mistakes, not a hostile local process: a program that can listen on this machine and imitate Paperclip is already trusted more than the plugin can defend against. An address an operator entered that is not loopback always wins.

## Keys

Keys are company secrets referenced by `secret_ref`; the worker never sends a secret value to the browser. When you paste a gateway key, or create a Paperclip key from the settings page, your own browser session sends it to Paperclip's secrets API. The new key is not displayed, put in a URL, kept in browser storage or sent to the plugin worker.

The Paperclip key is a board key created for one company, with a one year expiry. It acts as the user who created it and **cannot be limited to costs**: Paperclip enforces key action scopes only on headless routes. **Turn off** on the settings page revokes it, if you are the person who created it.

A shared AI connection's key, when reused for the gateway, is referenced, not copied.

## Authorisation

Every action that changes anything checks, in the worker, that the caller is an active owner or admin of the company from host context. Agents and viewers are refused, and a failed membership lookup refuses. Read views follow Paperclip's company access.

## Reporting

Open a private security advisory on the GitHub repository.
