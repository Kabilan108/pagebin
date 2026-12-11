// Builds a seed-data bundle: copies the approved production artifacts (read-only) and the
// synthetic ones captured from local R2, strips their credentials, checks them through the
// real Worker, and uploads bundles/<name>/{bundle.zip,manifest.json} to the fixtures bucket.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { zipSync, type Zippable } from "fflate";

import { cleanArtifact, type CleanedArtifact, rebaseExpiry, selectArtifactKeys } from "./clean.ts";
import {
  artifactPrefix,
  type ArtifactSourceKind,
  type BundleArtifact,
  type BundleManifest,
  bundlePrefix,
  FIXTURES_BUCKET,
  FixtureError,
  isJsonObject,
  isString,
  mapPool,
  newTestToken,
  type ObjectRecord,
  parseJsonObject,
  PROD_BUCKET,
  R2Rest,
  requireCloudflareCredentials,
  ROOT,
  sha256Hex,
} from "./lib.ts";
import { listLocalKeys, type LocalBucket, openLocalBucket } from "./local.ts";
import { loadWorker, verifyArtifact } from "./verify.ts";

const USAGE = `Usage: bun scripts/fixtures/export.ts [--bundle v1] [--prod-ids FILE] [--synthetic FILE] [--out DIR] [--replace]

Exports a seed-data bundle to the ${FIXTURES_BUCKET} R2 bucket. Reads ${PROD_BUCKET} (get and
list only) and this checkout's local R2 for the synthetic ids.

  --bundle NAME     Bundle version to write (default v1). Bundles are immutable without --replace.
  --prod-ids FILE   Approved production ids, one per line (default scripts/fixtures/prod-ids.txt).
  --synthetic FILE  Synthetic ids from synthetic.ts (default .dev/synthetic.json; skipped if absent).
  --out DIR         Write bundle.zip and manifest.json to DIR instead of uploading.
  --replace         Overwrite an existing bundle of the same name.`;

const STORED_TYPES = /^(?:image|video|audio)\/|^application\/(?:pdf|zip)/;

interface Options {
  bundle: string;
  prodIds: string;
  synthetic: string;
  out: string | null;
  replace: boolean;
}

interface ArtifactSnapshot {
  listed: string[];
  objects: ObjectRecord[];
}

interface BundleArchive {
  archive: Uint8Array;
  manifestObjects: BundleManifest["objects"];
}

interface SyntheticEntry {
  id: string;
  note: string;
}

