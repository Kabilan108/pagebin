import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// import.meta.url rather than Bun's import.meta.dir: scripts/migrate-tags.ts imports this under Node.
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const PROD_BUCKET = "pagebin-artifacts";

export const FIXTURES_BUCKET = "pagebin-fixtures";

export const PREVIEW_BUCKET = "pagebin-preview";

export const LOCAL_BUCKET = "pagebin-artifacts-local";

export { DASHBOARD_INDEX_KEY } from "../../shared/dashboard-index.ts";

export const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const BUNDLE_NAME_PATTERN = /^v[1-9]\d*$/;

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

// R2 custom metadata: string keys to string values.
export interface CustomMetadata {
  [key: string]: string;
}

export interface ObjectRecord {
  key: string;
  bytes: Uint8Array;
  contentType: string | null;
  customMetadata: CustomMetadata;
}

export type ArtifactSourceKind = "prod" | "synthetic";

export type ExpiryClass = "never" | "past" | "future";

export interface BundleArtifact {
  id: string;
  source: ArtifactSourceKind;
  kind: string;
  filename: string;
  title: string | null;
  sandbox: string;
  reviewMode: string | null;
  versions: number;
  currentVersion: number | null;
  comments: number;
  replies: number;
  expiry: ExpiryClass;
  // Seeding rewrites expiresAt to load time plus this many days so "future" stays future.
  expiresInDays: number | null;
  testToken: string;
  note: string | null;
}

export interface BundleObject {
  key: string;
  size: number;
  sha256: string;
  contentType: string | null;
  customMetadata: CustomMetadata;
}

export interface BundleManifest {
  format: 1;
  bundle: string;
  createdAt: string;
  archive: { path: string; size: number; sha256: string };
  artifacts: BundleArtifact[];
  objects: BundleObject[];
}

export class FixtureError extends Error {}

// Every write path calls this first: the production bucket is read-only for fixture tooling.
export function assertWritableBucket(bucket: string): void {
  if (bucket.trim().toLowerCase() === PROD_BUCKET) {
    throw new FixtureError(
      `refusing to write to ${PROD_BUCKET}: the production bucket is read-only for fixture tooling.`,
    );
  }
}

export function artifactPrefix(id: string): string {
  if (!ARTIFACT_ID_PATTERN.test(id)) throw new FixtureError(`invalid artifact id: ${id}`);

  return `artifacts/${id}/`;
}

export function bundlePrefix(bundle: string): string {
  if (!BUNDLE_NAME_PATTERN.test(bundle)) {
    throw new FixtureError(`invalid bundle name "${bundle}"; expected v1, v2, ...`);
  }

  return `bundles/${bundle}/`;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function newTestToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export function fixturesCacheDir(bundle: string): string {
  const cacheHome = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");

  return join(cacheHome, "pagebin", "fixtures", bundle);
}

export function fixturesStateFile(target: string): string {
  const stateHome = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");

  return join(stateHome, "pagebin", "fixtures", `${target}.json`);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonObject(bytes: Uint8Array, label: string): JsonObject {
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));

  if (!isJsonObject(value)) throw new FixtureError(`${label} is not a JSON object.`);

  // SAFETY: JSON.parse only produces JSON values, so a plain object here holds JsonValue members.
  return value as JsonObject;
}

export function encodeJson(value: JsonValue): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

interface CloudflareCredentials {
  accountId: string;
  apiToken: string;
}

const REST_ATTEMPTS = 4;

const REEXEC_MARKER = "PAGEBIN_FIXTURES_UNDER_AGENT_OP";

// Returns credentials from the environment, or re-runs this script under agent-op with
// .env.cloudflare (the same path `bun run cf` uses) and exits with its status.
export async function requireCloudflareCredentials(script: string): Promise<CloudflareCredentials> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();

  if (accountId && apiToken) return { accountId, apiToken };

  if (process.env[REEXEC_MARKER]) {
    throw new FixtureError(
      "agent-op did not provide CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.",
    );
  }

  const agentOp = Bun.which("agent-op");
  const envFile = join(ROOT, ".env.cloudflare");

  if (!agentOp || !existsSync(envFile)) {
    throw new FixtureError(
      "Cloudflare credentials are missing. Export CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, or run where agent-op and .env.cloudflare are available.",
    );
  }

  const child = Bun.spawn(
    [
      agentOp,
      "run",
      `--env-file=${envFile}`,
      "--",
      process.execPath,
      script,
      ...process.argv.slice(2),
    ],
    {
      cwd: ROOT,
      env: { ...process.env, [REEXEC_MARKER]: "1" },
      stdio: ["inherit", "inherit", "inherit"],
    },
  );

  process.exit(await child.exited);
}

interface RestListPage {
  objects: Array<{
    key: string;
    size: number;
    contentType: string | null;
    customMetadata: CustomMetadata;
  }>;
  cursor: string | null;
}

export interface RemoteObjectInfo {
  key: string;
  size: number;
  contentType: string | null;
  customMetadata: CustomMetadata;
}

function customMetadataOf(value: JsonObject): CustomMetadata {
  const metadata: CustomMetadata = {};

  for (const [key, entry] of Object.entries(value)) {
    if (isString(entry)) metadata[key] = entry;
  }

  return metadata;
}

