import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { ROOT, WRANGLER_BIN, agentOpPrefix } from "./cloudflare";
import { PREVIEW_BUCKET, fixturesStateFile, isJsonObject } from "./fixtures/lib.ts";
import { STAGE_CONFIG, STAGE_WORKER, checkStageConfig } from "./stage-config";
import { stageName, stageNameRefusal } from "./stage-name";

const SEED_COMMAND = "bun run dev:seed --target preview";

const FIXTURE_SAMPLE_SIZE = 2;

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

const CREDENTIALS_MARKER = "PAGEBIN_STAGE_CLOUDFLARE_LOADED";

const READY_TIMEOUT_MS = 90_000;

const REDEPLOY_SETTLE_MS = 20_000;

const WORKER_ROBOTS_TXT = "User-agent: *\nDisallow: /\n";

const MIN_SESSION_SECRET_BYTES = 32;

const PREVIEW_NOT_FOUND = 10025;

const WORKER_NOT_FOUND = 10007;

const BUCKET_NOT_FOUND = 10006;

const BUCKET_ALREADY_EXISTS = 10004;

const USAGE = `Usage: bun run stage:<up|login|down> [name]
       bun run stage:list

Temporary Cloudflare Worker Previews of this checkout, under the ${STAGE_WORKER} Worker
(${STAGE_CONFIG}), for changes that need real Cloudflare. \`bun run dev\` stays the default
for everything else.

  stage:up [name]     Create or update the Preview, write its CLI env file, print a login link.
  stage:login [name]  Mint a fresh one-time login link for the Preview.
  stage:down [name]   Delete the Preview and its env file. The shared ${PREVIEW_BUCKET} bucket keeps its data.
  stage:list          List Previews with their age and whether this machine has their env file.

The name defaults to the current branch, made DNS-safe; prod, production and main are refused.
Env files live in \${XDG_STATE_HOME:-~/.local/state}/pagebin/stages/<name>.env.`;

interface StageSecrets {
  publishToken: string;
  sessionSecret: string;
}

interface StageEnv extends StageSecrets {
  endpoint: string;
}

interface CloudflareError {
  code: number;
  message: string;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  errors?: CloudflareError[];
  result: T | null;
  result_info?: { page: number; per_page: number; count: number; total_count?: number };
}

interface PreviewResource {
  name: string;
  urls?: string[];
  created_on?: string;
}

interface WranglerPreviewOutput {
  type?: string;
  preview_urls?: string[];
}

function fail(message: string): never {
  console.error(`stage: ${message}`);
  process.exit(1);
}

function note(message: string): void {
  console.error(`stage: ${message}`);
}

function stagesDir(): string {
  const stateHome = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");

  return join(stateHome, "pagebin", "stages");
}

function stageEnvPath(name: string): string {
  return join(stagesDir(), `${name}.env`);
}

function readStageEnv(name: string): StageEnv | null {
  let contents: string;

  try {
    contents = readFileSync(stageEnvPath(name), "utf8");
  } catch {
    return null;
  }

  const values = new Map<string, string>();

  for (const line of contents.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());

    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }

  const endpoint = values.get("PAGEBIN_ENDPOINT") ?? "";
  const publishToken = values.get("PAGEBIN_PUBLISH_TOKEN") ?? "";
  const sessionSecret = values.get("PAGEBIN_SESSION_SECRET") ?? "";

  if (!endpoint || !publishToken || Buffer.byteLength(sessionSecret) < MIN_SESSION_SECRET_BYTES) {
    return null;
  }

  return { endpoint, publishToken, sessionSecret };
}