function parseOptions(): Options {
  const { values } = parseArgs({
    options: {
      bundle: { type: "string", default: "v1" },
      "prod-ids": { type: "string", default: join(ROOT, "scripts", "fixtures", "prod-ids.txt") },
      synthetic: { type: "string", default: join(ROOT, ".dev", "synthetic.json") },
      out: { type: "string" },
      replace: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  bundlePrefix(values.bundle);

  return {
    bundle: values.bundle,
    prodIds: resolve(values["prod-ids"]),
    synthetic: resolve(values.synthetic),
    out: values.out ? resolve(values.out) : null,
    replace: values.replace,
  };
}

function readProdIds(path: string): string[] {
  const ids = readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter((line) => line.length > 0);

  for (const id of ids) artifactPrefix(id);

  return ids;
}

function readSynthetic(path: string): SyntheticEntry[] {
  if (!existsSync(path)) return [];

  const value: unknown = JSON.parse(readFileSync(path, "utf8"));

  if (!Array.isArray(value)) throw new FixtureError(`${path} is not a JSON array.`);

  return value.map((entry) => {
    if (!isJsonObject(entry) || !isString(entry.id) || !isString(entry.note)) {
      throw new FixtureError(`${path} entries need id and note.`);
    }

    artifactPrefix(entry.id);

    return { id: entry.id, note: entry.note };
  });
}

async function readProdArtifact(rest: R2Rest, id: string): Promise<ArtifactSnapshot> {
  const prefix = artifactPrefix(id);
  const listing = await rest.list(PROD_BUCKET, prefix);
  const listed = listing.map((object) => object.key);

  const fetchObject = async (key: string): Promise<ObjectRecord> => {
    const info = listing.find((object) => object.key === key);
    const bytes = await rest.get(PROD_BUCKET, key);

    if (!bytes || !info) throw new FixtureError(`${key} vanished while exporting.`);

    return { key, bytes, contentType: info.contentType, customMetadata: info.customMetadata };
  };

  const metadataObject = await fetchObject(`${prefix}metadata.json`);
  const metadata = parseJsonObject(metadataObject.bytes, `${id} metadata.json`);

  const wanted = selectArtifactKeys(id, metadata, listed).filter(
    (key) => key !== metadataObject.key,
  );

  const objects = [metadataObject, ...(await mapPool(wanted, 6, fetchObject))];

  return { listed, objects };
}

async function readLocalArtifact(bucket: LocalBucket, id: string): Promise<ArtifactSnapshot> {
  const listed = await listLocalKeys(bucket, artifactPrefix(id));

  const fetchObject = async (key: string): Promise<ObjectRecord> => {
    const object = await bucket.get(key);

    if (!object) throw new FixtureError(`${key} vanished while exporting.`);

    return {
      key,
      bytes: new Uint8Array(await object.arrayBuffer()),
      contentType: object.httpMetadata?.contentType ?? null,
      customMetadata: object.customMetadata ?? {},
    };
  };

  const metadataObject = await fetchObject(`${artifactPrefix(id)}metadata.json`);
  const metadata = parseJsonObject(metadataObject.bytes, `${id} metadata.json`);

  const wanted = selectArtifactKeys(id, metadata, listed).filter(
    (key) => key !== metadataObject.key,
  );

  return { listed, objects: [metadataObject, ...(await mapPool(wanted, 6, fetchObject))] };
}

interface ExportedArtifact {
  cleaned: CleanedArtifact;
  source: ArtifactSourceKind;
  note: string | null;
}

function buildArchive(exported: ExportedArtifact[]): BundleArchive {
  const files: Zippable = {};
  const manifestObjects: BundleManifest["objects"] = [];

  for (const { cleaned } of exported) {
    for (const object of cleaned.objects) {
      const stored =
        STORED_TYPES.test(object.contentType ?? "") || object.key.endsWith("/thumbnail");

      files[`objects/${object.key}`] = [object.bytes, { level: stored ? 0 : 6 }];
      manifestObjects.push({
        key: object.key,
        size: object.bytes.byteLength,
        sha256: sha256Hex(object.bytes),
        contentType: object.contentType,
        customMetadata: object.customMetadata,
      });
    }
  }

  return { archive: zipSync(files), manifestObjects };
}

async function main(): Promise<void> {
  const options = parseOptions();
  const credentials = await requireCloudflareCredentials(import.meta.path);
  const rest = new R2Rest(credentials);
  const prefix = bundlePrefix(options.bundle);
  const prodIds = readProdIds(options.prodIds);
  const synthetic = readSynthetic(options.synthetic);
  const now = Date.now();

  if (!options.out) {
    console.log(`fixtures bucket ${FIXTURES_BUCKET}: ${await rest.ensureBucket(FIXTURES_BUCKET)}`);

    const existing = await rest.list(FIXTURES_BUCKET, prefix);

    if (existing.length > 0 && !options.replace) {
      throw new FixtureError(
        `${FIXTURES_BUCKET}/${prefix} already exists; bundles are immutable. Pick a new --bundle or pass --replace.`,
      );
    }
  }

  const exported: ExportedArtifact[] = [];

  for (const id of prodIds) {
    const { listed, objects } = await readProdArtifact(rest, id);

    exported.push({
      cleaned: cleanArtifact(id, listed, objects, newTestToken(), now),
      source: "prod",
      note: null,
    });
    console.log(`read prod ${id}`);
  }

  if (synthetic.length > 0) {
    const local = await openLocalBucket();

    try {
      for (const entry of synthetic) {
        const { listed, objects } = await readLocalArtifact(local.bucket, entry.id);

        exported.push({
          cleaned: cleanArtifact(entry.id, listed, objects, newTestToken(), now),
          source: "synthetic",
          note: entry.note,
        });
        console.log(`read synthetic ${entry.id}`);
      }
    } finally {
      await local.dispose();
    }
  }

  const worker = await loadWorker();
  const failures: string[] = [];

  for (const { cleaned } of exported) {
    const { artifact } = cleaned;

    const objects = cleaned.objects.map((object) =>
      artifact.expiresInDays !== null && object.key.endsWith("/metadata.json")
        ? { ...object, bytes: rebaseExpiry(object.bytes, artifact.expiresInDays, now) }
        : object,
    );

    const result = await verifyArtifact(worker, artifact, objects, cleaned.missing);

    failures.push(...result.failures);

    if (cleaned.capabilityLinks > 0) {
      failures.push(
        `${artifact.id}: ${cleaned.capabilityLinks} embedded capability link(s) in kept objects`,
      );
    }

    console.log(
      `checked ${artifact.id}: ${result.checked.length} requests; dropped ${cleaned.dropped.length} object(s), redacted ${cleaned.redactedLinks} link(s), ${cleaned.missing.length} missing historical key(s)`,
    );
  }

  if (failures.length > 0) {
    throw new FixtureError(`verification failed:\n  ${failures.join("\n  ")}`);
  }

  const { archive, manifestObjects } = buildArchive(exported);

  const artifacts: BundleArtifact[] = exported.map(({ cleaned, source, note }) => ({
    ...cleaned.artifact,
    source,
    note,
  }));

  const manifest: BundleManifest = {
    format: 1,
    bundle: options.bundle,
    createdAt: new Date(now).toISOString(),
    archive: { path: `${prefix}bundle.zip`, size: archive.byteLength, sha256: sha256Hex(archive) },
    artifacts,
    objects: manifestObjects,
  };

  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);

  if (options.out) {
    mkdirSync(options.out, { recursive: true });
    writeFileSync(join(options.out, "bundle.zip"), archive);
    writeFileSync(join(options.out, "manifest.json"), manifestBytes);
    console.log(`wrote ${options.out}/{bundle.zip,manifest.json}`);
  } else {
    // The manifest goes last: a bundle without manifest.json is incomplete and never loaded.
    await rest.put(FIXTURES_BUCKET, `${prefix}bundle.zip`, archive, "application/zip");
    await rest.put(FIXTURES_BUCKET, `${prefix}manifest.json`, manifestBytes, "application/json");
    console.log(`uploaded ${FIXTURES_BUCKET}/${prefix}{bundle.zip,manifest.json}`);
  }

  console.log(
    `bundle ${options.bundle}: ${artifacts.length} artifacts, ${manifestObjects.length} objects, ${(archive.byteLength / 1e6).toFixed(1)} MB`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`export: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