function parseListPage(payload: JsonObject): RestListPage {
  if (payload.success !== true || !Array.isArray(payload.result)) {
    throw new FixtureError("unexpected R2 list response.");
  }

  const objects = payload.result.map((entry) => {
    if (!isJsonObject(entry) || !isString(entry.key) || !isNumber(entry.size)) {
      throw new FixtureError("unexpected R2 list entry.");
    }

    const httpMetadata = isJsonObject(entry.http_metadata) ? entry.http_metadata : {};

    return {
      key: entry.key,
      size: entry.size,
      contentType: isString(httpMetadata.contentType) ? httpMetadata.contentType : null,
      customMetadata: customMetadataOf(
        isJsonObject(entry.custom_metadata) ? entry.custom_metadata : {},
      ),
    };
  });

  const info = isJsonObject(payload.result_info) ? payload.result_info : {};
  const truncated = info.is_truncated === true || info.is_truncated === "true";

  return {
    objects,
    cursor: truncated && isString(info.cursor) ? info.cursor : null,
  };
}

function objectPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

// Thin client for the account-level R2 REST API that wrangler itself uses. It cannot set
// custom metadata on writes, so thumbnails written through it carry none.
export class R2Rest {
  // A plain field, not a parameter property: Node's type stripping rejects those.
  private readonly credentials: CloudflareCredentials;

  constructor(credentials: CloudflareCredentials) {
    this.credentials = credentials;
  }

  private url(path: string): string {
    return `https://api.cloudflare.com/client/v4/accounts/${this.credentials.accountId}/r2/buckets${path}`;
  }

  private headers(contentType: string | null = null): Headers {
    const headers = new Headers({ Authorization: `Bearer ${this.credentials.apiToken}` });

    if (contentType) headers.set("content-type", contentType);

    return headers;
  }

  // The R2 REST API returns sporadic 5xx and 429s under bursts of writes; retry those.
  private async send(url: string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(url, init);

      if (attempt >= REST_ATTEMPTS || (response.status < 500 && response.status !== 429)) {
        return response;
      }

      await response.arrayBuffer();
      await Bun.sleep(500 * 2 ** attempt);
    }
  }

  async ensureBucket(bucket: string): Promise<"created" | "exists"> {
    assertWritableBucket(bucket);

    const response = await this.send(this.url(""), {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ name: bucket }),
    });

    if (response.ok) return "created";

    const text = await response.text();

    // 10004: "The bucket you tried to create already exists, and you own it."
    if (response.status === 409 || text.includes("10004")) return "exists";

    throw new FixtureError(
      `creating bucket ${bucket} failed: HTTP ${response.status} ${text.slice(0, 200)}`,
    );
  }

  async list(bucket: string, prefix: string): Promise<RemoteObjectInfo[]> {
    const objects: RemoteObjectInfo[] = [];
    let cursor: string | null = null;

    do {
      const query = new URLSearchParams({ prefix, per_page: "1000" });

      if (cursor) query.set("cursor", cursor);

      const response = await this.send(`${this.url(`/${bucket}/objects`)}?${query}`, {
        headers: this.headers(),
      });

      if (!response.ok) {
        throw new FixtureError(`listing ${bucket}/${prefix} failed: HTTP ${response.status}`);
      }

      const payload: unknown = await response.json();

      if (!isJsonObject(payload)) throw new FixtureError("unexpected R2 list response.");

      const page = parseListPage(payload);

      objects.push(...page.objects);
      cursor = page.cursor;
    } while (cursor);

    return objects;
  }

  async get(bucket: string, key: string): Promise<Uint8Array | null> {
    const response = await this.send(this.url(`/${bucket}/objects/${objectPath(key)}`), {
      headers: this.headers(),
    });

    if (response.status === 404) return null;

    if (!response.ok)
      throw new FixtureError(`reading ${bucket}/${key} failed: HTTP ${response.status}`);

    return new Uint8Array(await response.arrayBuffer());
  }

  async put(
    bucket: string,
    key: string,
    bytes: Uint8Array,
    contentType: string | null,
  ): Promise<void> {
    assertWritableBucket(bucket);

    const response = await this.send(this.url(`/${bucket}/objects/${objectPath(key)}`), {
      method: "PUT",
      headers: this.headers(contentType),
      body: new Uint8Array(bytes),
    });

    if (!response.ok) {
      throw new FixtureError(`writing ${bucket}/${key} failed: HTTP ${response.status}`);
    }
  }

  async delete(bucket: string, key: string): Promise<void> {
    assertWritableBucket(bucket);

    const response = await this.send(this.url(`/${bucket}/objects/${objectPath(key)}`), {
      method: "DELETE",
      headers: this.headers(),
    });

    if (!response.ok && response.status !== 404) {
      throw new FixtureError(`deleting ${bucket}/${key} failed: HTTP ${response.status}`);
    }
  }
}

export async function mapPool<T, R>(
  items: T[],
  size: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  // Workers share one iterator, so each item is taken exactly once.
  const queue = items.entries();

  const run = async (): Promise<void> => {
    for (const [index, item] of queue) results[index] = await task(item);
  };

  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));

  return results;
}
