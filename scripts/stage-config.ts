import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PREVIEW_BUCKET } from "./fixtures/lib.ts";

export const STAGE_WORKER = "pagebin-stage";

export const STAGE_CONFIG = "wrangler.stage.toml";

export const PROD_CONFIG = "wrangler.toml";

// Production-only settings: they would point a Preview at prod hosts, cookies or Google sign-in.
const FORBIDDEN_VARS = [
  "PAGEBIN_PUBLIC_ORIGIN",
  "PAGEBIN_USERCONTENT_ORIGIN",
  "PAGEBIN_SESSION_COOKIE_DOMAIN",
  "PAGEBIN_DEV_ADMIN_HOSTNAMES",
];

const FORBIDDEN_VAR_PREFIXES = ["PAGEBIN_GOOGLE_", "PAGEBIN_ADMIN_GOOGLE_"];

// Allow-lists, so a new binding type, route, cron or named environment is refused until reviewed.
const ALLOWED_KEYS = new Set([
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "workers_dev",
  "preview_urls",
  "r2_buckets",
  "vars",
  "previews",
  "observability",
  "build",
  "assets",
]);

const ALLOWED_PREVIEW_KEYS = new Set(["r2_buckets", "vars", "observability"]);

interface R2Binding {
  binding?: unknown;
  bucket_name?: unknown;
}

interface WorkerSettings {
  vars?: Record<string, string>;
  r2_buckets?: R2Binding[];
}

interface WranglerConfig extends WorkerSettings {
  name?: unknown;
  main?: unknown;
  compatibility_date?: unknown;
  previews?: WorkerSettings;
}

function settingsProblems(
  scope: string,
  settings: WorkerSettings | undefined,
  allowedKeys: Set<string>,
): string[] {
  const problems = Object.keys(settings ?? {})
    .filter((key) => !allowedKeys.has(key))
    .map((key) => `${scope} sets ${key}, which Previews do not allow`);

  const buckets = settings?.r2_buckets ?? [];

  if (buckets.length === 0) problems.push(`${scope} binds no R2 bucket`);

  for (const bucket of buckets) {
    if (bucket.bucket_name !== PREVIEW_BUCKET) {
      problems.push(
        `${scope} binds R2 bucket ${String(bucket.bucket_name)}, not ${PREVIEW_BUCKET}`,
      );
    }
  }

  for (const key of Object.keys(settings?.vars ?? {})) {
    if (FORBIDDEN_VARS.includes(key) || FORBIDDEN_VAR_PREFIXES.some((p) => key.startsWith(p))) {
      problems.push(`${scope} sets production-only var ${key}`);
    }
  }

  return problems;
}

/**
 * Lists why a stage config is unsafe for Previews: a production Worker name, a bucket other than
 * pagebin-preview, a production-only var, or any setting outside the allow-lists. Empty when safe.
 */
export function stageConfigProblems(stage: WranglerConfig, prod: WranglerConfig): string[] {
  const problems: string[] = [];

  if (stage.name !== STAGE_WORKER) {
    problems.push(`name is ${String(stage.name)}, not ${STAGE_WORKER}`);
  }

  if (stage.name === prod.name) problems.push(`name matches the production Worker ${prod.name}`);

  if (stage.main !== prod.main || stage.compatibility_date !== prod.compatibility_date) {
    problems.push(`main or compatibility_date differs from ${PROD_CONFIG}`);
  }

  return [
    ...problems,
    ...settingsProblems("the base config", stage, ALLOWED_KEYS),
    ...settingsProblems("[previews]", stage.previews, ALLOWED_PREVIEW_KEYS),
  ];
}

function readConfig(root: string, file: string): WranglerConfig {
  // SAFETY: wrangler configs are TOML tables; every field read is optional and checked by value.
  return Bun.TOML.parse(readFileSync(join(root, file), "utf8")) as WranglerConfig;
}

/** Reads both configs and returns the stage config's problems. */
export function checkStageConfig(root: string): string[] {
  return stageConfigProblems(readConfig(root, STAGE_CONFIG), readConfig(root, PROD_CONFIG));
}
