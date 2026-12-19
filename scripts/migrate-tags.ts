// `bun scripts/migrate-tags.ts`: one-shot, idempotent backfill that moves the retired
// `attributes.artifactType` into `attributes.tags` in every stored artifacts/*/metadata.json.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { getPlatformProxy } from "wrangler";

import { DASHBOARD_INDEX_KEY, LEGACY_DASHBOARD_INDEX_KEYS } from "../shared/dashboard-index.ts";
import { isStoredTagList, migrateLegacyArtifactType } from "../shared/tags.ts";
import { agentOpPrefix } from "./cloudflare.ts";
import {
  isJsonObject,
  type JsonObject,
  PREVIEW_BUCKET,
  PROD_BUCKET,
  ROOT,
} from "./fixtures/lib.ts";

const USAGE = `Usage: bun scripts/migrate-tags.ts --target local|preview|prod [--dry-run] [--confirm-prod]

Moves attributes.artifactType into attributes.tags in every artifacts/*/metadata.json ("other" is
dropped), writes each object back only if its ETag still matches, then deletes the dashboard index
so it rebuilds with tags and the "pdf" kind. Safe to re-run: migrated objects are left alone.

  --target local    This checkout's .wrangler/state R2, read by \`bun run dev\`.
  --target preview  The ${PREVIEW_BUCKET} bucket shared by Worker Previews.
  --target prod     The production ${PROD_BUCKET} bucket. Requires --confirm-prod.
  --dry-run         Report what would change without writing.
  --confirm-prod    Required with --target prod.

Remote targets relaunch under Node (Bun's fetch cannot carry wrangler's remote bindings) and,
unless CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are set, under agent-op with .env.cloudflare.`;

const WRITE_ATTEMPTS = 3;

const METADATA_CONTENT_TYPE = "application/json; charset=utf-8";

type Target = "local" | "preview" | "prod";

export interface StoredText {
  text: string;
  etag: string;
}

// The slice of an R2 bucket the migration needs. putIfMatch returns false on an ETag mismatch.
export interface MigrationStore {
  listKeys(prefix: string): Promise<string[]>;
  get(key: string): Promise<StoredText | null>;
  putIfMatch(key: string, text: string, etag: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

export type MetadataMigration =
  | { status: "unchanged" }
  | { status: "malformed"; reason: string }
  | { status: "migrated"; text: string; tags: string[] };

export interface MigrationReport {
  scanned: number;
  migrated: string[];
  unchanged: number;
  malformed: string[];
  conflicts: string[];
  deletedIndexes: string[];
}

export function isMetadataKey(key: string): boolean {
  return /^artifacts\/[^/]+\/metadata\.json$/.test(key);
}

// Pure transform for one metadata.json body. Re-running it on its own output reports "unchanged".
export function migrateMetadataText(text: string): MetadataMigration {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "malformed", reason: "invalid JSON" };
  }

  if (!isJsonObject(parsed)) return { status: "malformed", reason: "not a JSON object" };

  const attributes = parsed.attributes;

  if (attributes === undefined) return { status: "unchanged" };

  if (!isJsonObject(attributes))
    return { status: "malformed", reason: "attributes is not an object" };

  if (attributes.tags !== undefined && !isStoredTagList(attributes.tags))
    return { status: "malformed", reason: "attributes.tags is not an array of valid tag names" };

  if (!Object.hasOwn(attributes, "artifactType")) return { status: "unchanged" };

  const { tags } = migrateLegacyArtifactType(attributes);
  const nextAttributes: JsonObject = { ...attributes };

  delete nextAttributes.artifactType;

  if (tags) nextAttributes.tags = tags;
  else delete nextAttributes.tags;

  return {
    status: "migrated",
    text: JSON.stringify({ ...parsed, attributes: nextAttributes }),
    tags: tags ?? [],
  };
}

export async function runMigration(
  store: MigrationStore,
  dryRun: boolean,
  log: (line: string) => void = () => {},
): Promise<MigrationReport> {
  const report: MigrationReport = {
    scanned: 0,
    migrated: [],
    unchanged: 0,
    malformed: [],
    conflicts: [],
    deletedIndexes: [],
  };

  const keys = (await store.listKeys("artifacts/")).filter(isMetadataKey);

  for (const key of keys) {
    report.scanned += 1;

    const outcome = await migrateKey(store, key, dryRun);

    if (outcome.status === "unchanged") report.unchanged += 1;
    else if (outcome.status === "malformed") {
      report.malformed.push(key);
      log(`skip ${key}: ${outcome.reason}`);
    } else if (outcome.status === "conflict") {
      report.conflicts.push(key);
      log(`conflict ${key}: changed ${WRITE_ATTEMPTS} times while migrating; re-run to retry`);
    } else {
      report.migrated.push(key);
      log(`${dryRun ? "would migrate" : "migrated"} ${key} -> tags [${outcome.tags.join(", ")}]`);
    }
  }

  if (dryRun) return report;

  // Legacy indexes are orphans either way; the current one is stale only if metadata changed.
  const indexKeys = [
    ...(report.migrated.length > 0 ? [DASHBOARD_INDEX_KEY] : []),
    ...LEGACY_DASHBOARD_INDEX_KEYS,
  ];

  for (const indexKey of indexKeys) {
    if (await store.get(indexKey)) {
      await store.delete(indexKey);
      report.deletedIndexes.push(indexKey);
      log(`deleted ${indexKey} so the dashboard index rebuilds`);
    }
  }

  return report;
}

