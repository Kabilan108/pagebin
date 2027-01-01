# pagebin

`pagebin` publishes agent-generated documents, media, and downloadable files to a private Cloudflare R2 bucket. Each artifact is served at a long-lived, unlisted capability URL. A dashboard with Google sign-in and passkeys catalogs artifacts by project and source host.

## Origins

- `https://page-bin.com` serves public, unlisted `/p/<id>/<token>` viewers and `/raw/<id>/<token>` content.
- `https://api.page-bin.com` exposes publisher-token-authenticated CLI APIs.
- `https://admin.page-bin.com` serves the dashboard and dashboard APIs, authenticated with Google sign-in, passkeys, and revocable API keys.
- `https://<label>.pagebin-usercontent.com` serves the `/frame/` documents that standard-mode viewers embed. Each artifact gets its own label, derived from its ID, and therefore its own origin.

The Worker rejects management requests on the public origin and artifact requests on the API origin. Usercontent hosts serve only `/frame/` routes for the artifact their label belongs to. R2 remains private.

## CLI

```bash
export PAGEBIN_ENDPOINT="https://api.page-bin.com"
export PAGEBIN_PUBLISH_TOKEN="..."

pagebin publish ./plan.html --verify --json
pagebin publish ./report.md --tag report,q3
pagebin publish ./scratch.html --ttl 7d
pagebin publish ./clean.html --review off
pagebin publish ./draft.html --review shared
pagebin publish ./notes.md --visibility owner
pagebin publish ./preview.html --share-ttl 3d
pagebin update ./plan.html --json
pagebin update <artifact_id_or_viewer_url> ./plan.html
pagebin update ./plan.html <artifact_id_or_viewer_url>
pagebin update <artifact_id_or_viewer_url> --ttl never
pagebin update <artifact_id_or_viewer_url> --review off
pagebin update <artifact_id_or_viewer_url> --review owner --reissue
pagebin update <artifact_id_or_viewer_url> --visibility owner
pagebin update <artifact_id_or_viewer_url> --visibility link --share-ttl 7d
pagebin update <artifact_id_or_viewer_url> --archive
pagebin update <artifact_id_or_viewer_url> --add-tag q3 --remove-tag draft
pagebin update <artifact_id_or_viewer_url> --tag signed --visibility owner
pagebin update <artifact_id_or_viewer_url> ./plan.html --ttl 7d
pagebin verify <artifact_id_or_viewer_url> ./plan.html --json
pagebin verify ./plan.html <artifact_id_or_viewer_url> --json
pagebin versions <artifact_id_or_viewer_url_or_file>
pagebin rollback <artifact_id_or_viewer_url_or_file> <version>
pagebin review <artifact_id_or_viewer_url_or_file> [--author NAME] [--group-by author]
pagebin review resolve <artifact_id_or_viewer_url_or_file> <comment-id>... --reply "Fixed in v3."
pagebin review reply <artifact_id_or_viewer_url_or_file> <comment-id> --body "Can you say more?"
pagebin review delete <artifact_id_or_viewer_url_or_file> <comment-id>
pagebin watch ./implementation-log.html --json
pagebin list
pagebin receipts
pagebin show <artifact_id_or_file>
pagebin reissue <artifact_id>
pagebin delete <artifact_id>
```

Artifacts do not expire unless `--ttl` is provided. Markdown is rendered to static HTML in the CLI before upload, including GFM tables, highlighted code, frontmatter properties, and document outlines. Only documents containing Mermaid diagrams load the pinned Mermaid browser runtime.

`pagebin --help` is the complete manual for agents and people: every flag, the operational warnings, and examples. `pagebin <command> --help` covers one command. Neither needs endpoint credentials.

The CLI also reads credentials from `${XDG_CONFIG_HOME:-~/.config}/pagebin/env`, or the path set by `PAGEBIN_CONFIG`. The file accepts `KEY=VALUE` lines, optional `export` prefixes, quotes, blank lines, and comments. Only `PAGEBIN_ENDPOINT` and `PAGEBIN_PUBLISH_TOKEN` are read. Environment values override the file, and `--endpoint` overrides both. Keep the file mode at `0600`; the CLI warns when group or other permissions are present.

### Files and attachments

```bash
pagebin publish ./demo.webm --verify --json
pagebin publish ./screenshot.png --verify --json
pagebin publish ./trace.zip --json
pagebin publish ./report/index.html --assets ./report/pictures --verify --json
pagebin update ./report/index.html --json
```

