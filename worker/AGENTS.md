# Worker

## Versions

- `revision` is not a content version. It bumps on TTL updates, reissues, tombstones and pointer rollbacks, and the viewer's auto-reload poll keys off it. Content history lives in `versions[]` plus the `currentVersion` pointer.
- Rollback is a pointer move: it retargets `currentVersion` (idempotent, no new entry) and bumps `revision` so open viewers reload. New uploads append `maxVersion + 1` and take the pointer, so history never records that a rollback happened.
- Content dedupe compares `metadata.contentSha256`, never the `versions[]` head entry alone. An out-of-band writer (an older Worker during a deploy window) can move the head without maintaining `versions[]`, and a head-only comparison silently drops a real update (HTTP 200 with the wrong sha).
- `normalizeMetadata` synthesizes a head entry only when no `versions[]` entry references the current content. Healing on "last entry != head" fabricates a version after every pointer rollback.
- `cleanupOrphanedContent` keeps every key referenced by `versions[]`, not just `contentKey`. A Worker older than 0.12.0 running for over an hour permanently collects retained history and breaks pinned `/v/<n>` URLs, so a rollback below 0.12.0 is a data-loss event.
- Version-pinned routes use a path segment (`/p|/raw/<id>/<token>/v/<n>`) because the viewer already uses `?v=` as a cache-buster. One capability token covers all versions, so reissue revokes history routes too.

## Serving

- `/raw/` and `/download/` return the stored bytes, because `verify` hashes them. Serve-time changes such as the injected frame script belong on `/frame/` only.

## Admin hosts

`isAdminHostname` in `index.ts` decides which hosts route to the dashboard and auth endpoints; `authorizeDashboard` decides who gets in.

- `admin.page-bin.com` always routes admin and requires a session (Google OIDC, passkey or redeemed login link).
- `PAGEBIN_STAGE_ADMIN="1"` routes admin on every host except `page-bin.com` and `api.page-bin.com`, still behind a session.
- `localhost`, `127.0.0.1`, `::1` and `PAGEBIN_DEV_ADMIN_HOSTNAMES` route admin and skip sign-in entirely. Keep that list out of any deployed config.
- Login links (`POST /api/auth/login-link`) need both `PAGEBIN_PUBLISH_TOKEN` and a `PAGEBIN_SESSION_SECRET` of at least 32 UTF-8 bytes; without them the route answers 404 or 503.
