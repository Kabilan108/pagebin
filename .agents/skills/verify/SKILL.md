---
name: verify
description: Build, launch, and drive pagebin locally to verify worker or CLI changes end-to-end.
---

# Verifying pagebin changes

Every step targets the local Worker. The default CLI config is production, so each CLI call carries `PAGEBIN_CONFIG=.dev/local.env` or `--endpoint`.

## 1. Launch

Run `bun run dev` in the background (a named tmux session when it must outlive your turn) and wait for the `PageBin dev ready at <origin>` line. `.dev/local.env` then holds the endpoint and a per-run publish token; a restart rotates the token and rewrites the file.

For the per-artifact frame origin production uses (each artifact on its own origin with `allow-same-origin`), fix the port and add the usercontent origin:

```sh
bun run dev --port 8790 -- --var 'PAGEBIN_USERCONTENT_ORIGIN:http://{label}.localhost:8790'
```

Chromium resolves `*.localhost` to loopback and treats it as a secure context, so drive this mode from a browser on the same machine. Without the flag, `/frame/` documents load on the viewer's host with an opaque origin and no storage. `--tailnet` cannot carry per-artifact subdomains.

## 2. Drive the CLI and API

```sh
PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts publish page.html --json
PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts update <id> page.html
PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts auth login-link --json
```

Raw API calls read the same file:

```sh
set -a; . .dev/local.env; set +a
curl -s -X PUT "$PAGEBIN_ENDPOINT/api/artifacts/<id>/content" \
  -H "Authorization: Bearer $PAGEBIN_PUBLISH_TOKEN" \
  -F "file=@page.html;type=text/html"
```

The dashboard at `<origin>/` skips sign-in on dev hosts. To exercise sign-in itself, redeem a fresh login link within two minutes; the redeem answers 302 with a `pb_session` cookie.

## 3. Drive the viewer

The viewer URL is a capability secret: keep it out of output and out of screenshots of browser chrome. The viewer iframe is sandboxed, so `contentDocument` is inaccessible; check reloads through the iframe `src` attribute and a screenshot.

Measure the auto-reload poll cadence from inside the page (it polls `/api/artifacts/<id>/version/<token>`):

```js
(() => {
  const polls = performance.getEntriesByType("resource").filter((e) => e.name.includes("/version/"));
  const times = polls.map((p) => Math.round(p.startTime));
  return JSON.stringify({ count: polls.length, gaps: times.map((t, i) => (i ? t - times[i - 1] : t)) });
})();
```

Expected: 2s initial delay, ×1.5 backoff per unchanged poll up to 60s, reset to 2s when the tab becomes visible, zero polls while `document.hidden`. After a PUT, the poll sees the new revision and reloads the whole viewer shell, which restarts polling at 2s.

## 4. Hand a server to the user

Run `bun run dev --tailnet` in a named tmux session and share the printed IP origin; viewer URLs from that server already carry it. The CLI rejects those plain-http IP URLs as targets, so drive it with artifact IDs. Publish a few artifacts with multi-version history (publish, then several updates with changed content) before handing over URLs, and give the user the exact `tmux kill-session -t <name>` command.

## Gotchas

- agent-browser needs write access to its runtime socket under `/run/user/$UID/agent-browser`. A read-only error there is a sandbox permission issue, not a browser or CDP failure.
- `agent-browser tab list --json` returns tabs under `.data.tabs`. Create a tab and parse the list in separate steps: a failed parser after a successful creation leaves an untracked tab.
- `bun run typecheck` covers both tsconfigs. Editor LSP diagnostics on `worker/index.ts` are noise, because the LSP does not load `@cloudflare/workers-types`.