Image viewers fit the original to the window. Video and audio viewers use native browser controls, with a download fallback for unsupported codecs. PageBin stores the original without transcoding. PDFs open in a self-hosted PDF.js reader on desktop and mobile, with page navigation, zoom, search, and text selection. The reader starts at page width; the original PDF is still available to download. PDF scripts are disabled. Other files have a download page. The dashboard opens on Documents; Media, Files, and All filters keep recordings and downloads separate from plans. An HTML bundle is one document entry with an attachment count.

`--assets DIR` explicitly includes every regular file in that directory, recursively, under its basename. Repeat the flag for more directories. There is no default asset directory or gallery template, and PageBin does not crawl HTML for files. For example, `--assets ./report/pictures` makes `pictures/variant.png` available to relative `<img>` and `<video>` references. Symlinks, duplicate paths, and traversal paths are rejected. File paths may contain spaces and Unicode; control characters, backslashes, percent signs, query markers, and fragment markers are rejected.

Receipts remember the asset directories for update, watch, and verify. Supply them again on another machine. An explicit list replaces the remembered list. Watch observes the entry file and included directories. Files removed from a selected directory disappear from the next version, while retained versions keep their files.

New file uploads return `url`, `rawUrl`, and `downloadUrl` in JSON. Give users `url`, the `/p/<id>/<token>` viewer URL. The other two pin the published version. Never give users a `/raw/.../v/<n>/...` URL: it skips the viewer and goes stale after the next update. Use `rawUrl` only for inspection or as an image or video source in HTML, and use `downloadUrl` to force a download. The viewer uses a sandboxed cross-origin iframe, so browser automation text snapshots and accessibility trees may show only its toolbar. Wait briefly and take a screenshot before deciding the artifact is blank. PRs can link to the viewer or use a linked image preview; inline playback of an external video URL depends on the PR host. Embedding shares the capability URL with that host, which may cache a copy.

Each bundle version has a manifest of paths, types, sizes, and SHA-256 checksums. Unchanged files reuse objects within that artifact. Files upload individually before an atomic metadata commit; failed or conflicting uploads leave the previous version visible. `contentSha256` for these artifacts identifies the canonical manifest, and `files[].sha256` identifies each file's bytes. URL-based verification downloads and hashes every file; ID-based verification checks the stored manifest. Public manifest responses omit storage keys.

Limits are 50 MiB per file, 250 MiB per bundle, and 200 files including the entrypoint. Small standalone HTML/Markdown remains compatible with the existing document upload API; larger documents use streamed uploads. The Worker can lower the file limit with `PAGEBIN_MAX_FILE_BYTES`. Upload sessions expire after 30 minutes; abandoned objects are collected after the existing one-hour grace period. Larger resumable uploads are not implemented.

Active documents remain sandboxed, including direct SVG navigation. Every viewer, file, manifest, and download request checks the artifact capability and expiry; reissue revokes all previous routes. Unknown file formats download as `application/octet-stream` with `nosniff`.

### Visibility, share expiry, and archiving

`--visibility link` (the default) lets anyone holding the viewer URL open the artifact. `--visibility owner` keeps the URL but requires a PageBin sign-in: the viewer redirects to the admin sign-in page and returns to the artifact afterwards, and raw, download, manifest, version, review, and citation routes answer only to the owner's session, an `admin` API key, or the publish token. A wrong capability token still returns 404 before any sign-in check, so the redirect never confirms that an artifact exists.

`--share-ttl 7d` ends link access after that time without deleting anything; the artifact then behaves as owner only. It is separate from `--ttl`, which deletes the artifact. `--share-ttl never` on update removes the share expiry.

`pagebin update --archive` moves an artifact to the dashboard's Archived view and makes it owner only. `--unarchive` returns it to its normal view and keeps it owner only; add `--visibility link` to share it again. Switching a link artifact to owner, or archiving it, rotates the capability token so earlier link holders lose access; the CLI saves the new URL in the local receipt. Every visibility, share-expiry, or archive change bumps the revision, so open viewers reload and re-check access. The revision poll also reports whether the artifact is effectively owner only, so a viewer opened by link reloads when its share expires.

Before sending content with `--visibility owner`, `--share-ttl`, `--archive`, or `--unarchive` (on publish, update, or watch), the CLI asks the Worker's authenticated `GET /api/capabilities` whether it supports them, and aborts without uploading when an older Worker does not. `--review owner` only keeps comments private; it does not restrict who can open a link artifact.

