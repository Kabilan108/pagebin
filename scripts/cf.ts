import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const ENV_FILE = join(ROOT, ".env.cloudflare");

const WRANGLER_BIN = join(ROOT, "node_modules", ".bin", "wrangler");

function fail(message: string): never {
  console.error(`cf: ${message}`);
  process.exit(1);
}

const agentOp = Bun.which("agent-op");

if (!agentOp) {
  fail(
    "agent-op is not on PATH. It resolves the 1Password references in .env.cloudflare and only exists on the maintainer's machines.",
  );
}

if (!existsSync(WRANGLER_BIN)) {
  fail("project-local wrangler is missing; run `bun install` first.");
}

const args = process.argv.slice(2);

if (args[0] === "--") args.shift();

const child = Bun.spawn([agentOp, "run", `--env-file=${ENV_FILE}`, "--", WRANGLER_BIN, ...args], {
  cwd: ROOT,
  stdio: ["inherit", "inherit", "inherit"],
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (signal === "SIGINT" && process.stdin.isTTY) return;

    child.kill(signal);
  });
}

process.exit(await child.exited);
