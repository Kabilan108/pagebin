# PageBin

A Cloudflare Worker (`worker/`) serves artifacts from R2; a Bun CLI (`src/cli.ts`) publishes them. `worker/AGENTS.md` and `tests/AGENTS.md` hold area rules.

## Targets

The default CLI config (`~/.config/pagebin/env`) and the globally installed `pagebin` point at production. Every CLI run names its target, preferably through the checkout wrappers:

- Local: `bun run local <command>` reads `.dev/local.env`.
- Stage: `bun run stage [--name <name>] <command>` reads the env file `bun run stage:up` wrote. The name defaults to the current branch.
- Prod: `bun run prod <command>` reads `~/.config/pagebin/env`.
- The wrappers drop `PAGEBIN_ENDPOINT`, `PAGEBIN_PUBLISH_TOKEN` and `PAGEBIN_CONFIG` from the shell. They exit 2 without running the CLI when the config is missing, its endpoint belongs to another target, or an argument is `--endpoint` or a URL on another origin.
- Without the wrappers: `PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts <command>` (local) or `PAGEBIN_CONFIG=~/.local/state/pagebin/stages/<name>.env` (stage).
- Run the checkout CLI (`bun src/cli.ts`). The global `pagebin` is only for compatibility checks of an older CLI against a new Worker.
- `PAGEBIN_ENDPOINT` / `PAGEBIN_PUBLISH_TOKEN` exported in the shell beat the `PAGEBIN_CONFIG` file. Unset them before running `bun src/cli.ts` directly.
- The CLI accepts plain `http` only for localhost endpoints and viewer URLs.

## Local dev loop

`bun run dev` starts the Worker with `wrangler.dev.toml` on a free port and prints a ready banner once `/robots.txt` answers. It mints a random publish token and session secret per run and writes them as `.dev/local.env` (gitignored). `--port N` fixes the port; `bun run dev --help` lists the rest.

- One server per checkout: `.wrangler/state` (local R2) and `.dev/local.env` belong to the checkout, and a second `bun run dev` there refuses to start. Parallel servers run from separate worktrees.
- The dashboard at `/` skips sign-in on `localhost`, `127.0.0.1`, `::1` and hosts in `PAGEBIN_DEV_ADMIN_HOSTNAMES`; other hosts fall through to the branded artifact 404. `bun src/cli.ts auth login-link` mints a one-time link (two-minute expiry) for exercising the sign-in flow itself.
- `--tailnet` binds to `tailscale ip -4`, sets that IP as the public origin and dev-admin host, and relays `127.0.0.1:<port>` to it so `.dev/local.env` keeps a localhost endpoint. Minted viewer URLs carry the IP, which the CLI rejects as a target, so pass it artifact IDs. Share dev URLs by IP: `.ts.net` names are HSTS-preloaded, so browsers force HTTPS against plain-HTTP wrangler.
- Local QA uses `wrangler.dev.toml`. The production `wrangler.toml` routes custom domains, which turns localhost requests into misleading 421s.
- Run wrangler from `node_modules` (`bunx wrangler`, `bun run dev`, `bun run cf`). The nix devshell's `wrangler` can lag the version in `package.json`.

## Seed data

`bun run dev:seed --target local` loads the fixture bundle (copies of chosen production artifacts plus synthetic edge cases) into this checkout's local R2. A running `bun run dev` serves it without a restart. It prints each id with its test viewer token and writes them, with viewer URLs, to `.dev/fixtures.json`. Seed whenever a check needs realistic data; `--reset` first drops everything published locally.

- `--target preview` loads the `pagebin-preview` bucket for Worker Previews and writes `~/.local/state/pagebin/fixtures/preview.json`. Preview thumbnails lack R2 custom metadata, so the dashboard regenerates them.
- Bundles live in the private `pagebin-fixtures` bucket, never in git, because the repo is public. The first run downloads through `agent-op` and caches under `~/.cache/pagebin/fixtures/`.
- Fixtures answer only to their test tokens; production viewer URLs never open them. Expired fixtures return 404 by design.
- A new bundle: run `bun scripts/fixtures/synthetic.ts` against a running `bun run dev`, then `bun scripts/fixtures/export.ts --bundle v2`. Export only reads `pagebin-artifacts`, and every fixture write path refuses that bucket. Ids added to `scripts/fixtures/prod-ids.txt` need the maintainer's approval before export.

## Checks

- `checks.yml` runs `format:check`, `lint`, `typecheck` and `test` on every pull request. On pushes to `main` that touch code, `release.yml` calls the same workflow alongside `nix-validate`, and both gate the CLI release.
- `nix/package.nix` interpolates runtime dependency versions from `package.json` into fetchzip URLs but pins their sha256 hashes. Bumping argparse, highlight.js, js-yaml or marked breaks `nix-validate` until the hash is updated; run `nix build .#pagebin` before pushing a dependency bump.
- CLI tests use `Bun.serve({ port: 0 })`. When every server test reports `EADDRINUSE`, the sandbox is denying local socket binding: retry with localhost binding permission before suspecting a port conflict.

## CLI releases

When you land a user-facing CLI feature or fix, use `pagebin-release-deploy` to publish and verify one release for the completed work. For a stack, the lead owns the release after the last PR merges. Skip releases for Worker-only changes, internal refactors, tests and docs. Honor requests to stop at a PR or hold the release.

If the user wants to use the new CLI locally or asks for an install or update, also install and verify it through the existing package manager. Reuse a published release if it already includes the requested changes.

## Cloudflare and production

- Every merge to `main` deploys the Worker through Cloudflare Workers Builds. Use `pagebin-release-deploy` for manual deployments and production verification.
- `bun run cf -- <wrangler args>` runs the project wrangler under `agent-op`, which resolves the 1Password references in `.env.cloudflare`. That file holds `op://` references only. Commands that change remote Cloudflare state (`deploy`, `r2 ... --remote`, secrets) run only on explicit request; `stage:*` (Staging) is the exception.

## Staging

`bun run stage:up [name]` deploys this checkout as a Cloudflare Worker Preview with its own URL, secrets and sign-in, for checks that need the real Cloudflare runtime or R2; `bun run dev` stays the default. Agents run `stage:*` whenever a check needs it: it touches only Previews of `pagebin-stage` and the `pagebin-preview` bucket. `stage:up` prints a login link and seeded viewer URLs and writes the Stage env file (see Targets); re-running it keeps that file's tokens. `bun run stage:up --help` lists the commands.

- Previews belong to the `pagebin-stage` Worker (`wrangler.stage.toml`), never `pagebin`. Preview URLs need `preview_urls = true` on the parent Worker, which also serves every uploaded version of it at a Version URL with its bindings and secrets.
- All Previews share the single `pagebin-preview` bucket, which `stage:up` seeds when it is empty.
- Crons don't run on Previews, so expired and test artifacts pile up in that bucket; `bun run dev:seed --target preview --reset` restores the clean fixture bundle.
- `bun run stage:down` removes a Preview when the check is done. Closing a PR deletes the Preview named after its head branch (`preview-cleanup.yml`).

## Code invariants

- Keep the Markdown renderer dynamically imported from the CLI so non-Markdown startup stays fast. The renderer's parsed `hasMermaid` result is the source of truth for sandbox and runtime choices; fence regexes diverge on nested and documented code blocks.
- Dashboard and authenticated-list metadata reads share a six-worker pool per R2 list page. Malformed metadata is skipped; R2 `get()` and body-read failures propagate, so transient storage failures stay visible.