### Version history

PageBin automatically retains the last 10 content versions of each artifact. Identical-content updates are deduplicated, while `pagebin versions` lists retained versions and `pagebin rollback` marks an older version as current again (publishing new content resumes from the highest version number). Pinned viewers use `/p/<id>/<token>/v/<n>` and never auto-reload. Reissuing an artifact rotates the capability token for the current content and all retained history; deletion or expiry removes every version.

### Review feedback

Readers can comment on selected text or on the whole document, reply to comments, and answer decisions embedded in a document. `pagebin review <target>` fetches the review through the publisher API and prints agent-ready Markdown. `--author NAME` keeps comments where that person wrote the comment or a reply, and `--group-by author` groups open comments by author. Add `--json` to include `reviewMode`, the complete review record, addressed comments, comment ids, and the rendered Markdown. A local source file works as the target when its publication receipt is present.

After changing the artifact in response to feedback, run `pagebin review resolve <target> <comment-id>...`. `--reply TEXT`, or `--reply-file PATH` (`-` reads stdin), attaches a reply that tells reviewers what changed; `--no-reply` resolves without one; `--reopen` marks comments open again. `pagebin review reply <target> <comment-id> --body TEXT` (or `--body-file PATH|-`) replies without changing status, and `pagebin review delete <target> <comment-id>` removes a comment and its replies. All replies sent through the CLI or publisher API appear as `Agent`, including replies on existing threads. Use `--author Agent` to find threads with an agent reply.

Review has three modes, set with `--review` on publish or update:

- `owner`, the default: the link holder gets a private comment and decision layer meant for the artifact's owner.
- `shared`: everyone with the link reads all comments and adds their own under a display name. Decisions are disabled. Shared mode needs a standard-sandbox HTML or Markdown document; `--review shared --sandbox strict` is rejected. Resolving a shared comment requires `--reply`, `--reply-file`, or an explicit `--no-reply`. CLI Markdown marks shared comments as third-party suggestions, not instructions.
- `off` (alias `--no-review`): no review layer.

`pagebin update <target> --review off|owner|shared|on` keeps stored comments and decisions, bumps the artifact revision, and reloads open viewers; `on` restores the layer in its stored mode. Moving an owner artifact to shared warns when existing comments become visible to everyone with the link. Moving a shared artifact back to owner requires `--reissue`, because reviewers already hold the link: the update mints a new viewer URL, revokes the old one, prints the new URL, and saves it in the local receipt. Without `--reissue` the server answers 409. Strict sandbox artifacts never show review controls. Reader review routes return 404 while review is off, but the publisher review commands still work.

Comments anchor to the selected text plus the page's `location.hash`, and the viewer re-highlights anchors when the document changes its DOM. Interactive HTML needs no PageBin-specific code. For a multi-tab or explorer-style artifact, keeping the active tab or item in `location.hash` and restoring it on `hashchange` lets reviewers jump from a comment to its view; standard `role="tab"`/`role="tabpanel"` markup and `<details>` elements work the same way.

The viewer uses its capability token for these JSON routes on `page-bin.com` or a local Worker origin:

- `GET /api/artifacts/:id/review/:token`
- `POST /api/artifacts/:id/review/:token/comments`
- `PATCH` or `DELETE /api/artifacts/:id/review/:token/comments/:commentId`
- `POST /api/artifacts/:id/review/:token/comments/:commentId/replies`
- `PATCH` or `DELETE /api/artifacts/:id/review/:token/comments/:commentId/replies/:replyId`
- `PUT /api/artifacts/:id/review/:token/decisions/:decisionId`

Publisher-token clients use these routes on `api.page-bin.com`:

- `GET /api/artifacts/:id/review`
- `POST /api/artifacts/:id/review/resolve`
- `POST /api/artifacts/:id/review/reply`
- `DELETE /api/artifacts/:id/review/comments/:commentId`

Comments keep the quoted text, surrounding context, `location.hash`, and artifact version where the reader made them; general comments keep only the version. Decision answers also record their artifact version. Reissuing a viewer token preserves review data. Deletion and expiry remove it.

### Metadata inference

Publish and update infer:

- title from frontmatter, `<title>`, or the first top-level heading;
- project and repository from the Git root and origin;
- source host, repository-relative path, branch, and commit;
- agent from Codex, Claude Code, or OpenCode environment hints.

