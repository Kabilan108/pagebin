import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { generateCapabilityKey, isCapabilityKey } from "./stage-secrets";

const ROOT = resolve(import.meta.dir, "..");

const DEV_DIR = join(ROOT, ".dev");

const LOCAL_ENV_PATH = join(DEV_DIR, "local.env");

const CAPABILITY_KEY_PATH = join(DEV_DIR, "capability.key");

const LOCK_PATH = join(DEV_DIR, "dev.lock");

const WRANGLER_BIN = join(ROOT, "node_modules", ".bin", "wrangler");

const READY_TIMEOUT_MS = 120_000;

const USAGE = `Usage: bun run dev [--port N] [--tailnet] [-- <extra wrangler dev args>]

Starts the Worker locally with wrangler.dev.toml and writes .dev/local.env for the checkout CLI.

  --port N     Listen on port N (default: a free port).
  --tailnet    Bind to this machine's Tailscale IPv4 so other tailnet devices can open it;
               the CLI still reaches it on 127.0.0.1 through a loopback forward.
  -h, --help   Show this help.`;

interface DevOptions {
  port: number | null;
  tailnet: boolean;
  wranglerArgs: string[];
}

interface DevLock {
  pid: number;
  origin: string;
}

function fail(message: string): never {
  console.error(`dev: ${message}`);
  process.exit(1);
}

function parseOptions(argv: string[]): DevOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      tailnet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  let port: number | null = null;

  if (values.port !== undefined) {
    port = Number(values.port);

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`--port must be an integer between 1 and 65535, got ${values.port}.`);
    }
  }

  return { port, tailnet: values.tailnet, wranglerArgs: positionals };
}

function tailscaleIPv4(): string {
  const result = Bun.spawnSync(["tailscale", "ip", "-4"], { stderr: "pipe" });
  const ip = result.stdout.toString().trim().split("\n")[0]?.trim() ?? "";

  if (!result.success || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    fail(`--tailnet needs a Tailscale IPv4; \`tailscale ip -4\` returned "${ip}".`);
  }

  return ip;
}

function freePort(hostname: string): number {
  const listener = Bun.listen({ hostname, port: 0, socket: { data() {} } });
  const { port } = listener;

  listener.stop(true);

  return port;
}

// The CLI accepts plain http only for localhost endpoints, so tailnet mode relays
// 127.0.0.1:<port> to the Tailscale-bound listener on the same port.
async function forwardLoopback(port: number, targetHost: string): Promise<Server> {
  const server = createServer((client) => {
    const upstream = createConnection({ host: targetHost, port });

    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });

  await new Promise<void>((resolveListening, rejectListening) => {
    server.once("error", rejectListening);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", rejectListening);
      resolveListening();
    });
  });

  server.on("error", (error) => console.error(`dev: loopback forward error: ${error.message}`));

  return server;
}

function isDevServer(pid: number): boolean {
  if (!existsSync("/proc/self")) {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  }

  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("scripts/dev.ts");
  } catch {
    return false;
  }
}

function readLock(): DevLock | null {
  let contents: string;

  try {
    contents = readFileSync(LOCK_PATH, "utf8");
  } catch {
    return null;
  }

  const match = /^(\d+) (\S+)$/.exec(contents.trim());

  return match?.[1] && match[2] ? { pid: Number(match[1]), origin: match[2] } : null;
}

function tryCreateLock(origin: string): boolean {
  try {
    writeFileSync(LOCK_PATH, `${process.pid} ${origin}\n`, { flag: "wx" });

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;

    throw error;
  }
}

function claimCheckout(origin: string): void {
  mkdirSync(DEV_DIR, { recursive: true });

  if (tryCreateLock(origin)) return;

  const existing = readLock();

  if (existing && isDevServer(existing.pid)) {
    fail(
      `another \`bun run dev\` (pid ${existing.pid}) already serves this checkout at ${existing.origin}. ` +
        "Stop it first, or run the second server from a separate worktree; both would share .wrangler/state and .dev/local.env.",
    );
  }

  rmSync(LOCK_PATH, { force: true });

  if (!tryCreateLock(origin)) {
    fail("another `bun run dev` claimed this checkout at the same moment; stop it or retry.");
  }
}

function writeLocalEnv(origin: string, publishToken: string): void {
  writeFileSync(
    LOCAL_ENV_PATH,
    `# Written by \`bun run dev\`; points the checkout CLI at the local Worker.\nPAGEBIN_ENDPOINT=${origin}\nPAGEBIN_PUBLISH_TOKEN=${publishToken}\n`,
    { mode: 0o600 },
  );
  chmodSync(LOCAL_ENV_PATH, 0o600);
}

