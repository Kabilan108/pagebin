---
name: pagebin-release-deploy
description: Use when finishing user-facing PageBin CLI changes, publishing or installing a release, deploying the Worker, verifying production, or checking whether the Worker and CLI are in sync.
---

# PageBin release and deploy

Follow the CLI release policy in the repository's `AGENTS.md`. Manual Worker deployments require an explicit request.

## Preflight

1. Inspect `git status`, the current branch, recent tags, and the remote release state.
2. Preserve unrelated user changes. Stop if the requested release cannot be isolated safely.
3. Run `bun test`, `bun run typecheck`, `bun run build`, and `git diff --check` in proportion to the change.
4. Run the requested review boundary and resolve true positives before publishing.
5. Never print resolved Cloudflare credentials or include them in tool output.

## Deploy the Worker

Merging to `main` deploys the Worker through Cloudflare Workers Builds. For a manual deploy, `bun run cf` loads Cloudflare credentials from 1Password through `agent-op` and `.env.cloudflare`:

```sh
bun run cf -- deploy
```

If `agent-op` is missing or cannot resolve the references, stop and report it.

Capture the Cloudflare Worker version ID. Verify production with read-only checks:

- `https://page-bin.com/robots.txt` returns 200.
- A missing public route returns the branded HTML 404.
- A missing API route returns a plain-text 404.
- If the change affects the authenticated dashboard, sign in at `https://admin.page-bin.com` (Google, passkey, or a one-time link from `pagebin auth login-link`) without exposing the link or capability URLs.

## Publish a CLI release

1. Review changes on `main` since the last release. Choose the next semantic version and check that neither the tag nor the GitHub release already exists.
2. Update `package.json`, `CHANGELOG.md` and the lockfile if needed. Run the repository checks and build, then land the version bump on `main`.
3. Track the `release.yml` run for that exact commit by run ID. After checks pass, the workflow creates the tag and GitHub release for the unpublished version. Leave both to CI.
4. Verify that `v<version>` points to the release commit. Download `pagebin-linux-x64` and its `.sha256` file, verify the checksum, then run the downloaded binary with `--version` and compare it with the tag.

## Install the CLI

On hosts managed by `~/dotfiles`, follow that repo's instructions to update only the `pagebin` flake input and activate the target host's configuration. Check that the locked revision matches the release tag. A later commit on `main` can still print the same version because the CLI reads it from `package.json`.

Check which `pagebin` the user's shell resolves, run `pagebin --version`, and exercise the requested change. Use a local or staging target for checks that write data.

## Report

Report the commit, release URL and version or Worker version ID, and checks performed. For CLI work, say whether the local installation changed and which version you verified. Never include credentials, deployment-token values, publish tokens, or artifact capability URLs.