function writeStageEnv(name: string, env: StageEnv): void {
  const path = stageEnvPath(name);
  const temporary = `${path}.${process.pid}.tmp`;

  const lines = [
    `# Written by \`bun run stage:up\`; points the checkout CLI at the "${name}" Worker Preview.`,
    "# PAGEBIN_SESSION_SECRET is kept so re-running stage:up does not sign anyone out.",
    `PAGEBIN_ENDPOINT=${env.endpoint}`,
    `PAGEBIN_PUBLISH_TOKEN=${env.publishToken}`,
    `PAGEBIN_SESSION_SECRET=${env.sessionSecret}`,
  ];

  mkdirSync(stagesDir(), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function generateSecrets(): StageSecrets {
  return {
    publishToken: `stage-${randomBytes(24).toString("base64url")}`,
    sessionSecret: randomBytes(32).toString("base64url"),
  };
}

function git(...args: string[]): string | null {
  const result = Bun.spawnSync(["git", ...args], { cwd: ROOT, stderr: "pipe" });

  return result.success ? result.stdout.toString().trim() : null;
}

function resolveName(requested: string | undefined): string {
  let source = requested;

  if (source === undefined) {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");

    if (!branch || branch === "HEAD") {
      fail(
        "cannot take a name from a detached HEAD; pass one, for example `bun run stage:up my-test`.",
      );
    }

    source = branch;
  }

  const name = stageName(source);
  const refusal = stageNameRefusal(name);

  if (refusal) fail(`refusing Preview name "${name}" (from "${source}"): ${refusal}.`);

  if (name !== source) note(`using Preview name "${name}" for "${source}".`);

  return name;
}

// direnv can export production PageBin credentials; children see only the stage's own.
const PAGEBIN_SHELL_KEYS = ["PAGEBIN_ENDPOINT", "PAGEBIN_PUBLISH_TOKEN", "PAGEBIN_SESSION_SECRET"];

function childEnv(dropped: string[], added: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...added };

  for (const key of dropped) delete env[key];

  return env;
}

function cliEnv(name: string): NodeJS.ProcessEnv {
  return childEnv(
    [...PAGEBIN_SHELL_KEYS, "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", CREDENTIALS_MARKER],
    { PAGEBIN_CONFIG: stageEnvPath(name) },
  );
}

async function runInherited(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const child = Bun.spawn(argv, { cwd: ROOT, env, stdio: ["inherit", "inherit", "inherit"] });

  const forward = (signal: NodeJS.Signals): void => {
    // A terminal Ctrl-C already reaches the child through the foreground process group.
    if (signal === "SIGINT" && process.stdin.isTTY) return;

    child.kill(signal);
  };

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

  for (const signal of signals) process.on(signal, forward);

  try {
    return await child.exited;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

// Re-runs this script under agent-op so every Cloudflare call uses the .env.cloudflare token,
// the same mechanism as `bun run cf`.
async function ensureCloudflareCredentials(argv: string[]): Promise<void> {
  if (process.env[CREDENTIALS_MARKER] === "1") return;

  const prefix = agentOpPrefix();

  if ("error" in prefix) fail(prefix.error);

  const code = await runInherited([...prefix.argv, process.execPath, import.meta.path, ...argv], {
    ...process.env,
    [CREDENTIALS_MARKER]: "1",
  });

  process.exit(code);
}

async function cloudflareApi<T>(
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<{ status: number; body: CloudflareEnvelope<T> }> {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  if (!token || !accountId) {
    fail(
      "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is missing; .env.cloudflare did not resolve.",
    );
  }

  const response = await fetch(`${CLOUDFLARE_API}/accounts/${accountId}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
  });

  // SAFETY: Cloudflare API v4 answers with this envelope; callers check `success` before
  // reading `result`, and a non-JSON body becomes a failed envelope here.
  const body = (await response.json().catch(() => ({
    success: false,
    errors: [{ code: 0, message: `HTTP ${response.status} with a non-JSON body` }],
    result: null,
  }))) as CloudflareEnvelope<T>;

  return { status: response.status, body };
}

function hasError(body: CloudflareEnvelope<unknown>, code: number): boolean {
  return body.errors?.some((error) => error.code === code) ?? false;
}

function apiFailure(action: string, status: number, body: CloudflareEnvelope<unknown>): never {
  const detail = body.errors?.map((error) => `${error.code} ${error.message}`).join("; ");

  fail(`${action} failed (HTTP ${status}${detail ? `: ${detail}` : ""}).`);
}

async function ensurePreviewBucket(): Promise<void> {
  const bucketPath = `/r2/buckets/${PREVIEW_BUCKET}`;
  const existing = await cloudflareApi(bucketPath);

  if (existing.body.success) return;

  if (!hasError(existing.body, BUCKET_NOT_FOUND)) {
    apiFailure(`reading R2 bucket ${PREVIEW_BUCKET}`, existing.status, existing.body);
  }

  const created = await cloudflareApi("/r2/buckets", {
    method: "POST",
    body: JSON.stringify({ name: PREVIEW_BUCKET }),
  });

  if (created.body.success) {
    note(`created R2 bucket ${PREVIEW_BUCKET}.`);
  } else if (!hasError(created.body, BUCKET_ALREADY_EXISTS)) {
    apiFailure(`creating R2 bucket ${PREVIEW_BUCKET}`, created.status, created.body);
  }
}

async function previewBucketHasArtifacts(): Promise<boolean> {
  const { status, body } = await cloudflareApi<unknown[]>(
    `/r2/buckets/${PREVIEW_BUCKET}/objects?prefix=artifacts/&per_page=1`,
  );

  if (!body.success) apiFailure(`listing R2 bucket ${PREVIEW_BUCKET}`, status, body);

  return (body.result?.length ?? 0) > 0;
}

interface SeedResult {
  ok: boolean;
  summary: string;
}

async function seedIfEmpty(): Promise<SeedResult> {
  if (await previewBucketHasArtifacts()) {
    return {
      ok: true,
      summary: `${PREVIEW_BUCKET} already holds artifacts, shared by every Preview`,
    };
  }

  note(`${PREVIEW_BUCKET} is empty; running ${SEED_COMMAND}.`);

  const code = await runInherited(
    [process.execPath, "run", "dev:seed", "--target", "preview"],
    childEnv(PAGEBIN_SHELL_KEYS),
  );

  return code === 0
    ? { ok: true, summary: `seeded ${PREVIEW_BUCKET} with \`${SEED_COMMAND}\`` }
    : {
        ok: false,
        summary: `\`${SEED_COMMAND}\` exited with ${code}; rerun it to seed ${PREVIEW_BUCKET}`,
      };
}

interface SeededFixture {
  id: string;
  title: string;
  testToken: string;
}

function isLiveFixture(value: unknown): value is SeededFixture {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.testToken === "string" &&
    value.expiry !== "past"
  );
}

// dev:seed records each fixture's test token; a couple of them become viewer URLs on this Preview.
function fixtureLines(endpoint: string): string[] {
  const path = fixturesStateFile("preview");

  let artifacts: unknown[] = [];

  try {
    const state: unknown = JSON.parse(readFileSync(path, "utf8"));

    if (isJsonObject(state) && Array.isArray(state.artifacts)) artifacts = state.artifacts;
  } catch {
    // No fixture record on this machine yet.
  }

  const fixtures = artifacts.filter(isLiveFixture);

  if (fixtures.length === 0) {
    return [`  fixtures    no fixture tokens on this machine; \`${SEED_COMMAND}\` writes ${path}`];
  }

  return [
    `  fixtures    test tokens for every seeded artifact are in ${path}`,
    ...fixtures
      .slice(0, FIXTURE_SAMPLE_SIZE)
      .map(
        (fixture) =>
          `              ${endpoint}/p/${fixture.id}/${fixture.testToken}  ${fixture.title}`,
      ),
  ];
}

function previewUrlsFromOutput(outputFile: string): string[] {
  let contents: string;

  try {
    contents = readFileSync(outputFile, "utf8");
  } catch {
    return [];
  }

  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;

    let entry: WranglerPreviewOutput;

    try {
      // SAFETY: wrangler writes one JSON object per line to WRANGLER_OUTPUT_FILE_PATH; both fields
      // read here are optional and checked before use.
      entry = JSON.parse(line) as WranglerPreviewOutput;
    } catch {
      continue;
    }

    if (entry.type === "preview") return entry.preview_urls ?? [];
  }

  return [];
}

async function deployPreview(name: string, secrets: StageSecrets): Promise<string[]> {
  const commit = git("rev-parse", "--short", "HEAD") ?? "unknown";
  const dirty = git("status", "--porcelain") ? " with uncommitted changes" : "";
  const workDir = mkdtempSync(join(tmpdir(), "pagebin-stage-"));
  const secretsFile = join(workDir, "secrets.json");
  const outputFile = join(workDir, "wrangler-output.ndjson");

  let code: number;
  let urls: string[] = [];

  try {
    writeFileSync(
      secretsFile,
      JSON.stringify({
        PAGEBIN_PUBLISH_TOKEN: secrets.publishToken,
        PAGEBIN_SESSION_SECRET: secrets.sessionSecret,
      }),
      { mode: 0o600 },
    );

    code = await runInherited(
      [
        WRANGLER_BIN,
        "preview",
        "--config",
        STAGE_CONFIG,
        "--worker-name",
        STAGE_WORKER,
        "--name",
        name,
        "--secrets-file",
        secretsFile,
        "--ignore-base-config",
        "--message",
        `stage:up at ${commit}${dirty}`,
      ],
      childEnv(PAGEBIN_SHELL_KEYS, { WRANGLER_OUTPUT_FILE_PATH: outputFile }),
    );

    if (code === 0) urls = previewUrlsFromOutput(outputFile);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  if (code !== 0) fail(`wrangler preview exited with ${code}.`);

  return urls;
}

async function servesPageBin(endpoint: string, publishToken: string): Promise<boolean> {
  const robots = await fetch(`${endpoint}/robots.txt`, { signal: AbortSignal.timeout(5_000) });

  if (!robots.ok || (await robots.text()) !== WORKER_ROBOTS_TXT) return false;

  const artifacts = await fetch(`${endpoint}/api/artifacts`, {
    headers: { Authorization: `Bearer ${publishToken}` },
    signal: AbortSignal.timeout(10_000),
  });

  await artifacts.body?.cancel();

  return artifacts.ok;
}

// Cloudflare answers /robots.txt with its own 200 on workers.dev hosts that no Worker serves yet,
// so readiness waits for the Worker's exact body and this run's publish token. After a redeploy,
// Cloudflare keeps routing some requests to the previous deployment for a while (18s observed), so
// an updated Preview must answer correctly for an unbroken settle window.
async function waitUntilReady(
  endpoint: string,
  publishToken: string,
  settleMs: number,
): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS + settleMs;
  let healthySince: number | null = null;

  while (Date.now() < deadline) {
    let healthy = false;

    try {
      healthy = await servesPageBin(endpoint, publishToken);
    } catch {
      // The Preview hostname is still propagating.
    }

    if (!healthy) {
      healthySince = null;
    } else {
      healthySince ??= Date.now();

      if (Date.now() - healthySince >= settleMs) return true;
    }

    await Bun.sleep(1_000);
  }

  return false;
}

async function previewExists(name: string): Promise<boolean> {
  const { status, body } = await cloudflareApi(
    `/workers/workers/${STAGE_WORKER}/previews/${encodeURIComponent(name)}`,
  );

  if (body.success) return true;

  if (status === 404 && (hasError(body, PREVIEW_NOT_FOUND) || hasError(body, WORKER_NOT_FOUND))) {
    return false;
  }

  apiFailure(`reading Preview "${name}"`, status, body);
}

async function mintLoginLink(name: string): Promise<string | null> {
  const child = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), "auth", "login-link"], {
    cwd: ROOT,
    env: cliEnv(name),
    stdout: "pipe",
    stderr: "inherit",
  });

  const output = await new Response(child.stdout).text();

  return (await child.exited) === 0 ? output.trim() : null;
}

