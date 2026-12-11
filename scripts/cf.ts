import { ROOT, WRANGLER_BIN, agentOpPrefix } from "./cloudflare";

const prefix = agentOpPrefix();

if ("error" in prefix) {
  console.error(`cf: ${prefix.error}`);
  process.exit(1);
}

const args = process.argv.slice(2);

if (args[0] === "--") args.shift();

const child = Bun.spawn([...prefix.argv, WRANGLER_BIN, ...args], {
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
