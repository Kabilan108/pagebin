// `bun run dev:seed`: loads a fixture bundle from the private fixtures bucket into local dev R2
// or the Worker Previews bucket, then prints each artifact with its test viewer token.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { unzipSync } from "fflate";

import { rebaseExpiry } from "./clean.ts";
import {
  assertWritableBucket,
  type BundleArtifact,
  type BundleManifest,
  bundlePrefix,
  DASHBOARD_INDEX_KEY,
  FIXTURES_BUCKET,
  FixtureError,
  fixturesCacheDir,
  fixturesStateFile,
  isJsonObject,
  LOCAL_BUCKET,
  mapPool,
  PREVIEW_BUCKET,
  PROD_BUCKET,
  R2Rest,
  requireCloudflareCredentials,
  ROOT,
  sha256Hex,
} from "./lib.ts";
import { listLocalKeys, openLocalBucket, readLocalEnv } from "./local.ts";

const USAGE = `Usage: bun run dev:seed --target local|preview [--bucket NAME] [--bundle v1] [--reset] [--refresh]

Loads a fixture bundle from the ${FIXTURES_BUCKET} R2 bucket (cached under ~/.cache/pagebin/fixtures/).

  --target local    This checkout's .wrangler/state R2, read by \`bun run dev\` (no restart needed).
  --target preview  The ${PREVIEW_BUCKET} R2 bucket used by Worker Previews; created if missing.
  --bucket NAME     Preview bucket override. ${PROD_BUCKET} is always refused.
  --bundle NAME     Bundle version (default v1).
  --reset           Delete everything under artifacts/ and _index/ in the target first.
  --refresh         Download the bundle again instead of using the cache.`;

type Target = "local" | "preview";

interface Options {
  target: Target;
  bucket: string;
  bundle: string;
  reset: boolean;
  refresh: boolean;
}

interface SeedObject {
  key: string;
  bytes: Uint8Array;
  contentType: string | null;
  customMetadata: Record<string, string>;
}

interface TargetBucket {
  name: string;
  list(prefix: string): Promise<string[]>;
  put(object: SeedObject): Promise<void>;
  delete(key: string): Promise<void>;
  close(): Promise<void>;
}

function parseOptions(): Options {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      bucket: { type: "string" },
      bundle: { type: "string", default: "v1" },
      reset: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (values.target !== "local" && values.target !== "preview") {
    throw new FixtureError(`--target must be local or preview.\n\n${USAGE}`);
  }

  if (values.bucket !== undefined && values.target !== "preview") {
    throw new FixtureError("--bucket only applies to --target preview.");
  }

  const bucket = values.target === "local" ? LOCAL_BUCKET : (values.bucket ?? PREVIEW_BUCKET);

  assertWritableBucket(bucket);
  bundlePrefix(values.bundle);

  return {
    target: values.target,
    bucket,
    bundle: values.bundle,
    reset: values.reset,
    refresh: values.refresh,
  };
}

function isManifest(value: unknown): value is BundleManifest {
  return (
    isJsonObject(value) &&
    value.format === 1 &&
    isJsonObject(value.archive) &&
    typeof value.archive.sha256 === "string" &&
    Array.isArray(value.artifacts) &&
    Array.isArray(value.objects)
  );
}

function parseManifest(bytes: Uint8Array): BundleManifest {
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));

  if (!isManifest(value))
    throw new FixtureError("bundle manifest.json is not a format 1 manifest.");

  return value;
}

// Bundles are immutable per name, so a cache whose archive matches the manifest hash is reused.
async function loadBundle(
  options: Options,
): Promise<{ manifest: BundleManifest; archive: Uint8Array }> {
  const cacheDir = fixturesCacheDir(options.bundle);
  const manifestPath = join(cacheDir, "manifest.json");
  const archivePath = join(cacheDir, "bundle.zip");

  if (!options.refresh && existsSync(manifestPath) && existsSync(archivePath)) {
    const manifest = parseManifest(readFileSync(manifestPath));
    const archive = new Uint8Array(readFileSync(archivePath));

    if (sha256Hex(archive) === manifest.archive.sha256) {
      console.log(`bundle ${options.bundle}: cached at ${cacheDir}`);

      return { manifest, archive };
    }
  }

  const rest = new R2Rest(await requireCloudflareCredentials(import.meta.path));
  const prefix = bundlePrefix(options.bundle);
  const manifestBytes = await rest.get(FIXTURES_BUCKET, `${prefix}manifest.json`);

  if (!manifestBytes)
    throw new FixtureError(`${FIXTURES_BUCKET}/${prefix}manifest.json does not exist.`);

  const manifest = parseManifest(manifestBytes);
  const archive = await rest.get(FIXTURES_BUCKET, manifest.archive.path);

  if (!archive || sha256Hex(archive) !== manifest.archive.sha256) {
    throw new FixtureError(
      `${FIXTURES_BUCKET}/${manifest.archive.path} is missing or does not match its manifest hash.`,
    );
  }

  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(archivePath, archive);
  writeFileSync(manifestPath, manifestBytes);
  console.log(`bundle ${options.bundle}: downloaded to ${cacheDir}`);

  return { manifest, archive };
}