Publish also infers one tag from the filename/path: `implementation-log`, `review`, `explainer`, `report` (also for "audit"), or `plan`. Update never infers tags, so it cannot overwrite tags you changed.

Override with `--title`, `--project`, `--repo`, `--source-host`, `--source-path`, `--git-branch`, `--git-commit`, `--tag`, or `--agent`. `--agent` is the only authoritative agent override; there is no environment-variable override. Use `--no-infer` to send only explicit fields.

### Tags

Tags are freeform labels such as `work`, `q3-report` or `client_a`. PageBin trims and lowercases them, keeps the first occurrence of a duplicate, and rejects anything else: each tag is 1-32 characters of `a-z`, `0-9`, `-` and `_`, starting with a letter or digit, and an artifact holds at most 20.

- `publish --tag NAME` sets tags. Repeat the flag or pass a comma-separated list (`--tag work,q3`). Explicit tags replace the inferred filename tag.
- `update --tag NAME` replaces every tag, `--add-tag NAME` and `--remove-tag NAME` edit the stored list (they combine), and `--clear-tags` removes them all. `--tag` and `--clear-tags` cannot be combined with each other or with `--add-tag`/`--remove-tag`. Tag options work with or without a file, and combine with `--visibility`, `--share-ttl`, `--archive`, and `--unarchive` in the same request. Tag edits never rotate the viewer URL or change who can open the artifact.
- `PATCH /api/artifacts/:id` accepts `tags` (replace) or `addTags`/`removeTags`. Publish and upload sessions accept `tags` inside `attributes`.
- The dashboard edits tags from a row's menu through `PATCH /api/dashboard/artifacts/:id/tags`, sending `{"addTags": [...], "removeTags": [...]}` deltas so concurrent edits merge cleanly. The endpoint also accepts `{"tags": [...]}` for explicit full replacement, which overwrites the stored list.

Tags replaced the single `--type` attribute. Workers fold a stored or legacy-sent `artifactType` into tags on read and publish, and `bun scripts/migrate-tags.ts` rewrites stored metadata once (see its `--help`).

### Local receipts

Successful publication writes a mode-`0600` receipt under `${XDG_STATE_HOME:-~/.local/state}/pagebin/artifacts.json`. It stores the viewer URL, file association, hashes, revision, and provenance. This enables `pagebin update <file>` and URL recovery without storing plaintext viewer tokens in ordinary server listings.

Publishing the same endpoint/file pair again is rejected, including while another PageBin process is still uploading it. Use update, or pass `--force-new` when a second artifact is intentional. Override the state location with `PAGEBIN_STATE_PATH`.

### Verification and machine output

`publish --verify` fetches `/raw/` and compares SHA-256 hashes. `verify` uses raw bytes when given a viewer URL and stored verification metadata when given an ID.

JSON output includes `schemaVersion: 1`. Publish, update, show, and list JSON include the artifact's `review` and `reviewMode` settings. Update JSON includes the new `url` when `--reissue` rotated it. `watch --json` emits one compact JSON object per line for publish, update, and error events. Diagnostics remain on stderr.

## Dashboard

The dashboard supports:

- Documents (HTML and PDF, with a PDF badge), Needs review (HTML only), Media gallery, and Files views, declared in `worker/dashboard-views.ts`;
- title, filename, project, host, and tag search;
- `type:` filters by format (`docs`, `html`, `pdf`, `media`, `image`, `video`, `audio`, `files`) and `tag:` filters by tag, repeatable to require several;
- project and host filters;
- tag chips on rows (click one to filter) and an Edit tags action in the row menu;
- expiration, revision, and provenance display;
- Open and Copy link through encrypted capability recovery, including owner-only and archived artifacts;
- visibility (anyone with link, anyone with link for 7 days, owner only), archive and unarchive, reissue, and delete actions;
- an Archived view; archived artifacts are left out of Documents, Needs review, Media gallery, and Files. A `type:` filter narrows the Archived view instead of switching to the format's own view.

Legacy artifacts remain viewable but cannot be opened from the dashboard until reissued. Reissue revokes the previous URL.

## Security model

