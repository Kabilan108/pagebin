# Changelog

## 0.17.0 - 2026-12-22

- Removed `--as` from `pagebin review reply` and `pagebin review resolve`. The publisher API rejects `authorName` on both routes. Existing and new publisher replies appear as **Agent** with a blue bot avatar. Browser reviewers keep their chosen names. Use `--author Agent` to filter by name.
- Click the quote, comment, or resolution preview to expand a resolved thread. Use **Collapse** to close it again.
- The comment editor stays on screen as it grows or the document scrolls. Each comment's actions now sit above its replies.

## 0.16.0 - 2026-12-18

- Replaced `--type` / `artifactType` with freeform tags: `--tag` on `pagebin publish`, and `--tag`, `--add-tag`, `--remove-tag`, `--clear-tags` on `pagebin update`. The dashboard edits tags through `PATCH /api/dashboard/artifacts/:id/tags` and an Edit tags dialog, and reads a new `_index/dashboard-v2.json` index. `scripts/migrate-tags.ts` backfills tags into existing metadata.
- Added an explicit `"pdf"` format kind. PDFs now appear under dashboard **Documents** with a PDF badge; HTML-only frames and review stay scoped to `"document"`.
- Moved dashboard views into a declarative registry (`worker/dashboard-views.ts`). Search filters strictly on format with `type:`, accepts several `tag:` tokens, and tag chips are clickable.
- Added artifact visibility (`--visibility link|owner`), share expiry (`--share-ttl`), and archiving (`--archive` / `--unarchive`, an **Archived** sidebar view, and row-menu and media lightbox controls). Owner-only frames use HMAC-signed grants, login redirects try the capability token first and keep long `#fragment` citations intact, and the CLI preflights new features against `GET /api/capabilities`.
- Removed `pagebin skill`. `pagebin --help` and `pagebin <command> --help` are now the complete reference manual.
- Fixed `bun run stage:up` to generate and persist a staging-only `PAGEBIN_CAPABILITY_KEY`.
- Operational note: the Worker changes deployed when PRs #32 and #33 merged. The Worker folds a stored or legacy-sent `artifactType` into tags on read and publish; `bun scripts/migrate-tags.ts --target prod --confirm-prod` rewrites stored metadata once.

## 0.15.0 - 2026-12-17

- Added PDF excerpt citations: agents can create saved citations with `pagebin cite <target>` (single or `--batch`), list them with `pagebin cite list`, delete them with `pagebin cite delete`, or build stateless `#page=...&quote=...` links with `--stateless`.
- Added PDF.js excerpt highlighting and viewer navigation: saved `?cite=<id>` and stateless links jump straight to the cited page, highlight matched text across curly/straight quotes, kerning splits, line-break hyphens, embedded footnote markers, and page breaks, relocate printed-page citations automatically, and draw normalized bounding-box regions for scanned/image-only PDFs.
- Added a floating bottom-left citation card with Jump, Copy link, Minimize, and Dismiss actions, a toggleable Citations side panel, and a floating "Copy citation link" pill when selecting text inside a PDF.
- Included prior `main` additions since 0.14.1: shared multi-reviewer commenting and threaded replies (`--review shared`, `pagebin review reply`/`delete`), Google OIDC + WebAuthn passkeys + revocable API tokens + `pagebin auth login-link`, redesigned dashboard with R2 index and faster media gallery loading, Nix overlay packaging, local dev loop (`bun run dev`), and on-demand Cloudflare Worker Previews (`bun run stage:up`).

## 0.14.1 - 2026-10-06

- Fixed a review panel race where a comment could appear twice, with a doubled count and a repeated entry in Copy response, until the page was reloaded. Stored reviews were not affected.
- Release checksum files now name the bare binary, so `sha256sum -c pagebin-linux-x64.sha256` works in the download directory.

## 0.14.0 - 2026-10-06

- Added a review layer to standard documents. Readers comment on selected text and answer form-control decisions marked with `data-pb-decision`. Copy response and the new `pagebin review` command produce the same Markdown, and `pagebin review resolve` marks comments addressed. Comments and answers are stored per artifact and carry across versions.
- Added `pagebin publish --no-review` and `pagebin update <target> --review on|off` to hide the review layer on artifacts shared with other people. Review is on by default; strict documents never get it.
- Standard documents now load from a per-artifact origin on `pagebin-usercontent.com`, so `localStorage`, `sessionStorage`, IndexedDB and history work and persist across versions. Links to other sites open in a new tab.
- Standard documents can enter fullscreen, show `alert`/`confirm`/`prompt`, and open popups that leave the sandbox.
- `update`, `verify` and `watch` accept the file and the artifact target in either order. `--type` accepts common aliases such as `log` and `audit`, and unknown values fall back to `other` with a warning.
- A publish racing `watch`'s first publish of the same file is refused instead of creating a second artifact. Commands print how to recover a viewer URL when none is recorded on the host.
- Credentials can live in `~/.config/pagebin/env` (or `PAGEBIN_CONFIG`); environment variables still take precedence. Missing-credential errors name the host and the config path.
- Added Oxlint, Oxfmt and prek checks.
- Known limitation: a review write already in flight when a link is reissued may still land. Reads with a revoked link are always refused.
- Operational note: the Worker changes deployed when each PR merged. Update the CLI to use `pagebin review`, `--no-review` and the credentials file.