function shellOverrideWarning(): string[] {
  const overrides = ["PAGEBIN_ENDPOINT", "PAGEBIN_PUBLISH_TOKEN"].filter(
    (key) => process.env[key] !== undefined,
  );

  return overrides.length > 0
    ? [
        `  WARNING     ${overrides.join(", ")} set in this shell override PAGEBIN_CONFIG; unset them before using the env file.`,
      ]
    : [];
}

async function up(requested: string | undefined): Promise<void> {
  const name = resolveName(requested);

  await ensurePreviewBucket();

  const existing = readStageEnv(name);
  const secrets = existing ?? generateSecrets();

  note(
    existing
      ? `reusing the publish token and session secret from ${stageEnvPath(name)}.`
      : "generated a new publish token and session secret.",
  );

  const settleMs = (await previewExists(name)) ? REDEPLOY_SETTLE_MS : 0;
  const endpoint = (await deployPreview(name, secrets))[0];

  if (!endpoint) fail(`wrangler preview reported no URL for Preview "${name}".`);

  writeStageEnv(name, { ...secrets, endpoint });

  if (settleMs > 0) {
    note(`waiting until only the new deployment answers (${settleMs / 1000}s settle window).`);
  }

  if (!(await waitUntilReady(endpoint, secrets.publishToken, settleMs))) {
    fail(
      `${endpoint} did not serve PageBin with this run's publish token within ${READY_TIMEOUT_MS / 1000}s.`,
    );
  }

  const seed = await seedIfEmpty();
  const loginLink = await mintLoginLink(name);
  const envPath = stageEnvPath(name);

  const lines = [
    "",
    `PageBin Preview "${name}" ready at ${endpoint}`,
    `  dashboard   ${endpoint}/  (open the login link first)`,
    `  login link  ${loginLink ?? "minting failed; run bun run stage:login"}  (single use, two minutes)`,
    `  CLI config  ${envPath}`,
    `  publish     PAGEBIN_CONFIG=${envPath} bun src/cli.ts publish page.html`,
    `  new link    bun run stage:login ${name}`,
    `  data        ${seed.summary}`,
    ...fixtureLines(endpoint),
    `  tear down   bun run stage:down ${name}`,
    ...shellOverrideWarning(),
  ];

  console.log(`${lines.join("\n")}\n`);

  if (!loginLink || !seed.ok) process.exit(1);
}