// Persisted per checkout so artifacts stored in .wrangler/state stay recoverable across restarts.
function loadOrCreateCapabilityKey(): string {
  try {
    const stored = readFileSync(CAPABILITY_KEY_PATH, "utf8").trim();

    if (isCapabilityKey(stored)) return stored;
  } catch {
    // First run in this checkout.
  }

  const key = generateCapabilityKey();
  writeFileSync(CAPABILITY_KEY_PATH, `${key}\n`, { mode: 0o600 });
  chmodSync(CAPABILITY_KEY_PATH, 0o600);

  return key;
}

function releaseCheckout(): void {
  if (readLock()?.pid === process.pid) {
    rmSync(LOCK_PATH, { force: true });
  }
}

async function waitUntilReady(origin: string, child: Bun.Subprocess): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS;

  while (Date.now() < deadline && child.exitCode === null) {
    try {
      const response = await fetch(`${origin}/robots.txt`, {
        signal: AbortSignal.timeout(2_000),
      });

      if (response.ok) return true;
    } catch {
      // The listener is not up yet.
    }

    await Bun.sleep(500);
  }

  return false;
}

function printBanner(origin: string, cliEndpoint: string): void {
  const envOverrides = ["PAGEBIN_ENDPOINT", "PAGEBIN_PUBLISH_TOKEN"].filter(
    (key) => process.env[key] !== undefined,
  );

  const lines = [
    "",
    `PageBin dev ready at ${origin}`,
    `  dashboard   ${origin}/ (dev hosts skip sign-in)`,
    "  CLI config  .dev/local.env",
    "  publish     PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts publish page.html",
    "  login link  PAGEBIN_CONFIG=.dev/local.env bun src/cli.ts auth login-link  (tests the sign-in flow)",
    "  R2 state    .wrangler/state (this checkout only)",
  ];

  if (cliEndpoint !== origin) {
    lines.push(
      `  tailnet     share ${origin} by IP; .ts.net names are HSTS-preloaded and force HTTPS`,
      `  CLI         .dev/local.env targets ${cliEndpoint}, relayed to the tailnet listener;`,
      "              pass artifact IDs, since the CLI rejects plain-http viewer URLs off localhost",
    );
  }

  if (envOverrides.length > 0) {
    lines.push(
      `  WARNING     ${envOverrides.join(", ")} set in this shell override PAGEBIN_CONFIG; unset them before using .dev/local.env.`,
    );
  }

  console.log(`${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));

  if (!existsSync(WRANGLER_BIN)) {
    fail("project-local wrangler is missing; run `bun install` first.");
  }

  const host = options.tailnet ? tailscaleIPv4() : "127.0.0.1";
  const port = options.port ?? freePort(options.tailnet ? "0.0.0.0" : host);
  const inspectorPort = freePort("127.0.0.1");
  const origin = `http://${host}:${port}`;
  const cliEndpoint = `http://127.0.0.1:${port}`;
  const publishToken = `dev-${randomBytes(18).toString("base64url")}`;
  const sessionSecret = randomBytes(32).toString("base64url");

  claimCheckout(origin);
  process.on("exit", releaseCheckout);
  writeLocalEnv(cliEndpoint, publishToken);
  const capabilityKey = loadOrCreateCapabilityKey();

  let loopbackForward: Server | null = null;

  if (options.tailnet) {
    try {
      loopbackForward = await forwardLoopback(port, host);
    } catch (error) {
      fail(
        `loopback forward on 127.0.0.1:${port} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const vars = [
    `PAGEBIN_PUBLISH_TOKEN:${publishToken}`,
    `PAGEBIN_SESSION_SECRET:${sessionSecret}`,
    `PAGEBIN_CAPABILITY_KEY:${capabilityKey}`,
    `PAGEBIN_PUBLIC_ORIGIN:${origin}`,
  ];

  if (options.tailnet) {
    vars.push(`PAGEBIN_DEV_ADMIN_HOSTNAMES:${host}`);
  }

  const child = Bun.spawn(
    [
      WRANGLER_BIN,
      "dev",
      "--config",
      "wrangler.dev.toml",
      "--ip",
      host,
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      ...vars.flatMap((value) => ["--var", value]),
      ...options.wranglerArgs,
    ],
    { cwd: ROOT, stdio: ["inherit", "inherit", "inherit"] },
  );

  let stopRequested = false;

  const forward = (signal: NodeJS.Signals): void => {
    stopRequested = true;

    // A terminal Ctrl-C already reaches wrangler through the foreground process group.
    if (signal === "SIGINT" && process.stdin.isTTY) return;

    child.kill(signal);
  };

  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);

  void waitUntilReady(origin, child).then((ready) => {
    if (ready) {
      printBanner(origin, cliEndpoint);
    } else if (child.exitCode === null) {
      console.error(`dev: ${origin}/robots.txt did not answer within ${READY_TIMEOUT_MS / 1000}s.`);
    }
  });

  const exitCode = await child.exited;

  loopbackForward?.close();
  releaseCheckout();
  process.exit(stopRequested ? 0 : exitCode);
}

await main();