## 0.13.0 - 2026-09-07

- Added arbitrary file uploads up to 50 MiB, image viewers, native video/audio playback with byte-range seeking, and direct file and download links.
- Added explicit, repeatable `--assets` directories for HTML and Markdown bundles. Versions pin complete manifests and reuse unchanged attachments; staged uploads commit atomically, and cleanup preserves files referenced by retained versions.
- Added binary and bundle verification, capability-protected public manifests, remembered attachment directories, and attachment-only watch updates.
- Added Documents, Media, Files, and All dashboard filters, keeping HTML bundles together as document entries with attachment counts.
- Updated the built-in agent skill with file, media, and explicit HTML attachment workflows. Asset directory names and gallery layouts remain author-defined.
- Kept active documents sandboxed and capability checks on every media, download, and manifest route. Reissue, expiration, deletion, and rollback apply to complete bundles.
- Operational note: deploy the Worker before using the new CLI upload features. After publishing bundles, do not downgrade to a Worker without manifest-aware cleanup; older Workers can garbage-collect retained attachments.

## 0.12.0 - 2026-07-25

- Added bounded automatic version history: every artifact retains its last 10 content versions as immutable R2 objects tracked in metadata under the existing ETag compare-and-swap, with identical-content updates deduplicated and the orphan sweep made reference-based so retained versions survive cleanup.
- Added capability-scoped access to old versions: pinned viewer and raw URLs at `/p|/raw/<id>/<token>/v/<n>` plus a token-authenticated version list. Reissuing an artifact rotates the token for all retained history at once; deletion and expiry remove every version.
- Added rollback as a `currentVersion` pointer move — no duplicate entries, naturally idempotent on retry, with new uploads resuming from the highest version number — exposed via the publisher API, a dashboard restore action, and `pagebin rollback`.
- Added `pagebin versions`, pinned-URL round-tripping as CLI targets, and additive `version`/`versions` fields on publish, update, poll, and detail payloads (`schemaVersion` stays 1).
- Added the version history UI: dashboard rows fold out an inline ledger (age, size, hash, current marker) with copy-pinned-link and restore icon actions, and viewers gain a slim bar with the filename, a live-update indicator, a version dropdown, and a silent copy-link button.
- Upgraded js-yaml from 4.1.0 to 4.3.0, resolving three merge-key advisories against frontmatter parsing (prototype pollution and two quadratic-complexity DoS issues, including CVE-2026-59869), and refreshed the flake's pinned dependency hash.
- Operational note: downgrading the Worker below 0.12.0 for more than an hour garbage-collects retained version history, permanently breaking pinned URLs after re-upgrade.

## 0.11.0 - 2026-07-16

- Added `pagebin skill`, a credential-free command that prints concise, version-matched instructions for agents using the CLI.
- Added a project-local release/deployment skill and consolidated project skill discovery around `.agents/skills` with Claude and Codex compatibility symlinks.
- Updated PageBin verification guidance for the local Wrangler configuration, Helium tab handling, sandbox socket permissions, and ephemeral-port test behavior.
- Documented the secret-safe `direnv exec . bun run deploy` production workflow and durable repository guidance learned from the PageBin implementation cycle.

## 0.10.0 - 2026-07-16

- Made artifacts permanent by default, added explicit TTL updates and removal, and hid expired artifacts that can no longer be reissued.
- Removed artifact status tracking and added reliable Codex, Claude Code, and OpenCode agent inference with `--agent` as the sole explicit override.
- Added a branded public not-found page while preserving plain API errors.
- Pre-rendered Markdown, frontmatter, document navigation, and syntax highlighting in the CLI; only Mermaid documents retain a browser rendering dependency.
- Added bounded-concurrency dashboard metadata reads and interactive CLI progress without changing stdout or JSON contracts.

## 0.9.0 - 2026-07-15

