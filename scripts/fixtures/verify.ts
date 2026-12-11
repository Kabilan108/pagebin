import { join } from "node:path";

import {
  type BundleArtifact,
  type CustomMetadata,
  FixtureError,
  isJsonObject,
  isNumber,
  isString,
  type JsonValue,
  type ObjectRecord,
  parseJsonObject,
  ROOT,
} from "./lib.ts";

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
  uploaded: Date;
  contentType: string | null;
  customMetadata: CustomMetadata;
}

interface MemoryObjectHead {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  version: string;
  checksums: CustomMetadata;
  storageClass: string;
  httpMetadata: { contentType?: string };
  customMetadata: CustomMetadata;
  writeHttpMetadata(headers: Headers): void;
}

interface MemoryObjectBody extends MemoryObjectHead {
  body: ReadableStream<Uint8Array> | null;
  bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<JsonValue>;
}

interface MemoryListResult {
  objects: MemoryObjectHead[];
  truncated: boolean;
  delimitedPrefixes: string[];
  cursor?: string;
}

interface MemoryPutOptions {
  httpMetadata?: { contentType?: string };
  customMetadata?: CustomMetadata;
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
}

// Just enough of the R2Bucket binding for the Worker's read paths (viewer, raw, review) and the
// writes they make (dashboard index, review rev bumps).
export class MemoryBucket {
  readonly objects = new Map<string, StoredObject>();
  private sequence = 0;

  load(records: ObjectRecord[]): void {
    for (const record of records) {
      this.objects.set(record.key, {
        bytes: record.bytes,
        etag: this.nextEtag(),
        uploaded: new Date(),
        contentType: record.contentType,
        customMetadata: record.customMetadata,
      });
    }
  }

  private nextEtag(): string {
    this.sequence += 1;

    return `etag-${this.sequence}`;
  }

  private headView(key: string, stored: StoredObject): MemoryObjectHead {
    return {
      key,
      size: stored.bytes.byteLength,
      etag: stored.etag,
      httpEtag: `"${stored.etag}"`,
      uploaded: stored.uploaded,
      version: stored.etag,
      checksums: {},
      storageClass: "Standard",
      httpMetadata: stored.contentType ? { contentType: stored.contentType } : {},
      customMetadata: stored.customMetadata,
      writeHttpMetadata(headers: Headers): void {
        if (stored.contentType) headers.set("content-type", stored.contentType);
      },
    };
  }

  private bodyView(key: string, stored: StoredObject): MemoryObjectBody {
    const bytes = stored.bytes;

    return {
      ...this.headView(key, stored),
      body: new Response(new Uint8Array(bytes)).body,
      bodyUsed: false,
      arrayBuffer: async (): Promise<ArrayBuffer> => new Uint8Array(bytes).buffer,
      text: async (): Promise<string> => new TextDecoder().decode(bytes),
      json: async (): Promise<JsonValue> => parseJsonObject(bytes, key),
    };
  }

  async get(key: string): Promise<MemoryObjectBody | null> {
    const stored = this.objects.get(key);

    return stored ? this.bodyView(key, stored) : null;
  }

  async head(key: string): Promise<MemoryObjectHead | null> {
    const stored = this.objects.get(key);

    return stored ? this.headView(key, stored) : null;
  }

