import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ROOT } from "./cloudflare";
import { STAGE_WORKER } from "./stage-config";
import { stageName, stageNameRefusal } from "./stage-name";
import { PAGEBIN_SHELL_KEYS, stageEnvPath } from "./stage-secrets";

export const TARGETS = ["local", "stage", "prod"] as const;

export type TargetName = (typeof TARGETS)[number];

export const PROD_ORIGINS = ["https://api.page-bin.com", "https://page-bin.com"];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// A shell or direnv can export any of these; each would beat or redirect the selected config.
const INHERITED_OVERRIDES = [
  ...PAGEBIN_SHELL_KEYS,
  "PAGEBIN_CONFIG",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
];

const USAGE = `Usage: bun run local <pagebin command> [args]
       bun run stage [--name <name>] <pagebin command> [args]
       bun run prod <pagebin command> [args]

Runs the checkout CLI (src/cli.ts) against one target, using only that target's config:

  local  .dev/local.env, written by \`bun run dev\`; the endpoint must be http on localhost.
  stage  \${XDG_STATE_HOME:-~/.local/state}/pagebin/stages/<name>.env, written by
         \`bun run stage:up\`. The name defaults to the current branch, made DNS-safe.
  prod   \${XDG_CONFIG_HOME:-~/.config}/pagebin/env; the endpoint must be ${PROD_ORIGINS.join(" or ")}.

PAGEBIN_ENDPOINT, PAGEBIN_PUBLISH_TOKEN and PAGEBIN_CONFIG from the shell are ignored.
--endpoint and URLs on another target's origin are refused; pass artifact IDs instead.`;

export class TargetError extends Error {}

export interface TargetRequest {
  target: TargetName;
  stage: string | null;
  cliArgs: string[];
}

export interface ResolvedTarget {
  target: TargetName;
  configPath: string;
  endpoint: string;
  allowedOrigins: string[];
}

export interface TargetPaths {
  root: string;
  env: NodeJS.ProcessEnv;
  currentBranch: () => string | null;
}

export function parseTargetArgs(target: string | undefined, args: string[]): TargetRequest {
  if (!isTargetName(target)) {
    throw new TargetError(`unknown target ${String(target)}.\n\n${USAGE}`);
  }

  let rest = args;
  let stage: string | null = null;

  if (rest[0] === "--name" || rest[0]?.startsWith("--name=")) {
    if (target !== "stage") throw new TargetError(`--name only applies to the stage target.`);

    const inline = rest[0].startsWith("--name=") ? rest[0].slice("--name=".length) : null;
    stage = inline ?? rest[1] ?? "";
    rest = rest.slice(inline === null ? 2 : 1);

    if (!stage) throw new TargetError("--name requires a stage name.");
  }

  if (rest.length === 0) throw new TargetError(`no pagebin command given.\n\n${USAGE}`);

  return { target, stage, cliArgs: rest };
}

function isTargetName(value: string | undefined): value is TargetName {
  return TARGETS.some((target) => target === value);
}

function resolveStageName(requested: string | null, currentBranch: () => string | null): string {
  const source = requested ?? currentBranch();

  if (!source || source === "HEAD") {
    throw new TargetError(
      "cannot take a stage name from a detached HEAD; pass one with --name <name>.",
    );
  }

  const name = stageName(source);
  const refusal = stageNameRefusal(name);

  if (refusal) {
    throw new TargetError(
      `refusing stage name "${name}" (from "${source}"): ${refusal}. Pass another with --name <name>.`,
    );
  }

  return name;
}

interface TargetConfig {
  configPath: string;
  stage: string | null;
}

function configFor(request: TargetRequest, paths: TargetPaths): TargetConfig {
  switch (request.target) {
    case "local":
      return { configPath: join(paths.root, ".dev", "local.env"), stage: null };
    case "stage": {
      const stage = resolveStageName(request.stage, paths.currentBranch);

      return { configPath: stageEnvPath(stage, paths.env), stage };
    }

    case "prod":
      return {
        configPath: join(
          paths.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"),
          "pagebin",
          "env",
        ),
        stage: null,
      };
  }
}

const SETUP_HINTS: Record<TargetName, string> = {
  local: "start `bun run dev` in this checkout first",
  stage: "run `bun run stage:up [name]` first",
  prod: "configure the production CLI first",
};

/** Reads config values with the CLI's rules: `export` prefixes, quotes, comments, last one wins. */
export function parseConfigFile(contents: string): Map<string, string> {
  const values = new Map<string, string>();

  for (const sourceLine of contents.split(/\r?\n/)) {
    const line = sourceLine.trim();

    if (!line || line.startsWith("#")) continue;

    const match = line.replace(/^export\s+/, "").match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);

    if (!match?.[1] || match[2] === undefined) continue;

    const value = match[2].trim();
    const quote = value[0];
    const closingQuote = quote === '"' || quote === "'" ? value.indexOf(quote, 1) : -1;

    const parsed =
      closingQuote > 0 ? value.slice(1, closingQuote) : value.replace(/(?:^|\s+)#.*$/, "");

    if (parsed) values.set(match[1], parsed);
  }

  return values;
}