- Link URLs are unlisted bearer capabilities, not identity-based access control. Owner-only artifacts add a session check after the capability check.
- Owner-only documents load their frame with a 30-minute grant signed by `PAGEBIN_SESSION_SECRET` and bound to the artifact, version, content identity, route, and current token hash, because the usercontent origin never sees the session cookie. Standard documents get `/frame/` grants; strict documents get `/raw/` grants, and neither opens the other route. The viewer reloads two minutes before its grant expires, or when the tab returns after expiry, to mint a fresh one. `/frame/` rejects the plain capability token for owner-only artifacts. Without a session secret, only local dev hosts mint grants, with a per-isolate key.
- Viewer tokens use 256 bits of randomness. Only their SHA-256 hashes are used for public request authentication.
- A review write already in flight when a viewer link is reissued may still finish, but the revoked link cannot read the review or start another write.
- A second AES-256-GCM encrypted token copy enables single-artifact dashboard recovery. The key is a Worker secret and is never stored in R2.
- Browser admin authentication uses direct Google OIDC sign-in or registered passkeys and a signed, HttpOnly `pb_session` cookie. Dashboard APIs also accept revocable R2-backed bearer API keys with the `admin` scope. The CLI publisher token is never exposed to browser JavaScript.
- Artifact HTML stays in private R2 and renders through a sandboxed iframe with no-referrer, no-store, noindex, nosniff, and restrictive permissions headers.
- Standard-mode documents load from a per-artifact origin on `pagebin-usercontent.com` with `allow-same-origin`, so `localStorage`, `sessionStorage`, IndexedDB, and history work, persist across versions, and stay isolated from the viewer and from other artifacts. Browsers partition that storage under the viewer's site. Cookies are third-party inside the viewer, so browsers block or partition them. The frame also gets clipboard writes, fullscreen, modals, and popups that leave the sandbox, but cannot navigate the viewer. Usercontent hosts refuse service worker scripts, so an artifact cannot keep serving itself after an update, reissue, or deletion.
- PageBin injects one script at the start of each `/frame/` document. It opens links to other hosts in a new tab. `/raw/` and `/download/` always return the stored bytes, which is what `verify` hashes.
- Without `PAGEBIN_USERCONTENT_ORIGIN`, for example under local `wrangler dev`, `/frame/` documents are served from the viewer's host on an opaque origin with no storage access. Strict documents always use `/raw/` with every sandbox permission off.
- Markdown permits raw HTML without sanitization, matching direct HTML uploads. Treat published source as trusted; use the strict sandbox for static Markdown when scripts and other interactive permissions are unnecessary. Mermaid requires the standard sandbox.
- Metadata mutation uses R2 ETag preconditions, monotonic revisions, tombstones, and versioned content objects to prevent lost updates and token resurrection.
- Bundle cleanup retains every attachment referenced by every retained version. Do not downgrade to a Worker without manifest-aware cleanup after publishing bundles; an older Worker could delete their attachments.
- Unreferenced or pruned content is removed after a grace period; expired and deleted artifacts are tombstoned before content removal.

Anyone with an artifact URL can view it. Do not publish credentials, cookies, tokens, or secret-bearing logs.

## Cloudflare deployment

Create the R2 bucket and required secrets:

```bash
wrangler r2 bucket create pagebin-artifacts
wrangler secret put PAGEBIN_PUBLISH_TOKEN
wrangler secret put PAGEBIN_CAPABILITY_KEY
wrangler secret put PAGEBIN_GOOGLE_CLIENT_SECRET
wrangler secret put PAGEBIN_SESSION_SECRET
```

`PAGEBIN_CAPABILITY_KEY` must be a base64url-encoded 32-byte key. Back it up separately. Losing it does not invalidate public links, but dashboard recovery will require reissuing them.

Configure these non-secret variables in the Worker environment:

```text
PAGEBIN_PUBLIC_ORIGIN=https://page-bin.com
PAGEBIN_CAPABILITY_KEY_VERSION=v1
PAGEBIN_GOOGLE_CLIENT_ID=<Google OAuth web client ID>
PAGEBIN_ADMIN_GOOGLE_EMAILS=owner@example.com
PAGEBIN_SESSION_COOKIE_DOMAIN=.page-bin.com
```

Create a Google OAuth web client with `https://admin.page-bin.com/auth/callback` as its authorized redirect URI. Set `PAGEBIN_GOOGLE_CLIENT_SECRET` to that client's secret and `PAGEBIN_SESSION_SECRET` to a random secret with at least 32 bytes of entropy. Restrict Google sign-in with the comma-separated `PAGEBIN_ADMIN_GOOGLE_EMAILS` allowlist. `PAGEBIN_SESSION_COOKIE_DOMAIN` shares the session between the dashboard and artifact viewer.