async function login(requested: string | undefined): Promise<void> {
  const name = resolveName(requested);

  if (!readStageEnv(name)) {
    fail(`no usable env file at ${stageEnvPath(name)}; run \`bun run stage:up ${name}\` first.`);
  }

  const loginLink = await mintLoginLink(name);

  if (!loginLink) fail("the checkout CLI could not mint a login link.");

  console.log(loginLink);
}

async function down(requested: string | undefined): Promise<void> {
  const name = resolveName(requested);

  const { status, body } = await cloudflareApi(
    `/workers/workers/${STAGE_WORKER}/previews/${encodeURIComponent(name)}`,
    { method: "DELETE" },
  );

  if (body.success) {
    note(`deleted Preview "${name}".`);
  } else if (
    status === 404 &&
    (hasError(body, PREVIEW_NOT_FOUND) || hasError(body, WORKER_NOT_FOUND))
  ) {
    note(`no Preview named "${name}" on ${STAGE_WORKER}.`);
  } else {
    apiFailure(`deleting Preview "${name}"`, status, body);
  }

  const envPath = stageEnvPath(name);

  if (existsSync(envPath)) {
    rmSync(envPath);
    note(`removed ${envPath}.`);
  }

  note(`the shared ${PREVIEW_BUCKET} bucket keeps its data.`);
}

