import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// import.meta.url rather than Bun's import.meta.dir: scripts/migrate-tags.ts imports this under Node.
export const ROOT = fileURLToPath(new URL("..", import.meta.url));

export const CLOUDFLARE_ENV_FILE = join(ROOT, ".env.cloudflare");

export const WRANGLER_BIN = join(ROOT, "node_modules", ".bin", "wrangler");

/**
 * Returns the argv prefix that runs a command with the Cloudflare credentials from
 * `.env.cloudflare`, or an error message when this machine cannot resolve them.
 */
export function agentOpPrefix(): { argv: string[] } | { error: string } {
  const agentOp = Bun.which("agent-op");

  if (!agentOp) {
    return {
      error:
        "agent-op is not on PATH. It resolves the 1Password references in .env.cloudflare and only exists on the maintainer's machines.",
    };
  }

  if (!existsSync(WRANGLER_BIN)) {
    return { error: "project-local wrangler is missing; run `bun install` first." };
  }

  return { argv: [agentOp, "run", `--env-file=${CLOUDFLARE_ENV_FILE}`, "--"] };
}