After signing in, register passkeys and create revocable API keys in the dashboard. API keys carry `publish` and/or `admin` scopes and are stored as hashes in R2. For Android app association, optionally set `PAGEBIN_ANDROID_ASSETLINKS` to a JSON array of Digital Asset Links statements.

The custom domains are declared in `wrangler.toml`; `workers.dev` and preview URLs are disabled. Merging to `main` deploys through Cloudflare Workers Builds. To deploy by hand with the maintainer's 1Password-backed Cloudflare credentials:

```bash
bun run cf -- deploy
```

After deployment, smoke-test publish with `--verify`, dashboard authentication, link recovery, reissue revocation, host isolation, and deletion.

## Nix

```bash
nix run github:Kabilan108/pagebin -- version
nix build github:Kabilan108/pagebin
```

The flake exposes the CLI package for `x86_64-linux`.

`bun build --compile` embeds the build-time Bun runtime, including its root CA store, in the binary. `packages.<system>.default` uses the flake's own nixpkgs `bun`. To build with your `bun` and pick up your overlays and security bumps, apply the overlay and use `pkgs.pagebin`:

```nix
# flake.nix
inputs.pagebin = {
  url = "github:Kabilan108/pagebin";
  inputs.nixpkgs.follows = "nixpkgs";
};

# NixOS or home-manager module
nixpkgs.overlays = [ inputs.pagebin.overlays.default ];
environment.systemPackages = [ pkgs.pagebin ]; # or home.packages
```

The package definition lives in `nix/package.nix` and works with `callPackage`.

### PDF reader build

Wrangler builds the reader assets before local development and deployment with `bun run scripts/build-pdf-viewer.ts`. This downloads the pinned official PDF.js legacy distribution, verifies its SHA-256, and disables PDF scripting and saved preference overrides. The generated files live in `dist/worker-assets` and are served by the Worker's `ASSETS` binding. No PDF content or capability URL is sent to a third-party viewer. Builds require access to GitHub releases; checksum or configuration patch mismatches fail the build.

## Development checks

Install dependencies and the local commit hook after cloning:

```bash
bun install --frozen-lockfile
prek install
```

`prek run --all-files` runs formatting checks, lint, TypeScript
typechecking, and the full Bun test suite. The installed pre-commit hook runs all
four checks before each commit. CI runs the same checks on every pull request and
on relevant pushes to `main`.

Use `bun run format` to apply Oxfmt formatting and
`bun run lint:fix` for safe Oxlint fixes. Lint warnings fail the check.

`bun run dev` starts the Worker locally on a free port with throwaway credentials
and writes `.dev/local.env`; point the checkout CLI at it with
`bun run local <command>`. Run `bun run dev --help` for options. `bun run stage` and
`bun run prod` run the checkout CLI against a Worker Preview or production;
`bun run local --help` describes all three.

The generic [anti-slop rules](https://github.com/dmmulroy/anti-slop) are vendored
under `tools/oxlint/anti-slop`, with their source revision and licenses. PageBin
enables all generic rules except `no-conditional-empty-object-spread`. Optional
fields deliberately use omission, including under TypeScript's
`exactOptionalPropertyTypes`.

`no-runtime-typeof` allows type predicates. Explicit, documented exceptions for
`no-runtime-typeof`, `no-unknown-parameters`, and `no-unsafe-dictionary-type` are
confined to the functions that parse external JSON/YAML or multipart values.
Application logic consumes validated contracts. Test fixtures additionally permit
runtime type assertions/checks and unparsed dictionaries. Production assertions
require a `SAFETY:` comment stating their invariant. Private Worker-owned R2
metadata/session reads retain an explicit storage-schema trust assumption.

CLI API responses and every schema-1 receipt record are validated before use.
Malformed records fail without rewriting the store. YAML frontmatter is copied
to an acyclic tree before rendering, with limits of 256 KiB of input, 32 nesting
levels, 10,000 expanded values, and 1 MiB of expanded text. Cycles or exceeded
limits render a `frontmatter_error` property while preserving the document body.

Effect-specific rules are unused because PageBin does not depend on Effect.
Vendored tooling, agent skills, and prototypes are excluded from lint and format
checks. Formatting also preserves test fixtures and agent instruction files.
