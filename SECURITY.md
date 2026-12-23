# Security

## Network

`src/net/trusted-fetch.ts` is the only worker module that calls `fetch` (a test scans the source). It deliberately bypasses the host's SSRF guard, because Paperclip and OmniRoute are often on loopback or private addresses. It is limited to:

- the two origins saved in the plugin config; `https`, or `http` only for `127.0.0.1`, `[::1]` or `localhost`; no credentials, path, query or fragment
- a fixed list of paths and methods, each token sent only to its own origin
- no redirects, a 15 second timeout, a 20 MB response cap
- no logging of headers, tokens or bodies; failures become error codes

A saved key is used only for the address it was chosen for. The LiteLLM price list is downloaded through the host's guarded `ctx.http.fetch`.

## Keys

Keys are company secrets referenced by `secret_ref`; the worker never sends a secret value to the browser. When you paste a key, or create a Paperclip key from the settings page, your own browser session sends it to Paperclip's secrets API; it is not displayed.

The Paperclip key is a board key created for one company. It acts as the user who created it and **cannot be limited to costs**: Paperclip enforces key action scopes only on headless routes. Revoke it in Paperclip when you stop using the plugin.

## Authorisation

Every action that changes anything checks, in the worker, that the caller is an active owner or admin of the company from host context. Agents and viewers are refused, and a failed membership lookup refuses. Read views follow Paperclip's company access.

## Reporting

Open a private security advisory on the GitHub repository.