async function listPreviews(): Promise<PreviewResource[]> {
  const previews: PreviewResource[] = [];
  const perPage = 50;

  for (let page = 1; ; page += 1) {
    const { status, body } = await cloudflareApi<PreviewResource[]>(
      `/workers/workers/${STAGE_WORKER}/previews?page=${page}&per_page=${perPage}`,
    );

    if (!body.success) apiFailure(`listing Previews of ${STAGE_WORKER}`, status, body);

    const batch = body.result ?? [];
    const total = body.result_info?.total_count;

    previews.push(...batch);

    if (
      batch.length === 0 ||
      (total === undefined ? batch.length < perPage : previews.length >= total)
    ) {
      return previews;
    }
  }
}

function formatAge(createdOn: string | undefined): string {
  const created = createdOn ? Date.parse(createdOn) : Number.NaN;

  if (Number.isNaN(created)) return "?";

  const minutes = Math.max(0, Math.floor((Date.now() - created) / 60_000));

  if (minutes < 60) return `${minutes}m`;

  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;

  return `${Math.floor(minutes / (24 * 60))}d`;
}

function localEnvNames(): Set<string> {
  try {
    return new Set(
      readdirSync(stagesDir())
        .filter((file) => file.endsWith(".env"))
        .map((file) => file.slice(0, -".env".length)),
    );
  } catch {
    return new Set();
  }
}

async function list(): Promise<void> {
  const previews = await listPreviews();
  const localNames = localEnvNames();

  if (previews.length === 0) {
    console.log(`No Previews on ${STAGE_WORKER}.`);
  } else {
    const rows = previews.map((preview) => [
      preview.name,
      formatAge(preview.created_on),
      localNames.has(preview.name) ? "yes" : "no",
      preview.urls?.[0] ?? "(no URL)",
    ]);

    const header = ["NAME", "AGE", "LOCAL ENV", "URL"];

    const widths = header.map((title, column) =>
      Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)),
    );

    for (const row of [header, ...rows]) {
      console.log(
        row
          .map((cell, column) => cell.padEnd(widths[column] ?? 0))
          .join("  ")
          .trimEnd(),
      );
    }
  }

  const previewNames = new Set(previews.map((preview) => preview.name));
  const orphaned = [...localNames].filter((name) => !previewNames.has(name)).sort();

  if (orphaned.length > 0) {
    console.log(
      `\nEnv files without a Preview (remove with bun run stage:down <name>): ${orphaned.join(", ")}`,
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [command, ...rest] = argv;

  if (
    !command ||
    ["-h", "--help", "help"].includes(command) ||
    rest.some((arg) => arg === "-h" || arg === "--help")
  ) {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
  }

  const unknownFlag = rest.find((arg) => arg.startsWith("-"));

  if (unknownFlag) fail(`unknown option ${unknownFlag}.\n\n${USAGE}`);

  if (rest.length > (command === "list" ? 0 : 1)) fail(`too many arguments.\n\n${USAGE}`);

  const configProblems = checkStageConfig(ROOT);

  if (configProblems.length > 0) {
    fail(`refusing to use ${STAGE_CONFIG}: ${configProblems.join("; ")}.`);
  }

  switch (command) {
    case "login":
      return login(rest[0]);
    case "up":
      await ensureCloudflareCredentials(argv);

      return up(rest[0]);
    case "down":
      await ensureCloudflareCredentials(argv);

      return down(rest[0]);
    case "list":
      await ensureCloudflareCredentials(argv);

      return list();
    default:
      fail(`unknown command ${command}.\n\n${USAGE}`);
  }
}

await main();