function bundleObjects(manifest: BundleManifest, archive: Uint8Array, now: number): SeedObject[] {
  const files = unzipSync(archive);

  const rebased = new Map<string, number>(
    manifest.artifacts.flatMap((artifact) =>
      artifact.expiresInDays === null
        ? []
        : [[`artifacts/${artifact.id}/metadata.json`, artifact.expiresInDays]],
    ),
  );

  return manifest.objects.map((object) => {
    const bytes = files[`objects/${object.key}`];

    if (!bytes || sha256Hex(bytes) !== object.sha256) {
      throw new FixtureError(`bundle object ${object.key} is missing or corrupt.`);
    }

    if (!object.key.startsWith("artifacts/"))
      throw new FixtureError(`bundle object ${object.key} is outside artifacts/.`);

    const days = rebased.get(object.key);

    return {
      key: object.key,
      bytes: days === undefined ? bytes : rebaseExpiry(bytes, days, now),
      contentType: object.contentType,
      customMetadata: object.customMetadata,
    };
  });
}

async function localTarget(): Promise<TargetBucket> {
  const { bucket, dispose } = await openLocalBucket();

  return {
    name: `${LOCAL_BUCKET} (.wrangler/state)`,
    list: (prefix) => listLocalKeys(bucket, prefix),
    put: async (object) => {
      await bucket.put(object.key, object.bytes, {
        ...(object.contentType ? { httpMetadata: { contentType: object.contentType } } : {}),
        customMetadata: object.customMetadata,
      });
    },
    delete: (key) => bucket.delete(key),
    close: dispose,
  };
}

// The REST API cannot set custom metadata, so preview thumbnails lack their version tag and the
// dashboard regenerates them on first view.
async function previewTarget(bucket: string): Promise<TargetBucket> {
  const rest = new R2Rest(await requireCloudflareCredentials(import.meta.path));

  console.log(`preview bucket ${bucket}: ${await rest.ensureBucket(bucket)}`);

  return {
    name: bucket,
    list: async (prefix) => (await rest.list(bucket, prefix)).map((object) => object.key),
    put: (object) => rest.put(bucket, object.key, object.bytes, object.contentType),
    delete: (key) => rest.delete(bucket, key),
    close: async () => {},
  };
}

interface SeededArtifact {
  id: string;
  source: BundleArtifact["source"];
  kind: string;
  title: string;
  sandbox: string;
  reviewMode: string | null;
  versions: number;
  currentVersion: number | null;
  comments: number;
  replies: number;
  expiry: BundleArtifact["expiry"];
  note: string | null;
  testToken: string;
  viewerUrl: string | null;
}

async function main(): Promise<void> {
  const options = parseOptions();
  const now = Date.now();

  // Preview needs credentials for the write; fetch them before any download or write happens.
  if (options.target === "preview") await requireCloudflareCredentials(import.meta.path);

  const { manifest, archive } = await loadBundle(options);
  const objects = bundleObjects(manifest, archive, now);

  const target =
    options.target === "local" ? await localTarget() : await previewTarget(options.bucket);

  try {
    if (options.reset) {
      const existing = [...(await target.list("artifacts/")), ...(await target.list("_index/"))];

      await mapPool(existing, 8, (key) => target.delete(key));
      console.log(`reset: deleted ${existing.length} object(s) from ${target.name}`);
    }

    await mapPool(objects, 8, (object) => target.put(object));
    await target.delete(DASHBOARD_INDEX_KEY);
    console.log(
      `seeded ${objects.length} object(s) into ${target.name}; removed ${DASHBOARD_INDEX_KEY} so it rebuilds`,
    );
  } finally {
    await target.close();
  }

  const endpoint = options.target === "local" ? (readLocalEnv()?.endpoint ?? null) : null;

  const artifacts: SeededArtifact[] = manifest.artifacts.map((artifact) => ({
    id: artifact.id,
    source: artifact.source,
    kind: artifact.kind,
    title: artifact.title ?? artifact.filename,
    sandbox: artifact.sandbox,
    reviewMode: artifact.reviewMode,
    versions: artifact.versions,
    currentVersion: artifact.currentVersion,
    comments: artifact.comments,
    replies: artifact.replies,
    expiry: artifact.expiry,
    note: artifact.note,
    testToken: artifact.testToken,
    viewerUrl: endpoint ? `${endpoint}/p/${artifact.id}/${artifact.testToken}` : null,
  }));

  // A --bucket override gets its own record so it never clobbers the default preview list.
  const outputPath =
    options.target === "local"
      ? join(ROOT, ".dev", "fixtures.json")
      : fixturesStateFile(
          options.bucket === PREVIEW_BUCKET ? "preview" : `preview-${options.bucket}`,
        );

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(
    outputPath,
    `${JSON.stringify({ target: options.target, bucket: options.bucket, bundle: manifest.bundle, seededAt: new Date(now).toISOString(), endpoint, objects: objects.length, artifacts }, null, 2)}\n`,
    { mode: 0o600 },
  );
  // writeFileSync's mode applies only on create; the file holds test tokens either way.
  chmodSync(outputPath, 0o600);

  for (const artifact of artifacts) {
    console.log(
      [
        artifact.id,
        artifact.testToken,
        `${artifact.source}/${artifact.kind}`,
        artifact.expiry === "past" ? "expired" : "",
        artifact.title,
      ]
        .filter(Boolean)
        .join("  "),
    );

    if (artifact.viewerUrl) console.log(`  ${artifact.viewerUrl}`);
  }

  if (options.target === "local" && !endpoint) {
    console.log("no .dev/local.env yet: start `bun run dev` to get viewer URLs.");
  }

  console.log(`wrote ${outputPath}`);
}

try {
  await main();
} catch (error) {
  console.error(`dev:seed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