- Redesigned the dashboard: flat editorial layout (serif titles, hairline rows) replaces the card grid. Artifacts group by normalized repository origin (`https://`, `git@`, and bare `host/org/name` remotes collapse to one section) with project fallback, so the same repo checked out in different folders lands in one group.
- Each artifact row shows relative age plus always-visible copy-link, reissue, and delete icon actions; metadata renders on two lines — status glyph, color-coded artifact type, branch with checkout folder — then source host, agent, and expiry (only when set).
- Added inline brand icons for coding agents (Anthropic mark for `claude*`, OpenAI for `codex*`, OpenCode; a stand-in bolt for `amp`) and small colored glyphs for branch and host.
- Sections cap at five rows with an expander; navigation via a fixed section outline rail on wide screens and a floating jump button on mobile. Filters are single-line chip groups for status and host.
- Clipboard actions fall back to a copy prompt on insecure origins, and reissue re-renders before copying so a rotated URL is never lost.
- Added an SVG favicon served at `/favicon.svg` and `/favicon.ico`.
- Added `PAGEBIN_DEV_ADMIN_HOSTNAMES` (dev-only, set in `wrangler.dev.toml`) to whitelist extra dashboard hostnames such as a Tailscale address; production configuration is unchanged.
- Rethemed the Markdown viewer to match the dashboard: warm charcoal palette, serif headings, amber accent, matching Mermaid theme. Side panels are more compact, frontmatter arrays of primitives render comma-separated, nested frontmatter sections use small-caps labels instead of bracket icons, and the mobile outline trigger is now a round hamburger button.

## 0.8.0 - 2026-07-12

- Added monotonic revisions, SHA-256 content identity, ETag-conditioned metadata mutations, tombstones, versioned content objects, legacy migration, and orphan cleanup to prevent lost updates and viewer-token resurrection.
- Added `pagebin verify` and `publish --verify` for raw-byte or stored-hash verification.
- Added inferred repository, project, host, Git, title, artifact-type, status, source-path, and agent metadata with explicit overrides.
- Versioned machine output with `schemaVersion: 1`; `watch --json` now emits JSON Lines events.
- Added protected local publication receipts, duplicate-publish prevention, file-only update lookup, `receipts`, and `show`.
- Added watcher ownership metadata and explicit supervision guidance.
- Added public `page-bin.com`, CLI `api.page-bin.com`, and Access-protected `admin.page-bin.com` origin separation.
- Added AES-256-GCM viewer-token recovery for dashboard Open and Copy link without exposing tokens in list responses.
- Added a responsive artifact dashboard with project/host grouping, search, filters, reissue, and delete actions.
- Expanded the `html-plans` skill with artifact contracts, focused recipes, verification guidance, and reusable HTML/log shells.
- Existing `*.workers.dev` viewer URLs are not redirected after the custom-domain migration. Reissue or reconstruct them on `page-bin.com`; configure `PAGEBIN_ENDPOINT=https://api.page-bin.com` for CLI management commands.

## 0.7.0 - 2026-07-07

- Changed viewer auto-reload polling to pause while the tab is hidden and back off from 2s to 60s while content is unchanged, instead of polling every second forever. Polling resets to 2s when the tab becomes visible or an update is detected. This cuts worker invocations from an abandoned viewer tab by ~98%.
- Fixed the weekly cleanup cron schedule to use `SUN` instead of `0` for the day of week, which Cloudflare's cron validation rejects.

## 0.6.0 - 2026-07-07

- Added `pagebin watch <file.html|file.md|file.markdown>` to publish a file, print the new viewer URL, and keep updating that artifact when the file changes.
- Fixed `pagebin watch` validation so watch-specific argument errors no longer mention `update`.
- Added `-h` and `--help` support for every subcommand.

## 0.5.0 - 2026-07-02

- Added Markdown publishing support for `.md` and `.markdown` files. The CLI renders Markdown to a dark HTML document before upload, with YAML frontmatter properties, GitHub-flavored Markdown, syntax-highlighted code blocks, and Mermaid diagrams. Markdown publishing uses the standard sandbox because the generated page needs scripts for rendering and interaction.

## 0.4.0 - 2026-06-18

- Added `pagebin update <artifact_id|viewer_url> <file.html>` to replace an existing artifact's HTML while preserving existing viewer URLs.
- Added `pagebin watch <artifact_id|viewer_url> <file.html>` to re-upload a file when it changes.
- Added viewer auto-reload: open pagebin viewer pages now poll for artifact updates and reload the iframe when content changes.
- Added a token-protected artifact version endpoint used by the viewer reload loop.
- Improved update reliability by rolling back HTML changes if metadata persistence fails.
- Improved watch reliability for editors that save files with atomic replacement.
