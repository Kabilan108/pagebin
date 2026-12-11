// Generates the made-up edge cases for a fixture bundle by driving the real CLI and viewer API
// against a running `bun run dev`, so the stored objects match the live schema. Writes the
// resulting ids to .dev/synthetic.json for export.ts to capture from local R2.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FixtureError, isJsonObject, isString, ROOT } from "./lib.ts";
import { readLocalEnv } from "./local.ts";

export interface SyntheticArtifact {
  id: string;
  note: string;
}

const OUTPUT_PATH = join(ROOT, ".dev", "synthetic.json");

const METADATA_FLAGS = [
  "--no-infer",
  "--project",
  "pagebin-fixtures",
  "--source-host",
  "fixture-host",
  "--agent",
  "seed-fixtures",
];

const AUTHOR_KEYS = {
  ada: "seed-author-key-ada-0001",
  grace: "seed-author-key-grace-0002",
  linus: "seed-author-key-linus-0003",
};

interface Published {
  id: string;
  token: string;
}

function page(title: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>${head}</head>
<body>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`;
}

async function main(): Promise<void> {
  const local = readLocalEnv();

  if (!local) throw new FixtureError("start `bun run dev` first; .dev/local.env is missing.");

  const work = mkdtempSync(join(tmpdir(), "pagebin-synthetic-"));

  try {
    const artifacts = await generate(local.endpoint, work);

    writeFileSync(OUTPUT_PATH, `${JSON.stringify(artifacts, null, 2)}\n`);

    for (const artifact of artifacts) console.log(`${artifact.id}  ${artifact.note}`);

    console.log(`wrote ${OUTPUT_PATH}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function generate(endpoint: string, work: string): Promise<SyntheticArtifact[]> {
  // Receipts go to a throwaway state dir; exported endpoint/token would beat PAGEBIN_CONFIG.
  const cliEnv = {
    ...process.env,
    PAGEBIN_CONFIG: join(ROOT, ".dev", "local.env"),
    XDG_STATE_HOME: join(work, "state"),
    PAGEBIN_ENDPOINT: undefined,
    PAGEBIN_PUBLISH_TOKEN: undefined,
  };

  const cli = async (args: string[]): Promise<string> => {
    const child = Bun.spawn(
      [process.execPath, join(ROOT, "src", "cli.ts"), ...args, "--endpoint", endpoint],
      {
        cwd: work,
        env: cliEnv,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    if (code !== 0) throw new FixtureError(`pagebin ${args[0]} failed (${code}): ${stderr.trim()}`);

    return stdout;
  };

  const write = (name: string, content: string): string => {
    const path = join(work, name);

    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);

    return path;
  };

  const publish = async (file: string, flags: string[]): Promise<Published> => {
    const output: unknown = JSON.parse(
      await cli(["publish", file, "--json", "--force-new", ...METADATA_FLAGS, ...flags]),
    );

    if (!isJsonObject(output) || !isString(output.id) || !isString(output.url)) {
      throw new FixtureError("publish --json did not return id and url.");
    }

    return { id: output.id, token: output.url.split("/").at(-1) ?? "" };
  };

  const reviewApi = async (
    artifact: Published,
    method: string,
    path: string,
    authorKey: string,
    body: Record<string, string | number | null | Record<string, string | number>>,
  ): Promise<string> => {
    const response = await fetch(
      `${endpoint}/api/artifacts/${artifact.id}/review/${artifact.token}${path}`,
      {
        method,
        headers: { "content-type": "application/json", "X-PageBin-Author-Key": authorKey },
        body: JSON.stringify(body),
      },
    );

    const payload: unknown = await response.json();

    if (!response.ok || !isJsonObject(payload)) {
      throw new FixtureError(`review ${method} ${path} failed: HTTP ${response.status}`);
    }

    const comment = payload.comment;

    return isJsonObject(comment) && isString(comment.id) ? comment.id : "";
  };

  const artifacts: SyntheticArtifact[] = [];

  const mermaid = await publish(
    write(
      "mermaid-notes.md",
      [
        "# Synthetic: Mermaid diagrams",
        "",
        "Seed fixture that exercises the Mermaid runtime in standard sandbox.",
        "",
        "```mermaid",
        "flowchart LR",
        "  CLI[pagebin CLI] -->|publish| Worker",
        "  Worker -->|put| R2[(R2 bucket)]",
        "  Viewer -->|GET /p/id/token| Worker",
        "```",
        "",
        "## Review flow",
        "",
        "```mermaid",
        "sequenceDiagram",
        "  participant R as Reviewer",
        "  participant W as Worker",
        "  R->>W: POST comment",
        "  W-->>R: 201 Created",
        "```",
        "",
        "A fenced block that only documents Mermaid syntax:",
        "",
        "````markdown",
        "```mermaid",
        "graph TD; A-->B",
        "```",
        "````",
        "",
      ].join("\n"),
    ),
    ["--title", "Synthetic: Mermaid diagrams", "--type", "explainer"],
  );

  artifacts.push({ id: mermaid.id, note: "Markdown with Mermaid diagrams and a documented fence" });

  const rollbackFile = write(
    "rollback.html",
    page("Synthetic: rolled-back report", "<p>Version 1: the original findings.</p>"),
  );

  const rollback = await publish(rollbackFile, [
    "--title",
    "Synthetic: rolled-back report",
    "--type",
    "report",
  ]);

  for (const version of [2, 3]) {
    writeFileSync(
      rollbackFile,
      page(
        "Synthetic: rolled-back report",
        `<p>Version ${version}: revised findings, round ${version}.</p>`,
      ),
    );
    await cli(["update", rollback.id, rollbackFile, "--json"]);
  }

  await cli(["rollback", rollback.id, "2", "--json"]);
  artifacts.push({ id: rollback.id, note: "three versions, pointer rolled back to v2" });

  const threads = await publish(
    write(
      "shared-review.html",
      page(
        "Synthetic: shared review threads",
        [
          "<p>The ingest service batches uploads every thirty seconds before writing to storage.</p>",
          "<p>Retries back off exponentially and give up after five attempts.</p>",
          "<p>Operators page the on-call engineer when the queue depth exceeds ten thousand.</p>",
        ].join("\n"),
      ),
    ),
    ["--title", "Synthetic: shared review threads", "--type", "review", "--review", "shared"],
  );

  const batching = await reviewApi(threads, "POST", "/comments", AUTHOR_KEYS.ada, {
    anchor: {
      quote: "every thirty seconds",
      prefix: "batches uploads ",
      suffix: " before writing",
      version: 1,
    },
    body: "Is thirty seconds a hard requirement? Smaller batches would cut latency.",
    authorName: "Ada",
  });

  await reviewApi(threads, "POST", `/comments/${batching}/replies`, AUTHOR_KEYS.grace, {
    body: "Agreed, ten seconds matched the load test.",
    authorName: "Grace",
  });
  await cli([
    "review",
    "resolve",
    threads.id,
    batching,
    "--reply",
    "Dropped the interval to ten seconds.",
    "--as",
    "Fixture Publisher",
    "--json",
  ]);
  await reviewApi(threads, "PATCH", `/comments/${batching}`, AUTHOR_KEYS.ada, {
    status: "open",
    replyBody: "The text still says thirty seconds.",
    authorName: "Ada",
  });

  const general = await reviewApi(threads, "POST", "/comments", AUTHOR_KEYS.linus, {
    anchor: null,
    body: "General: please add a diagram of the retry path.",
    authorName: "Linus",
    version: 1,
  });

  await cli([
    "review",
    "reply",
    threads.id,
    general,
    "--body",
    "Planned for the next revision.",
    "--as",
    "Fixture Publisher",
    "--json",
  ]);
  await reviewApi(threads, "POST", "/comments", AUTHOR_KEYS.grace, {
    anchor: { quote: "ten thousand", prefix: "queue depth exceeds ", suffix: ".", version: 1 },
    body: "What is the alert threshold based on?",
    authorName: "Grace",
  });
  artifacts.push({
    id: threads.id,
    note: "shared review: three reviewers, replies, addressed then reopened thread, general comment",
  });

  write(
    "site/assets/style.css",
    "body { font-family: system-ui; margin: 2rem; } figure { max-width: 32rem; }\n",
  );
  write(
    "site/assets/diagram.svg",
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><rect x="4" y="4" width="232" height="72" rx="8" fill="#e8eef9" stroke="#3a5a99"/><text x="120" y="46" text-anchor="middle" font-family="sans-serif" font-size="16">strict sandbox</text></svg>\n',
  );

  const site = await publish(
    write(
      "site/index.html",
      page(
        "Synthetic: strict multi-file site",
        '<p>Static site with a stylesheet and an SVG asset.</p>\n<figure><img src="assets/diagram.svg" alt="Strict sandbox diagram"></figure>',
        '<link rel="stylesheet" href="assets/style.css">',
      ),
    ),
    [
      "--assets",
      join(work, "site", "assets"),
      "--sandbox",
      "strict",
      "--review",
      "off",
      "--title",
      "Synthetic: strict multi-file site",
      "--type",
      "other",
    ],
  );

  artifacts.push({ id: site.id, note: "strict sandbox multi-file site (HTML, CSS, SVG)" });

  const expired = await publish(
    write(
      "expired.html",
      page("Synthetic: expired plan", "<p>This plan expired shortly after it was published.</p>"),
    ),
    ["--ttl", "15s", "--title", "Synthetic: expired plan", "--type", "plan"],
  );

  await reviewApi(expired, "POST", "/comments", AUTHOR_KEYS.ada, {
    anchor: null,
    body: "Owner-mode note left before the plan expired.",
    version: 1,
  });
  artifacts.push({ id: expired.id, note: "expired HTML with an owner-mode comment" });

  await Bun.sleep(16_000);

  return artifacts;
}

try {
  await main();
} catch (error) {
  console.error(`synthetic: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