  async put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    options: MemoryPutOptions = {},
  ): Promise<MemoryObjectHead | null> {
    const current = this.objects.get(key);

    if (options.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;

    if (options.onlyIf?.etagDoesNotMatch === "*" && current) return null;

    const bytes = isString(value) ? new TextEncoder().encode(value) : new Uint8Array(value);

    const stored: StoredObject = {
      bytes,
      etag: this.nextEtag(),
      uploaded: new Date(),
      contentType: options.httpMetadata?.contentType ?? null,
      customMetadata: options.customMetadata ?? {},
    };

    this.objects.set(key, stored);

    return this.headView(key, stored);
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  async list(
    options: { prefix?: string; cursor?: string; limit?: number; delimiter?: string } = {},
  ): Promise<MemoryListResult> {
    const prefix = options.prefix ?? "";
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    const objects = [];

    for (const key of page) {
      const stored = this.objects.get(key);

      if (stored) objects.push(this.headView(key, stored));
    }

    return {
      objects,
      truncated,
      delimitedPrefixes: [],
      ...(truncated ? { cursor: String(start + limit) } : {}),
    };
  }
}

interface WorkerEnv {
  ARTIFACTS: MemoryBucket;
  PAGEBIN_PUBLISH_TOKEN: string;
}

interface WorkerModule {
  default: { fetch(request: Request, env: WorkerEnv): Promise<Response> };
}

function isWorkerModule(value: unknown): value is WorkerModule {
  return (
    isJsonObject(value) &&
    isJsonObject(value.default) &&
    typeof Object.getOwnPropertyDescriptor(value.default, "fetch")?.value === "function"
  );
}

// Loaded at runtime: worker/ is type-checked against workers-types, which the script config lacks.
export async function loadWorker(): Promise<WorkerModule["default"]> {
  const modulePath: string = join(ROOT, "worker", "index.ts");
  const module: unknown = await import(modulePath);

  if (!isWorkerModule(module))
    throw new FixtureError("worker/index.ts has no default fetch handler.");

  return module.default;
}

export interface VerifyResult {
  checked: string[];
  failures: string[];
}

const ORIGIN = "http://localhost";

// Serves one cleaned artifact through the real Worker: the viewer and every retained version
// must answer with the test token, a wrong token must not, and a review record must parse.
export async function verifyArtifact(
  worker: WorkerModule["default"],
  artifact: Pick<
    BundleArtifact,
    "id" | "testToken" | "expiry" | "reviewMode" | "sandbox" | "kind" | "comments"
  >,
  objects: ObjectRecord[],
  missingKeys: string[],
): Promise<VerifyResult> {
  const bucket = new MemoryBucket();

  bucket.load(objects);

  const env: WorkerEnv = { ARTIFACTS: bucket, PAGEBIN_PUBLISH_TOKEN: "fixture-verify-only" };
  const checked: string[] = [];
  const failures: string[] = [];
  const { id, testToken } = artifact;

  const expectStatus = async (path: string, expected: number): Promise<Response> => {
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`), env);

    checked.push(`${path.replace(testToken, "<token>")} ${response.status}`);

    if (response.status !== expected) {
      failures.push(
        `${id}: GET ${path.replace(testToken, "<token>")} returned ${response.status}, expected ${expected}`,
      );
    }

    return response;
  };

  if (artifact.expiry === "past") {
    await expectStatus(`/p/${id}/${testToken}`, 404);

    return { checked, failures };
  }

  await expectStatus(`/p/${id}/${testToken}`, 200);
  await expectStatus(`/p/${id}/not-the-test-token-${"x".repeat(24)}`, 404);

  const metadataObject = objects.find((object) => object.key === `artifacts/${id}/metadata.json`);

  const metadata = metadataObject
    ? parseJsonObject(metadataObject.bytes, `${id} metadata.json`)
    : {};

  const versions = Array.isArray(metadata.versions) ? metadata.versions.filter(isJsonObject) : [];

  for (const version of versions) {
    const number = version.version;
    const contentKey = isString(version.contentKey) ? version.contentKey : "";
    const manifest = isJsonObject(version.manifest) ? version.manifest : null;

    const missing =
      missingKeys.includes(contentKey) ||
      (Array.isArray(manifest?.files) &&
        manifest.files.some(
          (file) =>
            isJsonObject(file) && isString(file.objectKey) && missingKeys.includes(file.objectKey),
        ));

    if (!isNumber(number) || missing) continue;

    const entry =
      manifest && isString(manifest.entrypoint)
        ? `/${manifest.entrypoint.split("/").map(encodeURIComponent).join("/")}`
        : "";

    await expectStatus(`/raw/${id}/${testToken}/v/${number}${entry}`, 200);
  }

  const reviewable =
    artifact.reviewMode !== null &&
    artifact.sandbox === "standard" &&
    ["html", "markdown", "site"].includes(artifact.kind);

  if (reviewable) {
    const response = await expectStatus(`/api/artifacts/${id}/review/${testToken}`, 200);

    if (response.ok) {
      const payload: unknown = await response.json();
      const review = isJsonObject(payload) && isJsonObject(payload.review) ? payload.review : null;
      const comments = review && Array.isArray(review.comments) ? review.comments.length : -1;

      if (comments !== artifact.comments) {
        failures.push(
          `${id}: review API returned ${comments} comments, expected ${artifact.comments}`,
        );
      }
    }
  }

  return { checked, failures };
}
