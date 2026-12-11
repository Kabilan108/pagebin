import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getPlatformProxy } from "wrangler";

import { ROOT } from "./lib.ts";

interface LocalObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

interface LocalListResult {
  objects: Array<{ key: string }>;
  truncated: boolean;
  cursor?: string;
}

interface LocalPutOptions {
  httpMetadata?: { contentType: string };
  customMetadata?: Record<string, string>;
}

// The subset of the R2Bucket binding the fixture scripts use.
export interface LocalBucket {
  get(key: string): Promise<LocalObjectBody | null>;
  put(key: string, value: Uint8Array, options: LocalPutOptions): Promise<object | null>;
  list(options: { prefix: string; cursor?: string }): Promise<LocalListResult>;
  delete(keys: string | string[]): Promise<void>;
}

export interface LocalBucketHandle {
  bucket: LocalBucket;
  dispose(): Promise<void>;
}

// Opens the same Miniflare R2 store `bun run dev` uses (wrangler.dev.toml, .wrangler/state/v3).
// A running dev server reads writes made here without a restart.
export async function openLocalBucket(): Promise<LocalBucketHandle> {
  const proxy = await getPlatformProxy<{ ARTIFACTS: LocalBucket }>({
    configPath: join(ROOT, "wrangler.dev.toml"),
    persist: { path: join(ROOT, ".wrangler", "state", "v3") },
  });

  return { bucket: proxy.env.ARTIFACTS, dispose: () => proxy.dispose() };
}

export async function listLocalKeys(bucket: LocalBucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;

  do {
    const page = await bucket.list(cursor ? { prefix, cursor } : { prefix });

    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return keys;
}

// Reads PAGEBIN_ENDPOINT and PAGEBIN_PUBLISH_TOKEN from .dev/local.env, written by `bun run dev`.
export function readLocalEnv(): { endpoint: string; publishToken: string } | null {
  const path = join(ROOT, ".dev", "local.env");

  if (!existsSync(path)) return null;

  const values = new Map<string, string>();

  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());

    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }

  const endpoint = values.get("PAGEBIN_ENDPOINT");
  const publishToken = values.get("PAGEBIN_PUBLISH_TOKEN");

  return endpoint && publishToken ? { endpoint, publishToken } : null;
}