function parseEndpoint(value: string, configPath: string): URL {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new TargetError(`PAGEBIN_ENDPOINT in ${configPath} is not a valid URL.`);
  }

  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new TargetError(
      `PAGEBIN_ENDPOINT in ${configPath} must be a bare origin without credentials, path or query.`,
    );
  }

  return url;
}

function loopbackOrigins(url: URL): string[] {
  return [...LOOPBACK_HOSTS].map((host) => `${url.protocol}//${host}:${url.port}`);
}

function checkEndpoint(target: TargetName, url: URL, stage: string | null): string[] {
  switch (target) {
    case "local":
      if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || !url.port) {
        throw new TargetError(
          `the local endpoint ${url.origin} is not http on a localhost port; refusing a non-local target.`,
        );
      }

      return loopbackOrigins(url);
    case "stage": {
      const labels = url.hostname.split(".");
      const expectedLabel = `${stage}-${STAGE_WORKER}`;

      if (
        url.protocol !== "https:" ||
        labels.length !== 4 ||
        labels[0] !== expectedLabel ||
        !url.hostname.endsWith(".workers.dev")
      ) {
        throw new TargetError(
          `the stage endpoint ${url.origin} is not the "${stage}" Preview (https://${expectedLabel}.<subdomain>.workers.dev).`,
        );
      }

      return [url.origin];
    }

    case "prod":
      if (!PROD_ORIGINS.includes(url.origin)) {
        throw new TargetError(
          `the prod endpoint ${url.origin} is not ${PROD_ORIGINS.join(" or ")}; refusing a non-production target.`,
        );
      }

      return PROD_ORIGINS;
  }
}

/** Finds the target's config and checks that its endpoint belongs to that target. */
export function resolveTarget(request: TargetRequest, paths: TargetPaths): ResolvedTarget {
  const { configPath, stage } = configFor(request, paths);
  let contents: string;

  try {
    if (!statSync(configPath).isFile()) throw new TargetError(`${configPath} is not a file.`);

    contents = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error instanceof TargetError) throw error;

    throw new TargetError(
      `no ${request.target} config at ${configPath}; ${SETUP_HINTS[request.target]}.`,
    );
  }

  const values = parseConfigFile(contents);
  const endpointValue = values.get("PAGEBIN_ENDPOINT");

  if (!endpointValue || !values.get("PAGEBIN_PUBLISH_TOKEN")) {
    throw new TargetError(
      `${configPath} must set PAGEBIN_ENDPOINT and PAGEBIN_PUBLISH_TOKEN; ${SETUP_HINTS[request.target]}.`,
    );
  }

  const url = parseEndpoint(endpointValue, configPath);
  const allowedOrigins = checkEndpoint(request.target, url, stage);

  return { target: request.target, configPath, endpoint: url.origin, allowedOrigins };
}

/** Refuses CLI arguments that would send the command to another endpoint. */
export function checkCliArgs(args: string[], resolved: ResolvedTarget): void {
  for (const arg of args) {
    if (arg === "--endpoint" || arg.startsWith("--endpoint=")) {
      throw new TargetError(
        `--endpoint is not allowed; \`bun run ${resolved.target}\` uses ${resolved.endpoint}.`,
      );
    }

    if (!/^https?:\/\//i.test(arg)) continue;

    let origin: string;

    try {
      origin = new URL(arg).origin;
    } catch {
      throw new TargetError(`cannot parse URL argument ${arg}.`);
    }

    if (!resolved.allowedOrigins.includes(origin)) {
      throw new TargetError(
        `${origin} is not the ${resolved.target} target (${resolved.endpoint}); pass the artifact ID instead.`,
      );
    }
  }
}

/** The child environment: the selected config and endpoint, nothing inherited that overrides them. */
export function cliEnvironment(
  resolved: ResolvedTarget,
  parent: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };

  for (const key of INHERITED_OVERRIDES) delete env[key];

  env.PAGEBIN_CONFIG = resolved.configPath;
  env.PAGEBIN_ENDPOINT = resolved.endpoint;

  return env;
}

function currentBranch(): string | null {
  const result = Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: ROOT,
    stderr: "pipe",
  });

  return result.success ? result.stdout.toString().trim() : null;
}

async function run(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = Bun.spawn(argv, { env, stdio: ["inherit", "inherit", "inherit"] });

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

async function main(): Promise<void> {
  const [target, ...args] = process.argv.slice(2);

  if (args.length === 0 || ["-h", "--help"].includes(args[0] ?? "")) {
    console.log(USAGE);
    process.exit(args.length === 0 ? 1 : 0);
  }

  try {
    const request = parseTargetArgs(target, args);
    const resolved = resolveTarget(request, { root: ROOT, env: process.env, currentBranch });

    checkCliArgs(request.cliArgs, resolved);

    const ignored = INHERITED_OVERRIDES.filter((key) => process.env[key] !== undefined);

    if (ignored.length > 0) {
      console.error(`pagebin ${resolved.target}: ignoring ${ignored.join(", ")} from the shell.`);
    }

    const code = await run(
      [process.execPath, "--no-env-file", join(ROOT, "src", "cli.ts"), ...request.cliArgs],
      cliEnvironment(resolved, process.env),
    );

    process.exit(code);
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;

    console.error(`pagebin ${target ?? "target"}: ${error.message}`);
    process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