type KeyOutcome =
  | { status: "unchanged" }
  | { status: "malformed"; reason: string }
  | { status: "conflict" }
  | { status: "migrated"; tags: string[] };

async function migrateKey(
  store: MigrationStore,
  key: string,
  dryRun: boolean,
): Promise<KeyOutcome> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const stored = await store.get(key);

    if (!stored) return { status: "unchanged" };

    const migration = migrateMetadataText(stored.text);

    if (migration.status !== "migrated") return migration;

    if (dryRun || (await store.putIfMatch(key, migration.text, stored.etag))) {
      return { status: "migrated", tags: migration.tags };
    }
  }

  return { status: "conflict" };
}

interface ProxyObject {
  etag: string;
  text(): Promise<string>;
}

interface ProxyBucket {
  get(key: string): Promise<ProxyObject | null>;
  put(
    key: string,
    value: string,
    options: { httpMetadata: { contentType: string }; onlyIf: { etagMatches: string } },
  ): Promise<object | null>;
  list(options: {
    prefix: string;
    cursor?: string;
  }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
  delete(key: string): Promise<void>;
}

function proxyStore(bucket: ProxyBucket): MigrationStore {
  return {
    async listKeys(prefix) {
      const keys: string[] = [];
      let cursor: string | undefined;

      do {
        const page = await bucket.list(cursor ? { prefix, cursor } : { prefix });

        keys.push(...page.objects.map((object) => object.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);

      return keys;
    },
    async get(key) {
      const object = await bucket.get(key);

      return object ? { text: await object.text(), etag: object.etag } : null;
    },
    async putIfMatch(key, text, etag) {
      const written = await bucket.put(key, text, {
        httpMetadata: { contentType: METADATA_CONTENT_TYPE },
        onlyIf: { etagMatches: etag },
      });

      return written !== null;
    },
    delete: (key) => bucket.delete(key),
  };
}

interface TemporaryConfig {
  path: string;
  cleanup: () => void;
}

interface MigrationOptions {
  target: Target;
  dryRun: boolean;
}

function remoteConfig(bucket: string): TemporaryConfig {
  const directory = mkdtempSync(join(tmpdir(), "pagebin-migrate-tags-"));
  const path = join(directory, "wrangler.json");

  writeFileSync(
    path,
    JSON.stringify({
      name: "pagebin-migrate-tags",
      compatibility_date: "2024-11-01",
      r2_buckets: [{ binding: "ARTIFACTS", bucket_name: bucket, remote: true }],
    }),
  );

  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function parseOptions(): MigrationOptions {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "confirm-prod": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const target = values.target;

  if (target !== "local" && target !== "preview" && target !== "prod") {
    throw new Error(`--target must be local, preview, or prod.\n\n${USAGE}`);
  }

  if (target === "prod" && !values["confirm-prod"]) {
    throw new Error("refusing to touch production without --confirm-prod.");
  }

  if (target !== "prod" && values["confirm-prod"]) {
    throw new Error("--confirm-prod only applies to --target prod.");
  }

  return { target, dryRun: values["dry-run"] };
}

// Wrangler's remote bindings route through undici, which Bun's fetch ignores
// (https://github.com/oven-sh/bun/issues/39247), so remote targets run this file under Node.
async function relaunchUnderNode(): Promise<number> {
  const hasCredentials = Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() && process.env.CLOUDFLARE_API_TOKEN?.trim(),
  );

  const prefix = hasCredentials ? null : agentOpPrefix();

  if (prefix && "error" in prefix) throw new Error(prefix.error);

  const argv = [
    ...(prefix?.argv ?? []),
    "node",
    fileURLToPath(import.meta.url),
    ...process.argv.slice(2),
  ];

  const child = spawn(argv[0]!, argv.slice(1), { cwd: ROOT, stdio: "inherit" });

  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const { target, dryRun } = parseOptions();

  if (target !== "local" && process.versions.bun) {
    process.exitCode = await relaunchUnderNode();

    return;
  }

  if (target !== "local" && !process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    throw new Error(
      "remote targets need Cloudflare credentials; run `bun scripts/migrate-tags.ts`.",
    );
  }

  const bucketName = target === "prod" ? PROD_BUCKET : target === "preview" ? PREVIEW_BUCKET : null;
  const config = bucketName ? remoteConfig(bucketName) : null;

  const proxy = await getPlatformProxy<{ ARTIFACTS: ProxyBucket }>(
    config
      ? { configPath: config.path, persist: false }
      : {
          configPath: join(ROOT, "wrangler.dev.toml"),
          persist: { path: join(ROOT, ".wrangler", "state", "v3") },
        },
  );

  try {
    console.log(
      `${dryRun ? "dry run: " : ""}migrating tags in ${bucketName ?? "local dev R2"} (${target})`,
    );

    const report = await runMigration(proxyStore(proxy.env.ARTIFACTS), dryRun, (line) =>
      console.log(line),
    );

    console.log(
      `scanned ${report.scanned}, ${dryRun ? "would migrate" : "migrated"} ${report.migrated.length}, unchanged ${report.unchanged}, malformed ${report.malformed.length}, conflicts ${report.conflicts.length}`,
    );

    if (report.conflicts.length > 0) process.exitCode = 1;
  } finally {
    await proxy.dispose();
    config?.cleanup();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`migrate-tags: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
