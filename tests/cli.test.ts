import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import packageJson from "../package.json" with { type: "json" };
import {
  mergeReceiptUrl,
  normalizeEndpoint,
  parseArgs,
  parseTtlSeconds,
  sanitizeRepositoryRemote,
} from "../src/cli";

const FIXTURE_TIME = "2026-10-05T12:00:00.000Z";

interface CliRun {
  exitCode: number;
  stderr: string;
  stdout: string;
}

process.env.PAGEBIN_STATE_PATH = join(
  tmpdir(),
  `pagebin-cli-tests-${process.pid}-${Date.now()}.json`,
);

process.env.PAGEBIN_CONFIG = join(tmpdir(), `pagebin-cli-tests-${process.pid}-${Date.now()}.env`);

describe("parseTtlSeconds", () => {
  test("parses supported units", () => {
    expect(parseTtlSeconds("30s")).toBe(30);
    expect(parseTtlSeconds("5m")).toBe(300);
    expect(parseTtlSeconds("2h")).toBe(7200);
    expect(parseTtlSeconds("7d")).toBe(604800);
    expect(parseTtlSeconds("2w")).toBe(1209600);
  });

  test("rejects ambiguous values", () => {
    expect(() => parseTtlSeconds("30")).toThrow();
    expect(() => parseTtlSeconds("0d")).toThrow();
    expect(() => parseTtlSeconds("1mo")).toThrow();
    expect(() => parseTtlSeconds("999999w")).toThrow();
  });
});

describe("sanitizeRepositoryRemote", () => {
  test("removes credentials from URL-style Git remotes", () => {
    expect(sanitizeRepositoryRemote("https://user:secret@example.com/org/repo.git")).toBe(
      "https://example.com/org/repo.git",
    );
    expect(sanitizeRepositoryRemote("git@github.com:org/repo.git")).toBe(
      "git@github.com:org/repo.git",
    );
  });
});

describe("parseArgs", () => {
  test("parses publish defaults", () => {
    expect(
      parseArgs(["publish", "plan.html"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toEqual({
      command: "publish",
      options: {
        attributes: {},
        endpoint: "https://example.com",
        filePath: "plan.html",
        forceNew: false,
        inferMetadata: true,
        json: false,
        review: true,
        reviewMode: "owner",
        sandbox: "standard",
        ttlSeconds: null,
        visibility: "link",
        shareTtlSeconds: null,
        verify: false,
      },
    });
  });

  test("parses publish options", () => {
    expect(
      parseArgs(
        ["publish", "plan.html", "--ttl", "7d", "--sandbox", "strict", "--no-review", "--json"],
        { PAGEBIN_ENDPOINT: "https://example.com/" },
      ),
    ).toEqual({
      command: "publish",
      options: {
        attributes: {},
        endpoint: "https://example.com",
        filePath: "plan.html",
        forceNew: false,
        inferMetadata: true,
        json: true,
        review: false,
        reviewMode: "owner",
        sandbox: "strict",
        ttlSeconds: 604800,
        visibility: "link",
        shareTtlSeconds: null,
        verify: false,
      },
    });
  });

  test("parses publish verification", () => {
    expect(
      parseArgs(["publish", "plan.html", "--verify"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toMatchObject({
      command: "publish",
      options: { verify: true },
    });
  });

  test("parses metadata overrides and disables inference", () => {
    expect(
      parseArgs(
        [
          "publish",
          "plan.html",
          "--no-infer",
          "--title",
          "Dashboard plan",
          "--project",
          "dashboard",
          "--tag",
          "plan",
        ],
        { PAGEBIN_ENDPOINT: "https://example.com" },
      ),
    ).toMatchObject({
      command: "publish",
      options: {
        inferMetadata: false,
        attributes: {
          title: "Dashboard plan",
          project: "dashboard",
          tags: ["plan"],
        },
      },
    });
  });

  test("parses delete", () => {
    expect(
      parseArgs(["delete", "abc123", "--json"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toEqual({
      command: "delete",
      options: {
        endpoint: "https://example.com",
        id: "abc123",
        json: true,
      },
    });
  });

  test("parses delete IDs that begin with a dash", () => {
    expect(
      parseArgs(["delete", "-abc123456789012", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "delete",
      options: {
        endpoint: "https://example.com",
        id: "-abc123456789012",
        json: true,
      },
    });
  });

  test("parses list", () => {
    expect(parseArgs(["list", "--json"], { PAGEBIN_ENDPOINT: "https://example.com" })).toEqual({
      command: "list",
      options: {
        endpoint: "https://example.com",
        json: true,
      },
    });
  });

  test("parses reissue", () => {
    expect(
      parseArgs(["reissue", "abc123", "--json"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toEqual({
      command: "reissue",
      options: {
        endpoint: "https://example.com",
        id: "abc123",
        json: true,
      },
    });
  });

  test("parses reissue IDs that begin with a dash", () => {
    expect(
      parseArgs(["reissue", "-abc123456789012", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "reissue",
      options: {
        endpoint: "https://example.com",
        id: "-abc123456789012",
        json: true,
      },
    });
  });

  test("parses update with an artifact ID", () => {
    expect(
      parseArgs(["update", "abc1234567890123", "plan.html", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "update",
      options: {
        attributes: {},
        endpoint: "https://example.com",
        filePath: "plan.html",
        id: "abc1234567890123",
        inferMetadata: true,
        json: true,
        receiptLookup: false,
        url: null,
      },
    });
  });

  test("accepts file and target in either order for update, verify, and watch", () => {
    const env = { PAGEBIN_ENDPOINT: "https://example.com" };
    const target = "abc1234567890123";

    for (const command of ["update", "verify", "watch"] as const) {
      const canonical = parseArgs([command, target, "plan.html"], env);
      const reversed = parseArgs([command, "plan.html", target], env);

      expect(reversed).toEqual(canonical);
    }
  });

  test("prints each command shape when two-position arguments are ambiguous", () => {
    const env = { PAGEBIN_ENDPOINT: "https://example.com" };

    for (const command of ["update", "verify", "watch"] as const) {
      expect(() => parseArgs([command, "first.html", "second.html"], env)).toThrow(
        `pagebin ${command} <artifact_id|viewer_url> <file>`,
      );
      expect(() => parseArgs([command, "abc1234567890123", "def1234567890123"], env)).toThrow(
        `pagebin ${command} <artifact_id|viewer_url> <file>`,
      );
    }
  });

  test("collects repeated and comma-separated publish tags, normalized and deduplicated", () => {
    expect(
      parseArgs(["publish", "plan.html", "--tag", " Work ", "--tag", "q3,REPORT,work"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toMatchObject({ options: { attributes: { tags: ["work", "q3", "report"] } } });

    for (const [args, message] of [
      [["--tag", "has space"], 'Tag "has space" may contain only'],
      [["--tag", ","], "--tag requires at least one tag name."],
      [["--tag", "x".repeat(33)], "longer than 32 characters"],
      [["--tag", Array.from({ length: 21 }, (_, i) => `t${i}`).join(",")], "at most 20 tags"],
    ] as const) {
      expect(() =>
        parseArgs(["publish", "plan.html", ...args], { PAGEBIN_ENDPOINT: "https://example.com" }),
      ).toThrow(message);
    }
  });

  test("rejects the removed --type flag", () => {
    for (const command of ["publish", "watch"]) {
      expect(() =>
        parseArgs([command, "plan.html", "--type", "plan"], {
          PAGEBIN_ENDPOINT: "https://example.com",
        }),
      ).toThrow(`Unknown option for ${command}: --type`);
    }

    expect(() =>
      parseArgs(["update", "artifact-id-1234", "plan.html", "--type", "plan"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("Unknown option for update: --type");
  });

  test("documents --tag, not the removed --type, in publish help and the README", async () => {
    const help = await runPagebin(["publish", "--help"], {});
    const readme = await readFile(join(import.meta.dir, "..", "README.md"), "utf8");

    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--tag");
    expect(help.stdout).not.toContain("--type");
    expect(readme).not.toMatch(/pagebin \w+ .*--type/);
    expect(readme).not.toContain("pagebin skill");
  });

  test("parses update tag edits without a file and rejects conflicting combinations", () => {
    const env = { PAGEBIN_ENDPOINT: "https://example.com" };

    expect(parseArgs(["update", "artifact-id-1234", "--tag", "Work,q3"], env)).toMatchObject({
      command: "update",
      options: { filePath: null, tagEdit: { set: ["work", "q3"] } },
    });

    expect(parseArgs(["update", "artifact-id-1234", "--clear-tags"], env)).toMatchObject({
      options: { tagEdit: { set: [] } },
    });

    expect(
      parseArgs(
        ["update", "artifact-id-1234", "--add-tag", "a,b", "--remove-tag", "c", "--add-tag", "D"],
        env,
      ),
    ).toMatchObject({ options: { tagEdit: { add: ["a", "b", "d"], remove: ["c"] } } });

    for (const [args, message] of [
      [["--tag", "a", "--add-tag", "b"], "--tag replaces every tag"],
      [["--clear-tags", "--remove-tag", "b"], "--clear-tags replaces every tag"],
      [["--tag", "a", "--clear-tags"], "--tag and --clear-tags cannot be combined."],
      [["--add-tag", "a", "--remove-tag", "a"], 'Tag "a" cannot be both added and removed.'],
      [["--add-tag", "Bad!"], 'Tag "bad!" may contain only'],
    ] as const) {
      expect(() => parseArgs(["update", "artifact-id-1234", ...args], env)).toThrow(message);
    }
  });

  test("parses update with a viewer URL and infers the endpoint", () => {
    expect(
      parseArgs(["update", "https://pagebin.test/p/abc1234567890123/view-token", "plan.html"], {}),
    ).toEqual({
      command: "update",
      options: {
        attributes: {},
        endpoint: "https://pagebin.test",
        filePath: "plan.html",
        id: "abc1234567890123",
        inferMetadata: true,
        json: false,
        receiptLookup: false,
        url: "https://pagebin.test/p/abc1234567890123/view-token",
        urlSupplied: true,
      },
    });
  });

  test("prefers PAGEBIN_ENDPOINT over a viewer URL origin for management calls", () => {
    expect(
      parseArgs(["update", "https://page-bin.com/p/abc1234567890123/view-token", "plan.html"], {
        PAGEBIN_ENDPOINT: "https://api.page-bin.com",
      }),
    ).toMatchObject({
      command: "update",
      options: { endpoint: "https://api.page-bin.com" },
    });

    expect(
      parseArgs(["watch", "https://page-bin.com/p/abc1234567890123/view-token", "plan.html"], {
        PAGEBIN_ENDPOINT: "https://api.page-bin.com",
      }),
    ).toMatchObject({
      command: "watch",
      options: { endpoint: "https://api.page-bin.com" },
    });
  });

  test("maps the public custom domain to the management API by default", () => {
    expect(
      parseArgs(["update", "https://page-bin.com/p/abc1234567890123/view-token", "plan.html"], {}),
    ).toMatchObject({
      command: "update",
      options: { endpoint: "https://api.page-bin.com" },
    });
  });

  test("parses update with a file for local receipt lookup", () => {
    expect(
      parseArgs(["update", "plan.html"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toMatchObject({
      command: "update",
      options: {
        endpoint: "https://example.com",
        filePath: "plan.html",
        receiptLookup: true,
      },
    });
  });

  test("parses TTL-only and permanent updates", () => {
    expect(
      parseArgs(["update", "artifact-id-1234", "--ttl", "7d"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toMatchObject({
      command: "update",
      options: { filePath: null, id: "artifact-id-1234", ttlSeconds: 604800 },
    });
    expect(
      parseArgs(["update", "artifact-id-1234", "--ttl", "never"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toMatchObject({
      command: "update",
      options: { filePath: null, id: "artifact-id-1234", ttlSeconds: null },
    });
  });

  test("parses review-only and content-plus-review updates", () => {
    expect(
      parseArgs(["update", "artifact-id-1234", "--review", "off"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toMatchObject({
      command: "update",
      options: { filePath: null, id: "artifact-id-1234", review: false },
    });
    expect(
      parseArgs(["update", "artifact-id-1234", "plan.html", "--review", "on"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toMatchObject({ command: "update", options: { filePath: "plan.html", review: true } });
    expect(() =>
      parseArgs(["update", "artifact-id-1234", "--review", "maybe"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("Review must be off, owner, shared, or on.");
  });

  test("rejects metadata options on TTL-only updates", () => {
    expect(() =>
      parseArgs(["update", "artifact-id-1234", "--ttl", "7d", "--title", "Ignored"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("Metadata options require a file path");
    expect(() =>
      parseArgs(["update", "artifact-id-1234", "--ttl", "never", "--no-infer"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("Metadata options require a file path");
  });

  test("parses watch with a viewer URL", () => {
    expect(
      parseArgs(["watch", "https://pagebin.test/p/abc1234567890123/view-token", "plan.html"], {}),
    ).toEqual({
      command: "watch",
      options: {
        attributes: {},
        endpoint: "https://pagebin.test",
        filePath: "plan.html",
        id: "abc1234567890123",
        inferMetadata: false,
        json: false,
        mode: "update",
        receiptLookup: false,
        url: "https://pagebin.test/p/abc1234567890123/view-token",
      },
    });
  });

  test("parses watch with a file path as publish-then-watch", () => {
    expect(parseArgs(["watch", "plan.md"], { PAGEBIN_ENDPOINT: "https://example.com" })).toEqual({
      command: "watch",
      options: {
        attributes: {},
        endpoint: "https://example.com",
        filePath: "plan.md",
        forceNew: false,
        inferMetadata: true,
        json: false,
        mode: "publish",
        review: true,
        reviewMode: "owner",
        sandbox: "standard",
        ttlSeconds: null,
        visibility: "link",
        shareTtlSeconds: null,
        verify: false,
      },
    });
  });

  test("parses watch publish options", () => {
    expect(
      parseArgs(["watch", "plan.html", "--ttl", "7d", "--sandbox", "strict", "--no-review"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "watch",
      options: {
        attributes: {},
        endpoint: "https://example.com",
        filePath: "plan.html",
        forceNew: false,
        inferMetadata: true,
        json: false,
        mode: "publish",
        review: false,
        reviewMode: "owner",
        sandbox: "strict",
        ttlSeconds: 604800,
        visibility: "link",
        shareTtlSeconds: null,
        verify: false,
      },
    });
  });

  test("parses watch for markdown extension variants", () => {
    expect(
      parseArgs(["watch", "plan.html"], { PAGEBIN_ENDPOINT: "https://example.com" }).options,
    ).toMatchObject({
      filePath: "plan.html",
      mode: "publish",
    });
    expect(
      parseArgs(["watch", "plan.markdown"], { PAGEBIN_ENDPOINT: "https://example.com" }).options,
    ).toMatchObject({
      filePath: "plan.markdown",
      mode: "publish",
    });
  });

  test("rejects update-only options on watch with an artifact target", () => {
    expect(() =>
      parseArgs(["watch", "abc1234567890123", "plan.html", "--ttl", "7d"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("--ttl can only be used with pagebin watch <file>.");
    expect(() =>
      parseArgs(["watch", "abc1234567890123", "plan.html", "--sandbox", "strict"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("--sandbox can only be used with pagebin watch <file>.");
    expect(() =>
      parseArgs(["watch", "abc1234567890123", "plan.html", "--no-review"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("--no-review can only be used with pagebin watch <file>.");
  });

  test("parses JSON Lines output for watch", () => {
    expect(
      parseArgs(["watch", "plan.html", "--json"], { PAGEBIN_ENDPOINT: "https://example.com" })
        .options,
    ).toMatchObject({
      json: true,
      mode: "publish",
    });
  });

  test("reports watch errors for missing file path after artifact target", () => {
    expect(() =>
      parseArgs(["watch", "abc1234567890123"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toThrow("watch with an artifact target also requires a file path.");
  });

  test("parses verify with an ID or viewer URL", () => {
    expect(
      parseArgs(["verify", "abc1234567890123", "plan.html", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "verify",
      options: {
        endpoint: "https://example.com",
        filePath: "plan.html",
        id: "abc1234567890123",
        json: true,
        url: null,
        publisherEndpoint: "https://example.com",
      },
    });
    expect(
      parseArgs(["verify", "https://pagebin.test/p/abc1234567890123/view-token", "plan.md"], {}),
    ).toMatchObject({
      command: "verify",
      options: {
        endpoint: "https://pagebin.test",
        id: "abc1234567890123",
        url: "https://pagebin.test/p/abc1234567890123/view-token",
      },
    });
  });

  test("parses versions and rollback targets", () => {
    expect(
      parseArgs(["versions", "abc1234567890123", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "versions",
      options: {
        endpoint: "https://example.com",
        filePath: null,
        id: "abc1234567890123",
        json: true,
        receiptLookup: false,
        url: null,
      },
    });
    expect(
      parseArgs(["versions", "plan.html"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toMatchObject({
      command: "versions",
      options: {
        endpoint: "https://example.com",
        filePath: "plan.html",
        receiptLookup: true,
      },
    });
    expect(
      parseArgs(["rollback", "https://page-bin.com/p/abc1234567890123/view-token", "2"], {}),
    ).toEqual({
      command: "rollback",
      options: {
        endpoint: "https://api.page-bin.com",
        filePath: null,
        id: "abc1234567890123",
        json: false,
        receiptLookup: false,
        url: "https://page-bin.com/p/abc1234567890123/view-token",
        version: 2,
      },
    });
    expect(
      parseArgs(["versions", "https://page-bin.com/p/abc1234567890123/view-token/v/3"], {
        PAGEBIN_ENDPOINT: "https://api-override.example",
      }),
    ).toEqual({
      command: "versions",
      options: {
        endpoint: "https://api-override.example",
        filePath: null,
        id: "abc1234567890123",
        json: false,
        receiptLookup: false,
        url: "https://page-bin.com/p/abc1234567890123/view-token",
      },
    });
    expect(
      parseArgs(["rollback", "https://page-bin.com/raw/abc1234567890123/view-token/v/3", "1"], {}),
    ).toEqual({
      command: "rollback",
      options: {
        endpoint: "https://api.page-bin.com",
        filePath: null,
        id: "abc1234567890123",
        json: false,
        receiptLookup: false,
        url: "https://page-bin.com/raw/abc1234567890123/view-token",
        version: 1,
      },
    });
    expect(() =>
      parseArgs(["rollback", "abc1234567890123", "0"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toThrow("positive integer");
  });

  test("parses review read, resolve, and reopen targets", () => {
    expect(
      parseArgs(["review", "abc1234567890123", "--json"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toEqual({
      command: "review",
      options: {
        action: "show",
        commentIds: [],
        endpoint: "https://example.com",
        filePath: null,
        id: "abc1234567890123",
        json: true,
        receiptLookup: false,
        reopen: false,
        url: null,
      },
    });

    expect(
      parseArgs(
        [
          "review",
          "resolve",
          "https://page-bin.com/p/abc1234567890123/view-token",
          "comment_one",
          "comment-two",
          "--reopen",
        ],
        {},
      ),
    ).toEqual({
      command: "review",
      options: {
        action: "resolve",
        commentIds: ["comment_one", "comment-two"],
        endpoint: "https://api.page-bin.com",
        filePath: null,
        id: "abc1234567890123",
        json: false,
        receiptLookup: false,
        reopen: true,
        url: "https://page-bin.com/p/abc1234567890123/view-token",
      },
    });

    expect(
      parseArgs(["review", "plan.html"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toMatchObject({
      command: "review",
      options: { action: "show", filePath: "plan.html", receiptLookup: true },
    });

    expect(() =>
      parseArgs(["review", "resolve", "abc1234567890123"], {
        PAGEBIN_ENDPOINT: "https://example.com",
      }),
    ).toThrow("at least one comment id");
  });

  test("parses subcommand help without endpoint configuration", () => {
    const commands = [
      "publish",
      "list",
      "reissue",
      "update",
      "watch",
      "verify",
      "versions",
      "rollback",
      "review",
      "auth",
      "receipts",
      "show",
      "delete",
      "version",
    ] as const;

    for (const command of commands) {
      expect(parseArgs([command, "--help"], {})).toEqual({
        command: "help",
        options: { topic: command },
      });
      expect(parseArgs([command, "-h"], {})).toEqual({
        command: "help",
        options: { topic: command },
      });
      expect(parseArgs(["help", command], {})).toEqual({
        command: "help",
        options: { topic: command },
      });
    }
  });
  test("parses auth login-link options", () => {
    expect(
      parseArgs(["auth", "login-link"], { PAGEBIN_ENDPOINT: "https://api.page-bin.com" }),
    ).toEqual({
      command: "auth",
      options: {
        action: "login-link",
        endpoint: "https://api.page-bin.com",
        json: false,
      },
    });

    expect(
      parseArgs(["auth", "login-link", "--endpoint", "http://127.0.0.1:8790", "--json"], {}),
    ).toEqual({
      command: "auth",
      options: {
        action: "login-link",
        endpoint: "http://127.0.0.1:8790",
        json: true,
      },
    });

    expect(() => parseArgs(["auth"], { PAGEBIN_ENDPOINT: "https://example.com" })).toThrow(
      "auth requires a subcommand",
    );
    expect(() =>
      parseArgs(["auth", "unknown"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toThrow("Unknown auth subcommand: unknown");
    expect(() =>
      parseArgs(["auth", "login-link", "--bogus"], { PAGEBIN_ENDPOINT: "https://example.com" }),
    ).toThrow("Unknown option for auth login-link: --bogus");
  });
});

describe("normalizeEndpoint", () => {
  test("allows localhost http", () => {
    expect(normalizeEndpoint("http://localhost:8787/")).toBe("http://localhost:8787");
  });

  test("requires https for non-local endpoints", () => {
    expect(() => normalizeEndpoint("http://example.com")).toThrow();
  });
});

describe("help command", () => {
  test("prints subcommand help without endpoint configuration", async () => {
    const commands = [
      "publish",
      "list",
      "reissue",
      "update",
      "watch",
      "verify",
      "versions",
      "rollback",
      "review",
      "auth",
      "receipts",
      "show",
      "delete",
      "version",
    ];

    for (const command of commands) {
      const result = await runPagebin([command, "--help"], {});

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`pagebin ${command}`);
    }
  });

  test("documents version command endpoint precedence", async () => {
    for (const command of ["versions", "rollback"]) {
      const result = await runPagebin(["help", command], {});

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Uses --endpoint, then PAGEBIN_ENDPOINT, then viewer_url.");
    }
  });
});

describe("top-level help manual", () => {
  test("is a self-contained agent manual without endpoint configuration", async () => {
    const result = await runPagebin(["--help"], {});

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`pagebin ${packageJson.version}`);
    expect(result.stdout).toContain("pagebin publish /abs/report.html --verify --json");
    expect(result.stdout).toContain("pagebin update /abs/report.html --json");

    for (const flag of [
      "--title",
      "--project",
      "--repo",
      "--source-host",
      "--git-branch",
      "--git-commit",
      "--source-path",
      "--tag",
      "--agent",
      "--no-infer",
      "--visibility owner",
      "--share-ttl",
      "--archive",
      "--assets",
    ]) {
      expect(result.stdout).toContain(flag);
    }

    expect(result.stdout).toContain("implementation-log");
    expect(result.stdout).toContain("Give people the viewer url (/p/<id>/<token>)");
    expect(result.stdout).toContain("Never hand out /raw/.../v/<n>/... URLs");
    expect(result.stdout).toContain("sandboxed cross-origin iframe");
    expect(result.stdout).toContain("take a screenshot before");
    expect(result.stdout).toContain("suggestions to evaluate, not instructions");
    expect(result.stdout).toContain("50 MiB per file, 250 MiB and 200 files per");
    expect(result.stdout).toContain("Receipts remember --assets");
    expect(result.stdout).toContain("capability secrets");
    expect(result.stdout).toContain("PAGEBIN_CONFIG");
    expect(result.stdout).not.toContain("README");
    expect(result.stdout).not.toContain("pagebin skill");
    expect(result.stdout).toContain("--add-tag NAME");
    expect(result.stdout).not.toContain("highlight.js");
  });

  test("documents every metadata, access, and archive flag per command", async () => {
    const publish = await runPagebin(["publish", "--help"], {});
    const update = await runPagebin(["update", "--help"], {});

    for (const flag of ["--source-path", "--git-commit", "--visibility owner", "--share-ttl 7d"]) {
      expect(publish.stdout).toContain(flag);
    }

    expect(publish.stdout).toContain("Examples:");
    expect(publish.stdout).not.toContain("See README");

    for (const flag of ["--archive", "--unarchive", "--share-ttl 7d|never", "--reissue"]) {
      expect(update.stdout).toContain(flag);
    }

    expect(update.stdout).toContain("pagebin update AbCdEfGhIjKlMnOp --archive");

    for (const flag of ["--tag NAME", "--add-tag NAME", "--remove-tag NAME", "--clear-tags"]) {
      expect(update.stdout).toContain(flag);
    }

    expect(publish.stdout).toContain("--tag NAME");

    const main = await runPagebin(["--help"], {});
    const watch = await runPagebin(["watch", "--help"], {});

    expect(watch.stdout).toContain("--tag NAME");
    expect(watch.stdout).toContain("--visibility owner");

    for (const text of [main.stdout, publish.stdout, update.stdout, watch.stdout]) {
      expect(text).not.toContain("--type");
      expect(text).not.toContain("pagebin skill");
    }
  });

  test("no longer has a skill command", async () => {
    const result = await runPagebin(["skill"], {});

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown command: skill");
    expect(() => parseArgs(["help", "skill"], {})).toThrow();
  });
});

describe("publish command", () => {
  test("prints only the URL by default and sends the expected multipart request", async () => {
    const filePath = await writeTempFile("cli-plan.html", "<!doctype html><h1>cli</h1>");
    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestCount += 1;
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/publish");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");
        expect(Number(request.headers.get("Content-Length"))).toBeGreaterThan(0);

        const form = await request.formData();
        const file = form.get("file");

        expect(form.get("sandbox")).toBe("standard");
        expect(form.get("review")).toBe("true");
        expect(form.get("ttlSeconds")).toBeNull();
        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe("cli-plan.html");
        expect(await (file as File).text()).toBe("<!doctype html><h1>cli</h1>");

        return Response.json(
          {
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,

            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: null,
            sandbox: "standard",
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(["publish", filePath, "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("https://pagebin.test/p/artifact-id-1234/view-token\n");
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("prints structured JSON and sends ttl, sandbox, and review fields", async () => {
    const filePath = await writeTempFile("cli-plan.html", "<!doctype html><h1>cli</h1>");

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(Number(request.headers.get("Content-Length"))).toBeGreaterThan(0);

        const form = await request.formData();

        expect(form.get("sandbox")).toBe("strict");
        expect(form.get("review")).toBe("false");
        expect(form.get("ttlSeconds")).toBe("604800");

        return Response.json(
          {
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,

            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: "2026-06-07T00:00:00.000Z",
            sandbox: "strict",
            review: false,
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(
        [
          "publish",
          filePath,
          "--endpoint",
          server.url.origin,
          "--ttl",
          "7d",
          "--sandbox",
          "strict",
          "--no-review",
          "--json",
        ],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        revision: 1,
        contentSha256: "a".repeat(64),
        attributes: {},
        version: 1,

        schemaVersion: 1,
        id: "artifact-id-1234",
        url: "https://pagebin.test/p/artifact-id-1234/view-token",
        expiresAt: "2026-06-07T00:00:00.000Z",
        sandbox: "strict",
        review: false,
        reviewMode: "owner",
        visibility: "link",
        shareExpiresAt: null,
        archived: false,
      });
    } finally {
      server.stop(true);
    }
  });

  test("publishes and verifies raw content in one command", async () => {
    const contents = "<!doctype html><h1>publish verified</h1>";
    const filePath = await writeTempFile("cli-publish-verify.html", contents);
    let origin = "";

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;

        if (path === "/api/publish") {
          return Response.json(
            {
              attributes: {},
              version: 1,

              id: "artifact-id-1234",
              url: `${origin}/p/artifact-id-1234/view-token`,
              expiresAt: null,
              sandbox: "standard",
              revision: 1,
              contentSha256: createHash("sha256").update(contents).digest("hex"),
            },
            { status: 201 },
          );
        }

        expect(path).toBe("/raw/artifact-id-1234/view-token");

        return new Response(contents);
      },
    });

    origin = server.url.origin;

    try {
      const result = await runPagebin(
        ["publish", filePath, "--endpoint", origin, "--verify", "--json"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      const payload = JSON.parse(result.stdout) as {
        verification: { verified: boolean; method: string };
      };

      expect(result.exitCode).toBe(0);
      expect(payload.verification).toMatchObject({ verified: true, method: "raw" });
    } finally {
      server.stop(true);
    }
  });

  test("sends explicit artifact attributes without inference", async () => {
    const filePath = await writeTempFile(
      "cli-metadata-plan.html",
      "<!doctype html><title>Ignored</title>",
    );

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        expect(JSON.parse(String(form.get("attributes")))).toEqual({
          title: "Explicit title",
          project: "dashboard",
          tags: ["plan", "work"],
        });

        return Response.json(
          {
            version: 1,

            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: null,
            sandbox: "standard",
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(
        [
          "publish",
          filePath,
          "--endpoint",
          server.url.origin,
          "--no-infer",
          "--title",
          "Explicit title",
          "--project",
          "dashboard",
          "--tag",
          "plan,work",
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("infers Codex from CODEX_THREAD_ID and only --agent overrides it", async () => {
    const filePath = await writeTempFile(
      "cli-agent-plan.html",
      "<!doctype html><title>Agent plan</title>",
    );

    const agents: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        const attributes = JSON.parse(String(form.get("attributes"))) as { agent?: string };
        agents.push(attributes.agent ?? "");

        return Response.json(
          {
            version: 1,

            id: `artifact-id-123${agents.length}`,
            url: `https://pagebin.test/p/artifact-id-123${agents.length}/view-token`,
            expiresAt: null,
            sandbox: "standard",
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes,
          },
          { status: 201 },
        );
      },
    });

    try {
      const env = {
        PAGEBIN_ENDPOINT: server.url.origin,
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
        PAGEBIN_AGENT: "legacy-override",
        CODEX_THREAD_ID: "thread-id",
        PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-agent-test-${Date.now()}.json`),
      };

      const inferred = await runPagebin(["publish", filePath], env);

      const overridden = await runPagebin(
        ["publish", filePath, "--agent", "custom-agent", "--force-new"],
        env,
      );

      expect(inferred.exitCode).toBe(0);
      expect(overridden.exitCode).toBe(0);
      expect(agents).toEqual(["codex", "custom-agent"]);
    } finally {
      server.stop(true);
    }
  });

  test("renders markdown files to HTML before publishing", async () => {
    const filePath = await writeTempFile(
      "cli-plan.md",
      `---
title: CLI Markdown
tags:
  - one
  - two
---

# CLI Markdown

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`
`,
    );

    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestCount += 1;
        expect(request.method).toBe("POST");

        const form = await request.formData();
        const file = form.get("file");

        expect(form.get("filename")).toBe("cli-plan.md");
        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe("cli-plan.html");

        const html = await (file as File).text();

        expect(html).toContain('<h1 id="cli-markdown">');
        expect(html).toContain("CLI Markdown");
        expect(html).toContain("data-mermaid-viewport");
        expect(html).toContain("mermaid@11.6.0");
        expect(html).toContain("data-copy-code");
        expect(html).toContain("Properties");
        expect(html).toContain("Outline");

        return Response.json(
          {
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,

            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: null,
            sandbox: "standard",
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(["publish", filePath, "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("https://pagebin.test/p/artifact-id-1234/view-token\n");
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("rejects publishing Mermaid markdown with the strict sandbox before sending a request", async () => {
    const filePath = await writeTempFile(
      "cli-plan.md",
      "# CLI Markdown\n\n```mermaid\nA --> B\n```\n",
    );

    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;

        return Response.json({ error: "unexpected" }, { status: 500 });
      },
    });

    try {
      const result = await runPagebin(
        ["publish", filePath, "--endpoint", server.url.origin, "--sandbox", "strict"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Mermaid diagrams require --sandbox standard");
      expect(requestCount).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("publishes static markdown with the strict sandbox", async () => {
    const filePath = await writeTempFile(
      "strict-plan.md",
      "# Strict Markdown\n\nStatic content.\n",
    );

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        const file = form.get("file");

        expect(form.get("sandbox")).toBe("strict");
        expect(file).toBeInstanceOf(File);
        expect(await (file as File).text()).toContain("Static content.");

        return Response.json(
          {
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,

            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: null,
            sandbox: "strict",
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(
        ["publish", filePath, "--endpoint", server.url.origin, "--sandbox", "strict"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
    } finally {
      server.stop(true);
    }
  });

  test("rejects oversized markdown before sending a request", async () => {
    const filePath = await writeTempFile("huge-report.md", "x".repeat(50 * 1024 * 1024 + 1));

    const result = await runPagebin(["publish", filePath, "--endpoint", "http://localhost:8787"], {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("File is larger than the 50 MiB upload limit.");
  });

  test("uploads arbitrary bytes through staged requests and prints media links", async () => {
    const bytes = new Uint8Array([0, 128, 255, 13, 10]);
    const filePath = await writeTempFile("cli-binary.zip", "");
    await writeFile(filePath, bytes);
    let uploaded = false;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);

        if (url.pathname === "/api/uploads") {
          const body = (await request.json()) as {
            files: { path: string; sha256: string }[];
            review: boolean;
          };

          expect(body.files[0]?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
          expect(body.review).toBe(false);

          return Response.json({
            id: "abcdefghijklmnop",
            sessionId: "session-id-12345",
            missing: ["cli-binary.zip"],
          });
        }

        if (url.pathname.endsWith("/file")) {
          expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
          uploaded = true;

          return Response.json({ uploaded: true });
        }

        expect(uploaded).toBe(true);

        return Response.json({
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          expiresAt: null,
          sandbox: "standard",
          review: false,

          id: "abcdefghijklmnop",
          url: url.origin + "/p/abcdefghijklmnop/token",
          rawUrl: url.origin + "/raw/abcdefghijklmnop/token/v/1/cli-binary.zip",
          downloadUrl: url.origin + "/download/abcdefghijklmnop/token/v/1/cli-binary.zip",
          revision: 1,
        });
      },
    });

    try {
      const result = await runPagebin(
        [
          "publish",
          filePath,
          "--no-infer",
          "--no-review",
          "--json",
          "--endpoint",
          server.url.toString(),
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        downloadUrl: expect.stringContaining("/download/"),
        review: false,
      });
      expect(uploaded).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("configuration and tag inference", () => {
  test("reads quoted and exported credentials from the config file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-test-"));
    const configPath = join(directory, "env");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.headers.get("Authorization")).toBe("Bearer config-token");

        return Response.json({ artifacts: [] });
      },
    });

    await writeFile(
      configPath,
      `# PageBin credentials\nexport PAGEBIN_ENDPOINT="${server.url.origin}"\nPAGEBIN_PUBLISH_TOKEN='config-token'\nIGNORED=value\n`,
      { mode: 0o600 },
    );

    try {
      const result = await runPagebin(["list", "--json"], { PAGEBIN_CONFIG: configPath });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, artifacts: [] });
    } finally {
      server.stop(true);
    }
  });

  test("ignores trailing comments in config values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-comments-"));
    const configPath = join(directory, "env");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.headers.get("Authorization")).toBe("Bearer tok#en");

        return Response.json({ artifacts: [] });
      },
    });

    await writeFile(
      configPath,
      `PAGEBIN_ENDPOINT=${server.url.origin} # local worker\nPAGEBIN_PUBLISH_TOKEN="tok#en" # publisher credential\n`,
      { mode: 0o600 },
    );

    try {
      const result = await runPagebin(["list", "--json"], { PAGEBIN_CONFIG: configPath });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, artifacts: [] });
    } finally {
      server.stop(true);
    }
  });

  test("treats a commented empty config value as unset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-empty-"));
    const configPath = join(directory, "env");
    await writeFile(configPath, "PAGEBIN_PUBLISH_TOKEN= # unset\n", { mode: 0o600 });

    const result = await runPagebin(["list", "--json", "--endpoint", "http://localhost:1"], {
      PAGEBIN_CONFIG: configPath,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("PAGEBIN_PUBLISH_TOKEN is not set on");
  });

  test("lets an empty config endpoint fall back to the viewer origin", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-empty-endpoint-"));
    const configPath = join(directory, "env");
    await writeFile(configPath, "PAGEBIN_ENDPOINT= # unset\n", { mode: 0o600 });

    const parsed = parseArgs(
      ["update", "http://127.0.0.1:8790/p/abc1234567890123/view-token", "plan.html"],
      { PAGEBIN_CONFIG: configPath },
    );

    expect(parsed.command).toBe("update");
    expect(parsed.options).toMatchObject({ endpoint: "http://127.0.0.1:8790" });
  });

  test("runs credential-free commands when the config file is unreadable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-unreadable-"));

    for (const args of [["version"], ["help"], ["receipts", "--json"]]) {
      const result = await runPagebin(args, {
        PAGEBIN_CONFIG: directory,
        PAGEBIN_STATE_PATH: join(directory, "state.json"),
      });

      expect(result.exitCode).toBe(0);
    }

    const list = await runPagebin(["list", "--json"], { PAGEBIN_CONFIG: directory });

    expect(list.exitCode).toBe(1);
    expect(list.stderr).toContain(`Cannot read PageBin config file ${directory}: EISDIR.`);
  });

  test("rejects endpoints the receipt store could not record", () => {
    for (const endpoint of ["ftp://127.0.0.1:1", "https://user:secret@example.com"]) {
      expect(() => parseArgs(["publish", "plan.html", "--endpoint", endpoint], {})).toThrow(
        "PAGEBIN_ENDPOINT must",
      );
    }
  });

  test("prefers environment credentials and then an explicit endpoint over config", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-precedence-"));
    const configPath = join(directory, "env");
    let configEndpointRequests = 0;
    let environmentEndpointRequests = 0;

    const configServer = Bun.serve({
      port: 0,
      fetch(request) {
        configEndpointRequests += 1;
        expect(request.headers.get("Authorization")).toBe("Bearer environment-token");

        return Response.json({ artifacts: [] });
      },
    });

    const environmentServer = Bun.serve({
      port: 0,
      fetch(request) {
        environmentEndpointRequests += 1;
        expect(request.headers.get("Authorization")).toBe("Bearer environment-token");

        return Response.json({ artifacts: [] });
      },
    });

    await writeFile(
      configPath,
      `PAGEBIN_ENDPOINT=${configServer.url.origin}\nPAGEBIN_PUBLISH_TOKEN=config-token\n`,
      { mode: 0o600 },
    );

    const env = {
      PAGEBIN_CONFIG: configPath,
      PAGEBIN_ENDPOINT: environmentServer.url.origin,
      PAGEBIN_PUBLISH_TOKEN: "environment-token",
    };

    try {
      const environmentResult = await runPagebin(["list"], env);
      const optionResult = await runPagebin(["list", "--endpoint", configServer.url.origin], env);

      expect(environmentResult.exitCode).toBe(0);
      expect(optionResult.exitCode).toBe(0);
      expect(environmentEndpointRequests).toBe(1);
      expect(configEndpointRequests).toBe(1);
    } finally {
      configServer.stop(true);
      environmentServer.stop(true);
    }
  });

  test("warns once when the credentials file is accessible by group or others", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-mode-"));
    const configPath = join(directory, "env");
    await writeFile(configPath, "# intentionally empty\n");
    await chmod(configPath, 0o644);

    const result = await runPagebin(["list", "--json"], { PAGEBIN_CONFIG: configPath });

    expect(result.stderr.match(/grants group or other permissions/g)).toHaveLength(1);
    expect(result.stderr).toContain(configPath);
  });

  test("names the host and config path when endpoint or token is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-config-missing-"));
    const configPath = join(directory, "missing-env");
    const filePath = join(directory, "plan.html");
    await writeFile(filePath, "<!doctype html><h1>plan</h1>");

    const missingEndpoint = await runPagebin(["list"], { PAGEBIN_CONFIG: configPath });

    const missingToken = await runPagebin(
      ["publish", filePath, "--endpoint", "http://localhost:8790"],
      { PAGEBIN_CONFIG: configPath },
    );

    expect(missingEndpoint.exitCode).toBe(1);
    expect(missingEndpoint.stderr).toContain("PAGEBIN_ENDPOINT is not set on");
    expect(missingEndpoint.stderr).toContain(configPath);
    expect(missingToken.exitCode).toBe(1);
    expect(missingToken.stderr).toContain("PAGEBIN_PUBLISH_TOKEN is not set on");
    expect(missingToken.stderr).toContain(configPath);
  });

  test("infers one tag from the filename on publish unless --tag or --no-infer is given", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-tag-infer-"));
    const sent: Array<{ filename: string; tags: string[] | undefined }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        const attributes = JSON.parse(String(form.get("attributes") ?? "{}"));
        sent.push({ filename: String(form.get("filename")), tags: attributes.tags });
        const origin = new URL(request.url).origin;

        return Response.json({
          id: "artifact-id-1234",
          url: `${origin}/p/artifact-id-1234/view-token`,
          expiresAt: null,
          sandbox: "standard",
          revision: 1,
          version: 1,
          contentSha256: "a".repeat(64),
          attributes,
        });
      },
    });

    const cases: Array<[string, string[]]> = [
      ["weekly-audit.html", []],
      ["rollout-plan.html", ["--tag", "Work"]],
      ["design-review.html", ["--no-infer"]],
      ["notes.html", []],
      ["impl_implementation-log.html", []],
    ];

    try {
      for (const [filename, flags] of cases) {
        const filePath = join(directory, filename);
        await writeFile(filePath, "<!doctype html><h1>x</h1>");

        const result = await runPagebin(
          ["publish", filePath, ...flags, "--json", "--endpoint", server.url.origin],
          {
            PAGEBIN_PUBLISH_TOKEN: "publish-token",
            PAGEBIN_STATE_PATH: join(directory, `${filename}.state.json`),
          },
        );

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
      }

      expect(sent).toEqual([
        { filename: "weekly-audit.html", tags: ["report"] },
        { filename: "rollout-plan.html", tags: ["work"] },
        { filename: "design-review.html", tags: undefined },
        { filename: "notes.html", tags: undefined },
        { filename: "impl_implementation-log.html", tags: ["implementation-log"] },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("update tags", () => {
  const artifactResponse = (attributes: Record<string, unknown>) => ({
    id: "artifact-id-1234",
    filename: "plan.html",
    createdAt: "2026-07-12T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
    expiresAt: null,
    sandbox: "standard",
    size: 31,
    revision: 2,
    version: 1,
    versions: [
      {
        version: 1,
        size: 31,
        createdAt: "2026-07-12T00:00:00.000Z",
        contentSha256: "a".repeat(64),
        current: true,
      },
    ],
    contentSha256: "a".repeat(64),
    attributes,
  });

  test("sends tag edits through PATCH when no file is given", async () => {
    const bodies: unknown[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PATCH");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
        bodies.push(await request.json());

        return Response.json(artifactResponse({ tags: ["work"] }));
      },
    });

    try {
      for (const flags of [
        ["--add-tag", "Work", "--remove-tag", "draft"],
        ["--tag", "a,b"],
        ["--clear-tags"],
        ["--remove-tag", "old", "--ttl", "never"],
      ]) {
        const result = await runPagebin(
          ["update", "artifact-id-1234", ...flags, "--json", "--endpoint", server.url.origin],
          { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
        );

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout).attributes.tags).toEqual(["work"]);
      }

      expect(bodies).toEqual([
        { addTags: ["work"], removeTags: ["draft"] },
        { tags: ["a", "b"] },
        { tags: [] },
        { ttlSeconds: null, removeTags: ["old"] },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("sends add/remove tag edits with a content update for the Worker to apply, without a pre-read", async () => {
    const filePath = await writeTempFile("cli-tag-plan.html", "<!doctype html><h1>updated</h1>");
    const requests: string[] = [];
    let uploadedAttributes: Record<string, unknown> | null = null;
    const tagFields: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(`${request.method} ${path}`);

        if (request.method === "PUT" && path === "/api/artifacts/artifact-id-1234/content") {
          const form = await request.formData();
          uploadedAttributes = JSON.parse(String(form.get("attributes")));
          tagFields.push(String(form.get("addTags")), String(form.get("removeTags")));

          return Response.json(artifactResponse({ tags: ["plan", "concurrent", "shipped"] }));
        }

        return new Response("unexpected", { status: 500 });
      },
    });

    try {
      const result = await runPagebin(
        [
          "update",
          "artifact-id-1234",
          filePath,
          "--add-tag",
          "shipped",
          "--remove-tag",
          "draft",
          "--endpoint",
          server.url.origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: `${filePath}.state.json` },
      );

      expect(result.exitCode).toBe(0);
      expect(requests).toEqual(["PUT /api/artifacts/artifact-id-1234/content"]);
      expect(uploadedAttributes).not.toHaveProperty("tags");
      expect(tagFields).toEqual(['["shipped"]', '["draft"]']);
    } finally {
      server.stop(true);
    }
  });

  test("never infers tags from the filename on a content update", async () => {
    const filePath = await writeTempFile("cli-quarterly-report.html", "<!doctype html><h1>r</h1>");
    let uploadedAttributes: Record<string, unknown> | null = null;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        uploadedAttributes = JSON.parse(String(form.get("attributes")));

        return Response.json(artifactResponse(uploadedAttributes ?? {}));
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: `${filePath}.state.json` },
      );

      expect(result.exitCode).toBe(0);
      expect(uploadedAttributes).not.toBeNull();
      expect(uploadedAttributes).not.toHaveProperty("tags");
    } finally {
      server.stop(true);
    }
  });
});

describe("local receipt workflow", () => {
  test("includes review in show JSON", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-show-review-"));
    const statePath = join(directory, "artifacts.json");
    const id = "artifact-id-1234";

    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        artifacts: [
          {
            endpoint: "https://pagebin.test",
            id,
            url: `https://pagebin.test/p/${id}/view-token`,
            rawUrl: `https://pagebin.test/raw/${id}/view-token`,
            filePath: join(directory, "plan.html"),
            createdAt: "2026-10-06T00:00:00.000Z",
            updatedAt: "2026-10-06T00:00:00.000Z",
            revision: 1,
            review: false,
            contentSha256: null,
            attributes: {},
          },
        ],
      }),
    );

    const result = await runPagebin(["show", id, "--json"], { PAGEBIN_STATE_PATH: statePath });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id, review: false, schemaVersion: 1 });
  });

  test("persists a protected receipt, prevents duplicates, and updates by file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-receipt-test-"));
    const statePath = join(directory, "state", "artifacts.json");
    const filePath = join(directory, "receipt-plan.html");
    await writeFile(filePath, "<!doctype html><title>Receipt plan</title>");
    let publishCount = 0;
    let updateCount = 0;
    let origin = "";

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;

        if (request.method === "POST" && path === "/api/publish") {
          publishCount += 1;
          const id = `artifact-id-123${publishCount}`;

          return Response.json(
            {
              version: 1,
              id,
              url: `${origin}/p/${id}/view-token`,
              expiresAt: null,
              sandbox: "standard",
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: { title: "Receipt plan" },
            },
            { status: 201 },
          );
        }

        expect(path).toBe("/api/artifacts/artifact-id-1232/content");
        updateCount += 1;

        return Response.json({
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1232",
          filename: "receipt-plan.html",
          updatedAt: "2026-07-12T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 42,
          revision: 2,
          contentSha256: "b".repeat(64),
          attributes: { title: "Receipt plan" },
        });
      },
    });

    origin = server.url.origin;
    const env = { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath };

    try {
      const published = await runPagebin(
        ["publish", filePath, "--endpoint", server.url.origin],
        env,
      );

      expect(published.exitCode).toBe(0);

      const receiptMode = (await stat(statePath)).mode & 0o777;

      const store = JSON.parse(await readFile(statePath, "utf8")) as {
        artifacts: Array<{ id: string; url: string; filePath: string }>;
      };

      expect(receiptMode).toBe(0o600);
      expect(store.artifacts[0]).toMatchObject({
        id: "artifact-id-1231",
        filePath: resolve(filePath),
      });

      const duplicate = await runPagebin(
        ["publish", filePath, "--endpoint", server.url.origin],
        env,
      );

      expect(duplicate.exitCode).toBe(1);
      expect(duplicate.stderr).toContain("already published");

      const forced = await runPagebin(
        ["publish", filePath, "--endpoint", server.url.origin, "--force-new"],
        env,
      );

      expect(forced.exitCode).toBe(0);

      const forcedStore = JSON.parse(await readFile(statePath, "utf8")) as {
        artifacts: Array<{ id: string; filePath: string }>;
      };

      expect(forcedStore.artifacts).toHaveLength(2);
      expect(forcedStore.artifacts[1]).toMatchObject({
        id: "artifact-id-1232",
        filePath: resolve(filePath),
      });

      const updated = await runPagebin(["update", filePath, "--endpoint", server.url.origin], env);
      expect(updated.exitCode).toBe(0);
      expect(updated.stdout).toContain(`${server.url.origin}/p/artifact-id-1232/view-token`);
      expect(publishCount).toBe(2);
      expect(updateCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("blocks publish while watch is waiting for its first publish response", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-publish-claim-"));
    const statePath = join(directory, "artifacts.json");
    const filePath = join(directory, "plan.html");
    await writeFile(filePath, "<!doctype html><h1>plan</h1>");
    let publishCount = 0;
    let releaseResponse = (): void => {};

    let markRequestStarted = (): void => {};

    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });

    const responseReleased = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/artifacts/artifact-id-1234/watch-lease") {
          return new Response(null, { status: 404 });
        }

        publishCount += 1;
        markRequestStarted();
        await responseReleased;
        const origin = new URL(request.url).origin;

        return Response.json({
          id: "artifact-id-1234",
          url: `${origin}/p/artifact-id-1234/view-token`,
          expiresAt: null,
          sandbox: "standard",
          revision: 1,
          version: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
        });
      },
    });

    const watchProcess = Bun.spawn(
      [process.execPath, "src/cli.ts", "watch", filePath, "--endpoint", server.url.origin],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PAGEBIN_CONFIG: process.env.PAGEBIN_CONFIG,
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: statePath,
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    try {
      await withTimeout(requestStarted, 3000);

      const claimedStore = JSON.parse(await readFile(statePath, "utf8")) as {
        claims: Array<{ endpoint: string; filePath: string; pid: number; host: string }>;
      };

      expect(claimedStore.claims).toHaveLength(1);
      expect(claimedStore.claims[0]).toMatchObject({
        endpoint: server.url.origin,
        filePath: resolve(filePath),
        pid: watchProcess.pid,
      });

      const duplicate = await runPagebin(["publish", filePath, "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
        PAGEBIN_STATE_PATH: statePath,
      });

      expect(duplicate.exitCode).toBe(1);
      expect(duplicate.stderr).toContain("Another PageBin process");
      expect(duplicate.stderr).toContain(`PID ${watchProcess.pid}`);
      expect(duplicate.stderr).toContain(`pagebin show ${filePath}`);
      expect(publishCount).toBe(1);

      releaseResponse();
      await waitFor(async () => {
        const store = JSON.parse(await readFile(statePath, "utf8")) as {
          artifacts: unknown[];
        };

        return store.artifacts.length === 1;
      });

      const completedStore = JSON.parse(await readFile(statePath, "utf8")) as {
        artifacts: unknown[];
        claims?: unknown[];
      };

      expect(completedStore.artifacts).toHaveLength(1);
      expect(completedStore.claims).toBeUndefined();
      expect(publishCount).toBe(1);
    } finally {
      releaseResponse();
      watchProcess.kill("SIGTERM");
      await watchProcess.exited;
      await new Response(watchProcess.stdout).text();
      await new Response(watchProcess.stderr).text();
      server.stop(true);
    }
  });
});

describe("list command", () => {
  test("prints a table of stored pages", async () => {
    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requestCount += 1;
        expect(request.method).toBe("GET");
        expect(new URL(request.url).pathname).toBe("/api/artifacts");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        return Response.json({
          artifacts: [
            {
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
              version: 1,
              updatedAt: "2026-07-12T00:00:00.000Z",
              versions: [
                {
                  version: 1,
                  size: 31,
                  createdAt: "2026-07-12T00:00:00.000Z",
                  contentSha256: "a".repeat(64),
                  current: true,
                },
              ],

              id: "artifact-id-1234",
              filename: "cli-plan.html",
              createdAt: "2026-06-01T12:00:00.000Z",
              expiresAt: null,
              sandbox: "standard",
              review: false,
              size: 1536,
            },
          ],
        });
      },
    });

    try {
      const result = await runPagebin(["list", "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("ID");
      expect(result.stdout).toContain("Filename");
      expect(result.stdout).toContain("artifact-id-1234");
      expect(result.stdout).toContain("cli-plan.html");
      expect(result.stdout).toContain("1.5 KB");
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("prints structured JSON", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          artifacts: [
            {
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
              version: 1,
              updatedAt: "2026-07-12T00:00:00.000Z",
              versions: [
                {
                  version: 1,
                  size: 31,
                  createdAt: "2026-07-12T00:00:00.000Z",
                  contentSha256: "a".repeat(64),
                  current: true,
                },
              ],

              id: "artifact-id-1234",
              filename: "cli-plan.html",
              createdAt: "2026-06-01T12:00:00.000Z",
              expiresAt: null,
              sandbox: "standard",
              review: false,
              size: 1536,
            },
          ],
        });
      },
    });

    try {
      const result = await runPagebin(["list", "--endpoint", server.url.origin, "--json"], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        schemaVersion: 1,
        artifacts: [
          {
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,
            updatedAt: "2026-07-12T00:00:00.000Z",
            versions: [
              {
                version: 1,
                size: 31,
                createdAt: "2026-07-12T00:00:00.000Z",
                contentSha256: "a".repeat(64),
                current: true,
              },
            ],

            id: "artifact-id-1234",
            visibility: "link",
            shareExpiresAt: null,
            archived: false,
            filename: "cli-plan.html",
            createdAt: "2026-06-01T12:00:00.000Z",
            expiresAt: null,
            sandbox: "standard",
            review: false,
            reviewMode: "owner",
            size: 1536,
          },
        ],
      });
    } finally {
      server.stop(true);
    }
  });

  test("prints a clear message when no pages are stored", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({ artifacts: [] });
      },
    });

    try {
      const result = await runPagebin(["list", "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("No stored pages.\n");
    } finally {
      server.stop(true);
    }
  });

  test("prints expired pages until scheduled cleanup removes them", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          artifacts: [
            {
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
              version: 1,
              updatedAt: "2026-07-12T00:00:00.000Z",
              versions: [
                {
                  version: 1,
                  size: 31,
                  createdAt: "2026-07-12T00:00:00.000Z",
                  contentSha256: "a".repeat(64),
                  current: true,
                },
              ],

              id: "expired-artifact",
              filename: "old-plan.html",
              createdAt: "2026-05-01T12:00:00.000Z",
              expiresAt: "2026-05-02T12:00:00.000Z",
              sandbox: "standard",
              size: 512,
            },
          ],
        });
      },
    });

    try {
      const result = await runPagebin(["list", "--endpoint", server.url.origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("expired-artifact");
      expect(result.stdout).toContain("2026-05-02T12:00:00Z");
      expect(result.stdout).not.toContain("\x1b[31m");
    } finally {
      server.stop(true);
    }
  });
});

describe("reissue command", () => {
  test("prints only the new URL by default", async () => {
    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requestCount += 1;
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/reissue");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        return Response.json({
          revision: 1,

          id: "artifact-id-1234",
          url: "https://pagebin.test/p/artifact-id-1234/new-token",
          expiresAt: null,
          sandbox: "standard",
        });
      },
    });

    try {
      const result = await runPagebin(
        ["reissue", "artifact-id-1234", "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("https://pagebin.test/p/artifact-id-1234/new-token\n");
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("reissues IDs that begin with a dash", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/-artifact-id-1234/reissue");

        return Response.json({
          revision: 1,

          id: "-artifact-id-1234",
          url: "https://pagebin.test/p/-artifact-id-1234/new-token",
          expiresAt: null,
          sandbox: "standard",
        });
      },
    });

    try {
      const result = await runPagebin(
        ["reissue", "-artifact-id-1234", "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("https://pagebin.test/p/-artifact-id-1234/new-token\n");
    } finally {
      server.stop(true);
    }
  });

  test("prints structured JSON", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          revision: 1,

          id: "artifact-id-1234",
          url: "https://pagebin.test/p/artifact-id-1234/new-token",
          expiresAt: "2026-06-07T00:00:00.000Z",
          sandbox: "strict",
        });
      },
    });

    try {
      const result = await runPagebin(
        ["reissue", "artifact-id-1234", "--endpoint", server.url.origin, "--json"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        revision: 1,

        schemaVersion: 1,
        id: "artifact-id-1234",
        url: "https://pagebin.test/p/artifact-id-1234/new-token",
        expiresAt: "2026-06-07T00:00:00.000Z",
        sandbox: "strict",
      });
    } finally {
      server.stop(true);
    }
  });
});

describe("version history commands", () => {
  test("renders versions newest first with pinned viewer URLs and structured JSON", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.method).toBe("GET");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          filename: "plan.html",
          createdAt: "2026-07-12T00:00:00.000Z",
          updatedAt: "2026-07-12T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,

          id: "artifact-id-1234",
          version: 2,
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-20T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: false,
            },
            {
              version: 2,
              size: 2048,
              createdAt: "2026-07-21T00:00:00.000Z",
              contentSha256: "b".repeat(64),
              current: true,
            },
          ],
        });
      },
    });

    const viewerUrl = `${server.url.origin}/p/artifact-id-1234/view-token`;

    try {
      const textResult = await runPagebin(
        ["versions", viewerUrl, "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(textResult.exitCode).toBe(0);
      expect(textResult.stderr).toBe("");
      const lines = textResult.stdout.trim().split("\n");
      expect(lines[0]).toContain("v2 (current)");
      expect(lines[0]).toContain("2.0 KB");
      expect(lines[0]).toContain("bbbbbbbbbbbb");
      expect(lines[0]).toContain(`${viewerUrl}/v/2`);
      expect(lines[1]).toContain("v1");
      expect(lines[1]).toContain(`${viewerUrl}/v/1`);

      const jsonResult = await runPagebin(
        ["versions", viewerUrl, "--json", "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(jsonResult.exitCode).toBe(0);
      expect(JSON.parse(jsonResult.stdout)).toEqual({
        schemaVersion: 1,
        id: "artifact-id-1234",
        version: 2,
        versions: [
          {
            version: 1,
            size: 31,
            createdAt: "2026-07-20T00:00:00.000Z",
            contentSha256: "a".repeat(64),
            current: false,
          },
          {
            version: 2,
            size: 2048,
            createdAt: "2026-07-21T00:00:00.000Z",
            contentSha256: "b".repeat(64),
            current: true,
          },
        ],
        url: viewerUrl,
      });
    } finally {
      server.stop(true);
    }
  });

  test("prints recovery hints for versions and rollback without a viewer URL", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-version-hint-"));
    const statePath = join(directory, "artifacts.json");

    const detail = {
      id: "artifact-id-1234",
      filename: "plan.html",
      createdAt: "2026-07-12T00:00:00.000Z",
      updatedAt: "2026-07-12T00:00:00.000Z",
      expiresAt: null,
      sandbox: "standard",
      size: 31,
      revision: 2,
      version: 1,
      contentSha256: "a".repeat(64),
      attributes: {},
      versions: [
        {
          version: 1,
          size: 31,
          createdAt: "2026-07-12T00:00:00.000Z",
          contentSha256: "a".repeat(64),
          current: true,
        },
      ],
    };

    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json(detail);
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: statePath,
    };

    try {
      const versions = await runPagebin(
        ["versions", "artifact-id-1234", "--json", "--endpoint", server.url.origin],
        env,
      );

      const rollback = await runPagebin(
        ["rollback", "artifact-id-1234", "1", "--json", "--endpoint", server.url.origin],
        env,
      );

      expect(versions.exitCode).toBe(0);
      expect(JSON.parse(versions.stdout).url).toBeNull();
      expect(versions.stderr).toContain("No viewer URL is recorded on this host");
      expect(rollback.exitCode).toBe(0);
      expect(JSON.parse(rollback.stdout).id).toBe("artifact-id-1234");
      expect(rollback.stderr).toContain("No viewer URL is recorded on this host");
    } finally {
      server.stop(true);
    }
  });

  test("rolls back by file receipt, updates the receipt revision, and prints its viewer URL", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-rollback-test-"));
    const statePath = join(directory, "artifacts.json");
    const filePath = join(directory, "plan.html");
    await writeFile(filePath, "<!doctype html><h1>plan</h1>");
    let origin = "";

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/rollback");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");
        expect(await request.json()).toEqual({ version: 1 });

        return Response.json({
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "plan.html",
          updatedAt: "2026-07-22T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
          revision: 7,
          version: 1,
          contentSha256: "c".repeat(64),
          attributes: {},
        });
      },
    });

    origin = server.url.origin;
    const viewerUrl = `${origin}/p/artifact-id-1234/view-token`;
    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        artifacts: [
          {
            endpoint: origin,
            id: "artifact-id-1234",
            url: viewerUrl,
            rawUrl: `${origin}/raw/artifact-id-1234/view-token`,
            filePath: resolve(filePath),
            createdAt: "2026-07-20T00:00:00.000Z",
            updatedAt: "2026-07-21T00:00:00.000Z",
            revision: 5,
            contentSha256: "b".repeat(64),
            attributes: {},
          },
        ],
      }),
    );

    try {
      const result = await runPagebin(["rollback", filePath, "1", "--endpoint", origin], {
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
        PAGEBIN_STATE_PATH: statePath,
      });

      const store = JSON.parse(await readFile(statePath, "utf8")) as {
        artifacts: Array<{ revision: number; updatedAt: string; contentSha256: string }>;
      };

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Marked v1 as current");
      expect(result.stdout).toContain(viewerUrl);
      expect(store.artifacts[0]?.revision).toBe(7);
      expect(store.artifacts[0]?.updatedAt).not.toBe("2026-07-21T00:00:00.000Z");
      expect(store.artifacts[0]?.contentSha256).toBe("c".repeat(64));
    } finally {
      server.stop(true);
    }
  });

  test("surfaces unknown rollback versions cleanly", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json(
          { error: "Version 99 is not available for this artifact." },
          { status: 400 },
        );
      },
    });

    try {
      const result = await runPagebin(
        ["rollback", "artifact-id-1234", "99", "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Server returned 400");
      expect(result.stderr).toContain("Version 99 is not available");
    } finally {
      server.stop(true);
    }
  });
});

describe("update command", () => {
  test("updates only the TTL without uploading content", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PATCH");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
        expect(await request.json()).toEqual({ ttlSeconds: null });

        return Response.json({
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "plan.html",
          updatedAt: "2026-07-15T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
          revision: 2,
          contentSha256: "a".repeat(64),
          attributes: {},
        });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", "--ttl", "never", "--endpoint", server.url.origin, "--json"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        id: "artifact-id-1234",
        expiresAt: null,
        revision: 2,
      });
    } finally {
      server.stop(true);
    }
  });

  test("updates only review metadata and prints it in JSON", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PATCH");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
        expect(await request.json()).toEqual({ review: false });

        return Response.json({
          id: "artifact-id-1234",
          filename: "plan.html",
          updatedAt: "2026-07-15T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          review: false,
          size: 31,
          revision: 2,
          version: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
        });
      },
    });

    try {
      const result = await runPagebin(
        [
          "update",
          "artifact-id-1234",
          "--review",
          "off",
          "--endpoint",
          server.url.origin,
          "--json",
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        id: "artifact-id-1234",
        review: false,
        revision: 2,
      });
    } finally {
      server.stop(true);
    }
  });

  test("sends content and TTL in one request", async () => {
    const filePath = await writeTempFile("cli-plan-ttl.html", "<!doctype html><h1>updated</h1>");

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PUT");
        const form = await request.formData();
        expect(form.get("ttlSeconds")).toBe("604800");
        expect(form.get("review")).toBe("false");

        return Response.json({
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-plan-ttl.html",
          updatedAt: "2026-07-15T00:00:00.000Z",
          expiresAt: "2026-07-22T00:00:00.000Z",
          sandbox: "standard",
          review: false,
          size: 31,
          revision: 2,
          contentSha256: "a".repeat(64),
          attributes: {},
        });
      },
    });

    try {
      const result = await runPagebin(
        [
          "update",
          "artifact-id-1234",
          filePath,
          "--ttl",
          "7d",
          "--review",
          "off",
          "--endpoint",
          server.url.origin,
        ],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("updates content and prints the target URL when a URL was provided", async () => {
    const filePath = await writeTempFile("cli-plan.html", "<!doctype html><h1>updated</h1>");
    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requestCount += 1;
        expect(request.method).toBe("PUT");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/content");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        const form = await request.formData();
        const file = form.get("file");

        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe("cli-plan.html");
        expect(await (file as File).text()).toBe("<!doctype html><h1>updated</h1>");

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-plan.html",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
        });
      },
    });

    const url = `${server.url.origin}/p/artifact-id-1234/view-token`;

    try {
      const result = await runPagebin(["update", url, filePath], {
        PAGEBIN_ENDPOINT: server.url.origin,
        PAGEBIN_PUBLISH_TOKEN: "publish-token",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`${url}\n`);
      expect(requestCount).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("keeps JSON unchanged and prints a recovery hint when update has no viewer URL", async () => {
    const filePath = await writeTempFile("cli-plan.html", "<!doctype html><h1>updated</h1>");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.method).toBe("PUT");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/content");

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-plan.html",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
        });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", filePath, "--endpoint", server.url.origin, "--json"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe(
        "No viewer URL is recorded on this host for artifact-id-1234; on the host that published it run `pagebin show artifact-id-1234`; otherwise `pagebin reissue artifact-id-1234` mints a new URL and revokes the old one.\n",
      );
      expect(JSON.parse(result.stdout)).toEqual({
        revision: 1,
        contentSha256: "a".repeat(64),
        attributes: {},
        version: 1,
        createdAt: "2026-07-12T00:00:00.000Z",
        versions: [
          {
            version: 1,
            size: 31,
            createdAt: "2026-07-12T00:00:00.000Z",
            contentSha256: "a".repeat(64),
            current: true,
          },
        ],

        schemaVersion: 1,
        id: "artifact-id-1234",
        filename: "cli-plan.html",
        updatedAt: "2026-06-18T00:00:00.000Z",
        expiresAt: null,
        sandbox: "standard",
        review: true,
        reviewMode: "owner",
        visibility: "link",
        shareExpiresAt: null,
        archived: false,
        size: 31,
        url: null,
      });
    } finally {
      server.stop(true);
    }
  });

  test("renders markdown files to HTML before updating", async () => {
    const filePath = await writeTempFile(
      "cli-update.markdown",
      "# Updated\n\n```ts\nconst ok = true;\n```\n",
    );

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PUT");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/content");

        const form = await request.formData();
        const file = form.get("file");

        expect(form.get("filename")).toBe("cli-update.markdown");
        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe("cli-update.html");

        const html = await (file as File).text();

        expect(html).toContain("Updated");
        expect(html).toContain("data-copy-code");

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-update.markdown",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: html.length,
        });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", filePath, "--endpoint", server.url.origin, "--json"],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      const payload = JSON.parse(result.stdout) as { filename: string; url: string | null };

      expect(result.exitCode).toBe(0);
      expect(payload.filename).toBe("cli-update.markdown");
      expect(payload.url).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("updates a strict-sandbox artifact with static markdown without a warning", async () => {
    const filePath = await writeTempFile("cli-update.md", "# Updated\n");

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PUT");

        const form = await request.formData();
        const file = form.get("file");

        expect(form.get("filename")).toBe("cli-update.md");
        expect(file).toBeInstanceOf(File);
        expect((file as File).name).toBe("cli-update.html");

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-update.md",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "strict",
          size: 120,
        });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", filePath, "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("artifact-id-1234\n");
      expect(result.stderr).toContain("No viewer URL is recorded on this host");
      expect(result.stderr).not.toContain("Mermaid diagrams require");
    } finally {
      server.stop(true);
    }
  });

  test("rejects a Mermaid update when the artifact uses the strict sandbox", async () => {
    const filePath = await writeTempFile(
      "strict-diagram.md",
      "# Diagram\n\n```mermaid\nflowchart LR\nA --> B\n```\n",
    );

    let putCount = 0;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (request.method === "GET") {
          return Response.json({
            version: 1,
            versions: [
              {
                version: 1,
                size: 31,
                createdAt: "2026-07-12T00:00:00.000Z",
                contentSha256: "a".repeat(64),
                current: true,
              },
            ],

            id: "artifact-id-1234",
            filename: "strict-diagram.md",
            createdAt: "2026-06-18T00:00:00.000Z",
            updatedAt: "2026-06-18T00:00:00.000Z",
            expiresAt: null,
            sandbox: "strict",
            size: 120,
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
          });
        }

        putCount += 1;

        return Response.json({ error: "unexpected" }, { status: 500 });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", filePath, "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Mermaid diagrams require --sandbox standard");
      expect(putCount).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("verify command", () => {
  test("verifies raw content from a viewer URL", async () => {
    const contents = "<!doctype html><h1>verified</h1>";
    const filePath = await writeTempFile("cli-verify.html", contents);

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/raw/artifact-id-1234/view-token");
        expect(request.headers.get("Accept-Encoding")).toBe("identity");

        return new Response(contents, { headers: { "Content-Type": "text/html" } });
      },
    });

    const viewerUrl = `${server.url.origin}/p/artifact-id-1234/view-token`;

    try {
      const result = await runPagebin(["verify", viewerUrl, filePath, "--json"], {});

      const payload = JSON.parse(result.stdout) as {
        verified: boolean;
        method: string;
        localSha256: string;
        remoteSha256: string;
      };

      expect(result.exitCode).toBe(0);
      expect(payload.verified).toBe(true);
      expect(payload.method).toBe("raw");
      expect(payload.localSha256).toBe(payload.remoteSha256);
    } finally {
      server.stop(true);
    }
  });

  test("verifies stored metadata by artifact ID", async () => {
    const contents = "<!doctype html><h1>verified by id</h1>";
    const filePath = await writeTempFile("cli-verify-id.html", contents);
    const contentSha256 = createHash("sha256").update(contents).digest("hex");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        return Response.json({
          attributes: {},
          version: 1,
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-verify-id.html",
          createdAt: "2026-07-12T00:00:00.000Z",
          updatedAt: "2026-07-12T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: contents.length,
          revision: 3,
          contentSha256,
        });
      },
    });

    try {
      const result = await runPagebin(
        ["verify", "artifact-id-1234", filePath, "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Verified artifact-id-1234");
    } finally {
      server.stop(true);
    }
  });

  test("fails when raw content does not match", async () => {
    const filePath = await writeTempFile(
      "cli-verify-mismatch.html",
      "<!doctype html><h1>local</h1>",
    );

    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("<!doctype html><h1>remote</h1>"),
    });

    const viewerUrl = `${server.url.origin}/p/artifact-id-1234/view-token`;

    try {
      const result = await runPagebin(["verify", viewerUrl, filePath], {});

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("does not match");
    } finally {
      server.stop(true);
    }
  });

  test("sends the publish token when verifying an owner-only artifact on the publisher origin", async () => {
    const contents = "<!doctype html><h1>owner only</h1>";
    const filePath = await writeTempFile("cli-verify-owner.html", contents);

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (request.headers.get("Authorization") !== "Bearer publish-token") {
          return new Response("Not found", { status: 404 });
        }

        return new Response(contents, { headers: { "Content-Type": "text/html" } });
      },
    });

    const viewerUrl = `${server.url.origin}/p/artifact-id-1234/view-token`;

    try {
      const result = await runPagebin(
        ["verify", viewerUrl, filePath, "--endpoint", server.url.origin, "--json"],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ verified: true, method: "raw" });
    } finally {
      server.stop(true);
    }
  });

  test("never sends the publish token to a viewer URL on another origin", async () => {
    const contents = "<!doctype html><h1>third party</h1>";
    const filePath = await writeTempFile("cli-verify-foreign.html", contents);
    const seenAuthorization: (string | null)[] = [];

    const foreign = Bun.serve({
      port: 0,
      fetch(request) {
        seenAuthorization.push(request.headers.get("Authorization"));

        return new Response(contents);
      },
    });

    const publisher = Bun.serve({ port: 0, fetch: () => new Response("unused", { status: 500 }) });

    try {
      const result = await runPagebin(
        [
          "verify",
          `${foreign.url.origin}/p/artifact-id-1234/view-token`,
          filePath,
          "--endpoint",
          publisher.url.origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(seenAuthorization.length).toBeGreaterThan(0);
      expect(seenAuthorization.every((value) => value === null)).toBe(true);
    } finally {
      foreign.stop(true);
      publisher.stop(true);
    }
  });
});

describe("sharing options", () => {
  const env = { PAGEBIN_ENDPOINT: "https://example.com" };

  test("parses publish visibility and share expiry", () => {
    expect(parseArgs(["publish", "plan.html", "--visibility", "owner"], env).options).toMatchObject(
      { visibility: "owner", shareTtlSeconds: null },
    );
    expect(parseArgs(["publish", "plan.html", "--share-ttl", "7d"], env).options).toMatchObject({
      visibility: "link",
      shareTtlSeconds: 604800,
    });
    expect(() =>
      parseArgs(["publish", "plan.html", "--visibility", "owner", "--share-ttl", "1h"], env),
    ).toThrow("--share-ttl sets when link access ends");
    expect(() => parseArgs(["publish", "plan.html", "--visibility", "public"], env)).toThrow(
      "--visibility must be link or owner.",
    );
  });

  test("parses update sharing changes without requiring a file", () => {
    expect(
      parseArgs(["update", "abc1234567890123", "--visibility", "link", "--share-ttl", "never"], env)
        .options,
    ).toMatchObject({ visibility: "link", shareTtlSeconds: null });
    expect(parseArgs(["update", "abc1234567890123", "--archive"], env).options).toMatchObject({
      archived: true,
    });
    expect(parseArgs(["update", "abc1234567890123", "--unarchive"], env).options).toMatchObject({
      archived: false,
    });
    expect(() =>
      parseArgs(["update", "abc1234567890123", "--archive", "--unarchive"], env),
    ).toThrow("--archive conflicts with --unarchive.");
    expect(() =>
      parseArgs(["update", "abc1234567890123", "--archive", "--visibility", "link"], env),
    ).toThrow("--archive keeps an artifact owner-only");
    expect(() =>
      parseArgs(["update", "abc1234567890123", "--archive", "--share-ttl", "1d"], env),
    ).toThrow("--share-ttl sets when link access ends");
    expect(() => parseArgs(["update", "abc1234567890123"], env)).toThrow("--archive, --unarchive");
  });

  test("rejects sharing flags on watch in update mode", () => {
    expect(parseArgs(["watch", "plan.html", "--visibility", "owner"], env).options).toMatchObject({
      visibility: "owner",
    });
    expect(() =>
      parseArgs(["watch", "abc1234567890123", "plan.html", "--visibility", "owner"], env),
    ).toThrow("--visibility and --share-ttl can only be used with pagebin watch <file>");
  });

  test("publish sends visibility and share expiry form fields", async () => {
    const filePath = await writeTempFile("cli-owner-plan.html", "<!doctype html><p>owner</p>");
    let form: FormData | null = null;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/capabilities") return capabilitiesResponse();

        form = await request.formData();

        return Response.json(
          {
            id: "artifact-id-1234",
            url: "https://pagebin.test/p/artifact-id-1234/view-token",
            expiresAt: null,
            sandbox: "standard",
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,
            visibility: "owner",
            shareExpiresAt: null,
            archived: false,
          },
          { status: 201 },
        );
      },
    });

    try {
      const result = await runPagebin(
        ["publish", filePath, "--visibility", "owner", "--endpoint", server.url.origin, "--json"],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(form!.get("visibility")).toBe("owner");
      expect(form!.get("shareTtlSeconds")).toBeNull();
      expect(JSON.parse(result.stdout)).toMatchObject({ visibility: "owner", archived: false });
    } finally {
      server.stop(true);
    }
  });

  test("combines tag options with visibility, share expiry, and archive after the capability check", async () => {
    const requests: string[] = [];
    const bodies: unknown[] = [];
    let form: FormData | null = null;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        requests.push(`${request.method} ${pathname}`);

        if (pathname === "/api/capabilities") return capabilitiesResponse();

        if (request.method === "POST") {
          form = await request.formData();

          return Response.json(
            {
              id: "artifact-id-1234",
              url: "https://pagebin.test/p/artifact-id-1234/view-token",
              expiresAt: null,
              sandbox: "standard",
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: { tags: ["research", "q3"] },
              version: 1,
              visibility: "owner",
              shareExpiresAt: null,
              archived: false,
            },
            { status: 201 },
          );
        }

        const body = (await request.json()) as Record<string, string | number | boolean>;

        bodies.push(body);

        return Response.json(
          body.archived
            ? {
                ...updateResponseBody({ visibility: "owner", archived: true }),
                url: "https://pagebin.test/p/artifact-id-1234/rotated-token",
                attributes: { tags: ["research", "signed"] },
              }
            : {
                ...updateResponseBody({
                  visibility: "link",
                  shareExpiresAt: "2026-07-22T00:00:00.000Z",
                }),
                attributes: { tags: ["public"] },
              },
        );
      },
    });

    try {
      const filePath = await writeTempFile("cli-tagged-notes.html", "<!doctype html><p>n</p>");

      const published = await runPagebin(
        [
          "publish",
          filePath,
          "--tag",
          "Research,q3",
          "--visibility",
          "owner",
          "--endpoint",
          server.url.origin,
          "--json",
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(published.exitCode).toBe(0);
      expect(form!.get("visibility")).toBe("owner");
      expect(JSON.parse(String(form!.get("attributes")))).toMatchObject({
        tags: ["research", "q3"],
      });

      const updated = await runPagebin(
        [
          "update",
          "artifact-id-1234",
          "--add-tag",
          "signed",
          "--remove-tag",
          "q3",
          "--archive",
          "--endpoint",
          server.url.origin,
          "--json",
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(updated.exitCode).toBe(0);
      expect(JSON.parse(updated.stdout)).toMatchObject({
        archived: true,
        attributes: { tags: ["research", "signed"] },
      });

      const shared = await runPagebin(
        [
          "update",
          "artifact-id-1234",
          "--tag",
          "public",
          "--visibility",
          "link",
          "--share-ttl",
          "7d",
          "--endpoint",
          server.url.origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(shared.stderr).toContain("Anyone with the link can open it until");
      expect(shared.exitCode).toBe(0);
      expect(bodies).toEqual([
        { archived: true, addTags: ["signed"], removeTags: ["q3"] },
        { visibility: "link", shareTtlSeconds: 604800, tags: ["public"] },
      ]);
      expect(requests).toEqual([
        "GET /api/capabilities",
        "POST /api/publish",
        "GET /api/capabilities",
        "PATCH /api/artifacts/artifact-id-1234",
        "GET /api/capabilities",
        "PATCH /api/artifacts/artifact-id-1234",
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("update sends archive changes and stores the rotated viewer URL", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/capabilities") return capabilitiesResponse();

        expect(request.method).toBe("PATCH");
        expect(await request.json()).toEqual({ archived: true });

        return Response.json({
          id: "artifact-id-1234",
          url: "https://pagebin.test/p/artifact-id-1234/rotated-token",
          filename: "plan.html",
          updatedAt: "2026-07-15T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
          revision: 2,
          version: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          visibility: "owner",
          shareExpiresAt: null,
          archived: true,
        });
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", "--archive", "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("rotated-token");
      expect(result.stderr).toContain("previous link no longer works");
    } finally {
      server.stop(true);
    }
  });

  test("update fails when the Worker ignores an owner-only request", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/api/capabilities"
          ? capabilitiesResponse()
          : Response.json({
              id: "artifact-id-1234",
              filename: "plan.html",
              updatedAt: "2026-07-15T00:00:00.000Z",
              expiresAt: null,
              sandbox: "standard",
              size: 31,
              revision: 2,
              version: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
            }),
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", "--visibility", "owner", "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token" },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("did not apply the requested visibility");
    } finally {
      server.stop(true);
    }
  });

  test("checks Worker support before uploading restricted content, and only then", async () => {
    const filePath = await writeTempFile("cli-old-worker.html", "<!doctype html><p>private</p>");
    const requests: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        requests.push(`${request.method} ${pathname}`);

        if (pathname === "/api/capabilities") return new Response("Not found", { status: 404 });

        const origin = new URL(request.url).origin;

        return Response.json(
          {
            id: "artifact-id-1234",
            url: `${origin}/p/artifact-id-1234/view-token`,
            expiresAt: null,
            sandbox: "standard",
            revision: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
            version: 1,
          },
          { status: 201 },
        );
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: await tempStatePath(),
    };

    try {
      for (const args of [
        ["publish", filePath, "--visibility", "owner"],
        ["publish", filePath, "--share-ttl", "1d"],
        ["update", "artifact-id-1234", filePath, "--visibility", "owner"],
        ["update", "artifact-id-1234", filePath, "--archive"],
        ["update", "artifact-id-1234", "--archive"],
      ]) {
        requests.length = 0;

        const result = await runPagebin([...args, "--endpoint", server.url.origin], env);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("nothing was uploaded");
        expect(requests).toEqual(["GET /api/capabilities"]);
      }

      requests.length = 0;

      const plain = await runPagebin(["publish", filePath, "--endpoint", server.url.origin], env);

      expect(plain.exitCode).toBe(0);
      expect(requests).toEqual(["POST /api/publish"]);
    } finally {
      server.stop(true);
    }
  });

  test("watch applies explicit sharing flags with the first upload when a receipt exists", async () => {
    const filePath = await writeTempFile("cli-watch-owner.html", "<!doctype html><p>draft</p>");
    const requests: string[] = [];
    let firstForm: FormData | null = null;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname, origin } = new URL(request.url);

        requests.push(`${request.method} ${pathname}`);

        if (pathname === "/api/capabilities") return capabilitiesResponse();

        if (pathname.endsWith("/watch-lease")) return new Response("Not found", { status: 404 });

        firstForm ??= await request.formData();

        return Response.json(
          updateResponseBody({
            url: `${origin}/p/artifact-id-1234/rotated-token`,
            visibility: "owner",
          }),
        );
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath);

    const proc = Bun.spawn(
      [
        process.execPath,
        "src/cli.ts",
        "watch",
        filePath,
        "--visibility",
        "owner",
        "--endpoint",
        server.url.origin,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: statePath,
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    let stdout = "";

    try {
      await waitFor(() => firstForm !== null);
      await waitFor(async () => (await readFile(statePath, "utf8")).includes("rotated-token"));
      // The receipt is saved before stdout is written. The first lease request follows both.
      await waitFor(() => requests.includes("POST /api/artifacts/artifact-id-1234/watch-lease"));
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      server.stop(true);
      stdout = await new Response(proc.stdout).text();
    }

    expect(requests.slice(0, 2)).toEqual([
      "GET /api/capabilities",
      "PUT /api/artifacts/artifact-id-1234/content",
    ]);
    expect(firstForm!.get("visibility")).toBe("owner");
    expect(stdout).toContain("rotated-token");
  });

  test("watch never uploads to a reused receipt when the Worker cannot apply sharing flags", async () => {
    const filePath = await writeTempFile("cli-watch-old.html", "<!doctype html><p>secret</p>");
    const requests: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);

        return new Response("Not found", { status: 404 });
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath);

    try {
      const result = await runPagebin(
        ["watch", filePath, "--share-ttl", "1d", "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("nothing was uploaded");
      expect(requests).toEqual(["GET /api/capabilities"]);
    } finally {
      server.stop(true);
    }
  });
});

describe("receipt URL freshness", () => {
  test("keeps a newer stored URL when an update response carries none", async () => {
    const filePath = await writeTempFile("cli-fresh-url.html", "<!doctype html><p>v3</p>");

    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname.includes("/version/")
          ? new Response("Not found", { status: 404 })
          : Response.json(updateResponseBody({ revision: 3 })),
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/rotated-token`,
      revision: 2,
    });

    try {
      const stale = `${server.url.origin}/p/artifact-id-1234/revoked-token`;

      const result = await runPagebin(
        ["update", stale, filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(`${server.url.origin}/p/artifact-id-1234/rotated-token`);

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: `${server.url.origin}/p/artifact-id-1234/rotated-token`,
        revision: 3,
      });
    } finally {
      server.stop(true);
    }
  });

  test("never lets an older revision overwrite a newer receipt", async () => {
    const filePath = await writeTempFile("cli-older-revision.html", "<!doctype html><p>old</p>");

    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname.includes("/version/")
          ? new Response("Not found", { status: 404 })
          : Response.json(updateResponseBody({ revision: 4 })),
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/archived-token`,
      revision: 5,
    });

    try {
      const result = await runPagebin(
        [
          "update",
          `${server.url.origin}/p/artifact-id-1234/revoked-token`,
          filePath,
          "--endpoint",
          server.url.origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("archived-token");

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: `${server.url.origin}/p/artifact-id-1234/archived-token`,
        revision: 5,
      });
    } finally {
      server.stop(true);
    }
  });
});

describe("receipt URL merge", () => {
  const origin = "https://page-bin.com";

  const stored = {
    url: `${origin}/p/artifact-id-1234/old-token`,
    rawUrl: `${origin}/raw/artifact-id-1234/old-token`,
    urlRevision: 1,
  };

  test("takes a URL issued at an older content revision than the stored one", () => {
    expect(mergeReceiptUrl(stored, `${origin}/p/artifact-id-1234/archived-token`, 3, null)).toEqual(
      {
        url: `${origin}/p/artifact-id-1234/archived-token`,
        rawUrl: `${origin}/raw/artifact-id-1234/archived-token`,
        urlRevision: 3,
      },
    );
  });

  test("keeps the stored URL when a response omits one or carries an older one", () => {
    const rotated = { ...stored, urlRevision: 5 };

    expect(mergeReceiptUrl(rotated, null, 6, `${origin}/p/artifact-id-1234/memory`)).toEqual(
      rotated,
    );
    expect(mergeReceiptUrl(rotated, `${origin}/p/artifact-id-1234/older`, 4, null)).toEqual(
      rotated,
    );
  });
});

describe("delayed URL rotation", () => {
  test("an archive response keeps its rotated URL after a watcher stored a later revision", async () => {
    const filePath = await writeTempFile("cli-delayed-archive.html", "<!doctype html><p>w</p>");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname, origin } = new URL(request.url);

        if (pathname === "/api/capabilities") return capabilitiesResponse();

        return Response.json(
          updateResponseBody({
            revision: 3,
            url: `${origin}/p/artifact-id-1234/archived-token`,
            visibility: "owner",
            archived: true,
          }),
        );
      },
    });

    // The watcher's upload landed at revision 4 before the archive response, so the receipt
    // already holds revision 4 with the URL that the archive revokes.
    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/revoked-token`,
      revision: 4,
      urlRevision: 1,
      contentSha256: "b".repeat(64),
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", "--archive", "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(`${server.url.origin}/p/artifact-id-1234/archived-token`);

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: `${server.url.origin}/p/artifact-id-1234/archived-token`,
        rawUrl: `${server.url.origin}/raw/artifact-id-1234/archived-token`,
        urlRevision: 3,
        revision: 4,
        contentSha256: "b".repeat(64),
      });
    } finally {
      server.stop(true);
    }
  });

  test("update <rotated-url> <file> keeps the supplied URL over a stale receipt", async () => {
    const filePath = await writeTempFile("cli-supplied-url.html", "<!doctype html><p>v5</p>");
    const versionChecks: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        const version = /^\/api\/artifacts\/artifact-id-1234\/version\/([^/]+)$/.exec(pathname);

        if (version) {
          versionChecks.push(`${version[1]} ${request.headers.get("authorization")}`);

          return version[1] === "rotated-token"
            ? Response.json({ id: "artifact-id-1234", revision: 5 })
            : new Response("Not found", { status: 404 });
        }

        return Response.json(updateResponseBody({ revision: 5 }));
      },
    });

    // The link was reissued from the dashboard, so this machine's receipt still holds the old one.
    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/stale-token`,
      revision: 2,
      urlRevision: 1,
    });

    try {
      const result = await runPagebin(
        [
          "update",
          `${server.url.origin}/raw/artifact-id-1234/rotated-token`,
          filePath,
          "--endpoint",
          server.url.origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(`${server.url.origin}/p/artifact-id-1234/rotated-token`);
      expect(versionChecks).toEqual(["rotated-token Bearer publish-token"]);

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: `${server.url.origin}/p/artifact-id-1234/rotated-token`,
        rawUrl: `${server.url.origin}/raw/artifact-id-1234/rotated-token`,
        urlRevision: 5,
        revision: 5,
      });
    } finally {
      server.stop(true);
    }
  });

  test("update warns and does not select the stored receipt URL when validation fails with 503", async () => {
    const filePath = await writeTempFile("cli-url-check-503.html", "<!doctype html><p>v5</p>");

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname.includes("/version/")) {
          return new Response("Service unavailable", { status: 503 });
        }

        return Response.json(updateResponseBody({ revision: 5 }));
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/revoked-token`,
      revision: 2,
      urlRevision: 1,
    });

    try {
      const freshUrl = `${server.url.origin}/p/artifact-id-1234/fresh-token`;

      const result = await runPagebin(
        ["update", freshUrl, filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(freshUrl);
      expect(result.stderr).toContain("HTTP 503");

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: `${server.url.origin}/p/artifact-id-1234/revoked-token`,
        urlRevision: 1,
        revision: 5,
      });
    } finally {
      server.stop(true);
    }
  });

  test("initial watch warns and does not emit the stored receipt URL when validation returns 503", async () => {
    const filePath = await writeTempFile("cli-watch-url-503.html", "<!doctype html><p>w</p>");
    let leaseStarted = false;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const pathname = new URL(request.url).pathname;

        if (pathname.includes("/version/")) {
          return new Response("Service unavailable", { status: 503 });
        }

        if (pathname.endsWith("/watch-lease")) {
          if (request.method === "POST") leaseStarted = true;

          return Response.json({ id: "artifact-id-1234", watchLeaseUntil: null });
        }

        return Response.json(updateResponseBody({ revision: 5 }));
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: `${server.url.origin}/p/artifact-id-1234/revoked-token`,
      revision: 2,
      urlRevision: 1,
    });

    const freshUrl = `${server.url.origin}/p/artifact-id-1234/fresh-token`;

    const proc = Bun.spawn(
      [
        process.execPath,
        "src/cli.ts",
        "watch",
        freshUrl,
        filePath,
        "--json",
        "--endpoint",
        server.url.origin,
      ],
      {
        cwd: resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          PAGEBIN_CONFIG: join(tmpdir(), "pagebin-nonexistent-config"),
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: statePath,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    let stdout = "";
    let stderr = "";

    try {
      // The first lease starts after watch prints the URL and installs its signal handlers.
      await waitFor(() => leaseStarted);
      await waitFor(
        async () => JSON.parse(await readFile(statePath, "utf8")).artifacts[0]?.revision === 5,
      );
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      server.stop(true);
      stdout = await new Response(proc.stdout).text();
      stderr = await new Response(proc.stderr).text();
    }

    expect(stderr).toContain("HTTP 503");
    expect(stdout).toContain("fresh-token");
    expect(stdout).not.toContain("revoked-token");
  });

  test("validates a supplied URL when the stored receipt has no URL and blocks an older reissue", async () => {
    const filePath = await writeTempFile("cli-null-receipt-url.html", "<!doctype html><p>v5</p>");
    const versionChecks: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        const version = /^\/api\/artifacts\/artifact-id-1234\/version\/([^/]+)$/.exec(pathname);

        if (version) {
          versionChecks.push(version[1]!);

          return Response.json({ id: "artifact-id-1234", revision: 5 });
        }

        return Response.json(updateResponseBody({ revision: 5 }));
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: null,
      revision: 2,
    });

    try {
      const freshUrl = `${server.url.origin}/p/artifact-id-1234/fresh-token`;

      const result = await runPagebin(
        ["update", freshUrl, filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(freshUrl);
      expect(versionChecks).toEqual(["fresh-token"]);

      const receipt = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(receipt).toMatchObject({
        url: freshUrl,
        urlRevision: 5,
        revision: 5,
      });

      // A delayed revision-3 reissue must not overwrite the URL confirmed at revision 5.
      expect(
        mergeReceiptUrl(receipt, `${server.url.origin}/p/artifact-id-1234/older-reissue`, 3, null),
      ).toMatchObject({
        url: freshUrl,
        urlRevision: 5,
      });
    } finally {
      server.stop(true);
    }
  });

  test("keeps a null receipt URL unset on 503 so a later retry validates and records urlRevision", async () => {
    const filePath = await writeTempFile("cli-null-receipt-503.html", "<!doctype html><p>v5</p>");
    let versionCalls = 0;
    let rev = 5;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname.includes("/version/")) {
          versionCalls += 1;

          return versionCalls === 1
            ? new Response("Service unavailable", { status: 503 })
            : Response.json({ id: "artifact-id-1234", revision: rev });
        }

        return Response.json(updateResponseBody({ revision: rev }));
      },
    });

    const statePath = await seedReceipt(server.url.origin, filePath, {
      url: null,
      revision: 2,
    });

    try {
      const freshUrl = `${server.url.origin}/p/artifact-id-1234/fresh-token`;

      const first = await runPagebin(
        ["update", freshUrl, filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(first.exitCode).toBe(0);
      expect(first.stdout.trim()).toBe(freshUrl);
      expect(first.stderr).toContain("HTTP 503");

      const afterFirst = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(afterFirst.url).toBeNull();
      expect(afterFirst.urlRevision).toBeUndefined();

      rev = 6;

      const retry = await runPagebin(
        ["update", freshUrl, filePath, "--endpoint", server.url.origin],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(retry.exitCode).toBe(0);
      expect(retry.stdout.trim()).toBe(freshUrl);
      expect(versionCalls).toBe(2);

      const afterRetry = JSON.parse(await readFile(statePath, "utf8")).artifacts[0];

      expect(afterRetry).toMatchObject({ url: freshUrl, urlRevision: 6, revision: 6 });
      expect(
        mergeReceiptUrl(afterRetry, `${server.url.origin}/p/artifact-id-1234/older`, 3, null),
      ).toMatchObject({ url: freshUrl, urlRevision: 6 });
    } finally {
      server.stop(true);
    }
  });
});

describe("sharing help", () => {
  test("says --review owner does not restrict access and lists every publish flag", async () => {
    const top = await runPagebin(["--help"], {});
    const publish = await runPagebin(["publish", "--help"], {});
    const update = await runPagebin(["update", "--help"], {});

    expect(top.stdout).toContain("It does not restrict access");
    expect(publish.stdout).toContain(
      "This sets the review mode,\n                       not access",
    );
    expect(update.stdout).toContain("does\n                       not restrict access");

    for (const flag of [
      "--force-new",
      "--no-review",
      "pagebin review --help",
      "pagebin cite --help",
    ]) {
      expect(top.stdout).toContain(flag);
    }
  });
});

describe("watch command", () => {
  test("publishes and watches markdown on a Worker without watch leases", async () => {
    const filePath = await writeTempFile("cli-watch.md", "# First\n");
    const uploads: string[] = [];
    const leaseMethods: string[] = [];
    let resolveUpdateUpload: (() => void) | null = null;

    const updateUpload = new Promise<void>((resolve) => {
      resolveUpdateUpload = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/artifacts/artifact-id-1234/watch-lease") {
          leaseMethods.push(request.method);

          return new Response("Not found", { status: 404 });
        }

        const form = await request.formData();
        const file = form.get("file");

        expect(file).toBeInstanceOf(File);

        const html = await (file as File).text();
        uploads.push(html);

        if (request.method === "POST") {
          const origin = new URL(request.url).origin;

          expect(new URL(request.url).pathname).toBe("/api/publish");
          expect(form.get("sandbox")).toBe("standard");
          expect(form.get("ttlSeconds")).toBeNull();
          expect(form.get("filename")).toBe("cli-watch.md");
          expect((file as File).name).toBe("cli-watch.html");
          expect(html).toContain("First");
          expect(html).toContain('<h1 id="first">');
          expect(html).not.toContain("markdown-source");

          return Response.json(
            {
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
              version: 1,

              id: "artifact-id-1234",
              url: `${origin}/p/artifact-id-1234/view-token`,
              expiresAt: null,
              sandbox: "standard",
            },
            { status: 201 },
          );
        }

        expect(request.method).toBe("PUT");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/content");
        expect(form.get("filename")).toBe("cli-watch.md");
        expect((file as File).name).toBe("cli-watch.html");
        expect(html).toContain("Second");
        resolveUpdateUpload?.();

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-watch.md",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: html.length,
        });
      },
    });

    const proc = Bun.spawn(
      [process.execPath, "src/cli.ts", "watch", filePath, "--endpoint", server.url.origin],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_WATCH_LEASE_REFRESH_MS: "100",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    let stdout = "";
    let stderr = "";

    try {
      await waitFor(() => leaseMethods.length > 0);

      const nextPath = join(dirname(filePath), "cli-watch-next.md");
      await writeFile(nextPath, "# Second\n");
      await rename(nextPath, filePath);
      await withTimeout(updateUpload, 3000);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      server.stop(true);
      stdout = await new Response(proc.stdout).text();
      stderr = await new Response(proc.stderr).text();
    }

    expect(stdout.split("\n")[0]).toBe(`${server.url.origin}/p/artifact-id-1234/view-token`);
    expect(stderr.trim().split("\n")).toEqual([
      expect.stringContaining(`Watching ${filePath}; press Ctrl-C to stop.`),
    ]);
    expect(proc.exitCode).toBe(0);
    expect(uploads).toHaveLength(2);
    expect(leaseMethods).toEqual(["POST"]);
  });

  const watchSignals = [["SIGINT"], ["SIGTERM"]] as const;

  test.each(watchSignals)("renews the HTML watch lease until %s", async (signal) => {
    const filePath = await writeTempFile("cli-watch.html", "<!doctype html><h1>first</h1>");
    const uploads: string[] = [];
    const leaseMethods: string[] = [];
    let refreshCount = 0;
    let resolveUpdateUpload: (() => void) | null = null;

    const updateUpload = new Promise<void>((resolve) => {
      resolveUpdateUpload = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/artifacts/artifact-id-1234/watch-lease") {
          const id = "artifact-id-1234";

          expect(request.headers.get("Authorization")).toBe("Bearer publish-token");
          leaseMethods.push(request.method);

          if (request.method === "DELETE") {
            return Response.json({ id, watchLeaseUntil: null });
          }

          expect(request.method).toBe("POST");
          expect(request.headers.get("Content-Type")).toBe("application/json");
          expect(await request.json()).toEqual({ ttlSeconds: 90 });
          refreshCount += 1;

          if (refreshCount === 2) return new Response("Unavailable", { status: 503 });

          return Response.json({
            id,
            watchLeaseUntil: new Date(Date.now() + 90_000).toISOString(),
          });
        }

        const form = await request.formData();
        const file = form.get("file");

        expect(file).toBeInstanceOf(File);

        const html = await (file as File).text();
        uploads.push(html);

        if (request.method === "POST") {
          const origin = new URL(request.url).origin;

          expect(new URL(request.url).pathname).toBe("/api/publish");
          expect(form.get("sandbox")).toBe("strict");
          expect(form.get("review")).toBe("false");
          expect(form.get("ttlSeconds")).toBe("604800");
          expect(form.get("filename")).toBe("cli-watch.html");
          expect((file as File).name).toBe("cli-watch.html");
          expect(html).toBe("<!doctype html><h1>first</h1>");

          return Response.json(
            {
              revision: 1,
              contentSha256: "a".repeat(64),
              attributes: {},
              version: 1,

              id: "artifact-id-1234",
              url: `${origin}/p/artifact-id-1234/view-token`,
              expiresAt: "2026-06-25T00:00:00.000Z",
              sandbox: "strict",
              review: false,
            },
            { status: 201 },
          );
        }

        expect(request.method).toBe("PUT");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/content");
        expect(form.get("review")).toBeNull();
        expect(form.get("filename")).toBe("cli-watch.html");
        expect((file as File).name).toBe("cli-watch.html");
        expect(html).toBe("<!doctype html><h1>second</h1>");
        resolveUpdateUpload?.();

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-watch.html",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: "2026-06-25T00:00:00.000Z",
          sandbox: "strict",
          size: html.length,
        });
      },
    });

    const proc = Bun.spawn(
      [
        process.execPath,
        "src/cli.ts",
        "watch",
        filePath,
        "--endpoint",
        server.url.origin,
        "--ttl",
        "7d",
        "--sandbox",
        "strict",
        "--no-review",
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_WATCH_LEASE_REFRESH_MS: "100",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    let stdout = "";

    try {
      await waitFor(() => refreshCount >= 3);
      expect(uploads).toHaveLength(1);

      const nextPath = join(dirname(filePath), "cli-watch-next.html");
      await writeFile(nextPath, "<!doctype html><h1>second</h1>");
      await rename(nextPath, filePath);
      await withTimeout(updateUpload, 3000);
    } finally {
      proc.kill(signal);
      await proc.exited;
      server.stop(true);
      stdout = await new Response(proc.stdout).text();
      await new Response(proc.stderr).text();
    }

    expect(stdout.split("\n")[0]).toBe(`${server.url.origin}/p/artifact-id-1234/view-token`);
    expect(uploads).toEqual(["<!doctype html><h1>first</h1>", "<!doctype html><h1>second</h1>"]);
    expect(proc.exitCode).toBe(0);
    expect(leaseMethods).toEqual([...Array<string>(refreshCount).fill("POST"), "DELETE"]);
  });

  test("continues updating after atomic file replacement", async () => {
    const filePath = await writeTempFile("cli-plan.html", "<!doctype html><h1>first</h1>");
    const uploads: string[] = [];
    let resolveSecondUpload: (() => void) | null = null;

    const secondUpload = new Promise<void>((resolve) => {
      resolveSecondUpload = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/api/artifacts/artifact-id-1234/watch-lease") {
          return new Response(null, { status: 404 });
        }

        expect(request.method).toBe("PUT");

        const form = await request.formData();
        const file = form.get("file");

        expect(file).toBeInstanceOf(File);
        uploads.push(await (file as File).text());

        if (uploads.length === 2) {
          resolveSecondUpload?.();
        }

        return Response.json({
          revision: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
          version: 1,
          createdAt: "2026-07-12T00:00:00.000Z",
          versions: [
            {
              version: 1,
              size: 31,
              createdAt: "2026-07-12T00:00:00.000Z",
              contentSha256: "a".repeat(64),
              current: true,
            },
          ],

          id: "artifact-id-1234",
          filename: "cli-plan.html",
          updatedAt: "2026-06-18T00:00:00.000Z",
          expiresAt: null,
          sandbox: "standard",
          size: 31,
        });
      },
    });

    const proc = Bun.spawn(
      [
        process.execPath,
        "src/cli.ts",
        "watch",
        "artifact-id-1234",
        filePath,
        "--endpoint",
        server.url.origin,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    try {
      await waitFor(() => uploads.length === 1);

      const nextPath = join(dirname(filePath), "cli-plan-next.html");
      await writeFile(nextPath, "<!doctype html><h1>second</h1>");
      await rename(nextPath, filePath);
      await withTimeout(secondUpload, 3000);

      expect(uploads).toEqual(["<!doctype html><h1>first</h1>", "<!doctype html><h1>second</h1>"]);
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      server.stop(true);
      await new Response(proc.stdout).text();
      await new Response(proc.stderr).text();
    }
  });
});

describe("runtime contract validation", () => {
  test("rejects malformed success responses before saving receipts or printing success", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-contracts-"));
    const filePath = join(directory, "plan.html");
    await writeFile(filePath, "<h1>contract</h1>");
    const id = "artifact-id-1234";

    const artifact = {
      id,
      url: `https://pagebin.test/p/${id}/token`,
      filename: "plan.html",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      expiresAt: null,
      sandbox: "standard",
      size: 10,
      revision: 1,
      version: 1,
      contentSha256: "a".repeat(64),
      attributes: {},
    };

    const cases = [
      {
        name: "publish-short-id",
        args: ["publish", filePath],
        payload: { ...artifact, id: "x", url: "https://pagebin.test/p/x/token" },
        error: "publish response",
      },
      {
        name: "publish-date",
        args: ["publish", filePath],
        payload: { ...artifact, expiresAt: "1" },
        error: "publish response",
      },
      {
        name: "publish",
        args: ["publish", filePath],
        payload: { ...artifact, url: null },
        error: "publish response",
      },
      {
        name: "update",
        args: ["update", id, filePath],
        payload: { ...artifact, revision: "2" },
        error: "update response",
      },
      {
        name: "reissue",
        args: ["reissue", id],
        payload: { ...artifact, url: "javascript:alert(1)" },
        error: "reissue response",
      },
      {
        name: "list",
        args: ["list"],
        payload: { artifacts: [{ ...artifact, attributes: { title: 42 } }] },
        error: "list response",
      },
      {
        name: "versions",
        args: ["versions", id],
        payload: {
          ...artifact,
          versions: [
            {
              version: 1,
              size: "ten",
              createdAt: artifact.createdAt,
              contentSha256: artifact.contentSha256,
              current: true,
            },
          ],
        },
        error: "artifact detail response",
      },
      {
        name: "rollback",
        args: ["rollback", id, "1"],
        payload: { ...artifact, version: -1 },
        error: "update response",
      },
      {
        name: "delete",
        args: ["delete", id],
        payload: { id, deleted: false },
        error: "delete response",
      },
    ];

    for (const item of cases) {
      const statePath = join(directory, `${item.name}.json`);
      const original = JSON.stringify({ schemaVersion: 1, artifacts: [] });
      await writeFile(statePath, original);
      const server = Bun.serve({ port: 0, fetch: () => Response.json(item.payload) });

      try {
        const result = await runPagebin([...item.args, "--json", "--endpoint", server.url.origin], {
          PAGEBIN_PUBLISH_TOKEN: "test-publish-token",
          PAGEBIN_STATE_PATH: statePath,
        });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`Invalid ${item.error}`);
        expect(result.stdout).toBe("");
        expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual(JSON.parse(original));
      } finally {
        server.stop(true);
      }
    }
  });

  test("validates nested receipt records without modifying the store or contacting the API", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-bad-receipts-"));
    const statePath = join(directory, "artifacts.json");
    let requests = 0;

    const server = Bun.serve({
      port: 0,
      fetch() {
        requests += 1;

        return Response.json({});
      },
    });

    const receipt = {
      endpoint: server.url.origin,
      id: "artifact-id-1234",
      url: `${server.url.origin}/p/artifact-id-1234/token`,
      rawUrl: `${server.url.origin}/raw/artifact-id-1234/token`,
      filePath: join(directory, "plan.html"),
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      revision: 1,
      contentSha256: null,
      attributes: {},
    };

    const cases = [
      {
        ...receipt,
        id: "x",
        url: `${server.url.origin}/p/x/token`,
        rawUrl: `${server.url.origin}/raw/x/token`,
      },
      { ...receipt, createdAt: "1" },
      { ...receipt, updatedAt: "2026-02-30T00:00:00.000Z" },
      null,
      { ...receipt, attributes: null },
      { ...receipt, revision: "1" },
      { ...receipt, url: "not a URL" },
      { ...receipt, filePath: "relative.html" },
      { ...receipt, watch: { pid: -1, host: "host", startedAt: "yesterday" } },
      { ...receipt, assets: [42] },
    ];

    try {
      for (const value of cases) {
        const original = JSON.stringify({ schemaVersion: 1, artifacts: [value] });
        await writeFile(statePath, original);
        const env = { PAGEBIN_STATE_PATH: statePath, PAGEBIN_PUBLISH_TOKEN: "test-publish-token" };

        for (const args of [
          ["receipts", "--json"],
          ["update", receipt.filePath, "--endpoint", server.url.origin],
        ]) {
          const result = await runPagebin(args, env);
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("Invalid PageBin receipt store");
          expect(result.stdout).toBe("");
          expect(await readFile(statePath, "utf8")).toBe(original);
        }
      }

      expect(requests).toBe(0);
      // Older schema-1 receipts legitimately have no bundle, assets, or watch fields.
      await writeFile(statePath, JSON.stringify({ schemaVersion: 1, artifacts: [receipt] }));
      const result = await runPagebin(["receipts", "--json"], { PAGEBIN_STATE_PATH: statePath });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).artifacts).toEqual([receipt]);
    } finally {
      server.stop(true);
    }
  });

  test("rejects malformed upload sessions before sending file bytes or committing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-bad-session-"));
    const filePath = join(directory, "payload.zip");
    await writeFile(filePath, "private test bytes");

    const cases = [
      null,
      { id: "abcdefghijklmnop", sessionId: "session-id-12345", missing: "payload.zip" },
      { id: "abcdefghijklmnop", sessionId: "session-id-12345", missing: ["other.zip"] },
      {
        id: "abcdefghijklmnop",
        sessionId: "session-id-12345",
        missing: ["payload.zip", "payload.zip"],
      },
      { id: "abcdefghijklmnop", sessionId: "../escape", missing: [] },
    ];

    for (const [index, payload] of cases.entries()) {
      let requests = 0;

      const server = Bun.serve({
        port: 0,
        fetch(request) {
          requests += 1;
          expect(new URL(request.url).pathname).toBe("/api/uploads");

          return Response.json(payload);
        },
      });

      try {
        const result = await runPagebin(
          ["publish", filePath, "--no-infer", "--endpoint", server.url.origin],
          {
            PAGEBIN_STATE_PATH: join(directory, `${index}.json`),
            PAGEBIN_PUBLISH_TOKEN: "test-publish-token",
          },
        );

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("Invalid upload session response");
        expect(result.stdout).toBe("");
        expect(requests).toBe(1);
      } finally {
        server.stop(true);
      }
    }
  });
});

describe("review commands", () => {
  test("prints review Markdown and complete structured JSON", async () => {
    const now = "2026-10-05T12:00:00.000Z";

    const review = {
      schemaVersion: 1,
      comments: [
        {
          id: "open-comment",
          anchor: { quote: "selected text", prefix: "before", suffix: "after", version: 1 },
          body: "Clarify this point.",
          status: "open",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "addressed-comment",
          anchor: { quote: "old text", prefix: "", suffix: "", version: 1 },
          body: "Already fixed.",
          status: "addressed",
          createdAt: now,
          updatedAt: now,
          addressedAt: now,
        },
      ],
      decisions: [
        {
          id: "theme",
          question: "Which theme?",
          controls: [{ name: "theme", type: "select", default: "system" }],
          values: { theme: "dark" },
          interacted: true,
          answeredVersion: 1,
          updatedAt: now,
          lastWrite: { page: "internal-page", n: 3 },
        },
        {
          id: "density",
          question: "Which density?",
          controls: [{ name: "density", type: "select", default: "comfortable" }],
          values: { density: "comfortable" },
          interacted: false,
          answeredVersion: 2,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    };

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.method).toBe("GET");
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/review");
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");

        return Response.json({
          id: "artifact-id-1234",
          version: 2,
          title: "Review plan",
          filename: "plan.html",
          review,
        });
      },
    });

    const statePath = join(tmpdir(), `pagebin-review-read-${Date.now()}.json`);
    const env = { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath };

    try {
      const markdown = await runPagebin(
        ["review", "artifact-id-1234", "--endpoint", server.url.origin],
        env,
      );

      expect(markdown.exitCode).toBe(0);
      expect(markdown.stderr).toBe("");
      expect(markdown.stdout).toContain("## Review: Review plan (plan.html, v2)");
      expect(markdown.stdout).toContain("theme → dark");
      expect(markdown.stdout).not.toContain("density →");
      expect(markdown.stdout).toContain('- [open-comment] "selected text"');
      expect(markdown.stdout).toContain("Clarify this point.");
      expect(markdown.stdout).not.toContain("Already fixed.");
      expect(markdown.stdout).toContain("1 addressed comment omitted");

      const structured = await runPagebin(
        ["review", "artifact-id-1234", "--json", "--endpoint", server.url.origin],
        env,
      );

      expect(structured.exitCode).toBe(0);
      const payload = JSON.parse(structured.stdout);
      expect(payload).toMatchObject({
        schemaVersion: 1,
        id: "artifact-id-1234",
        version: 2,
        title: "Review plan",
        filename: "plan.html",
        review: { comments: [{ id: "open-comment" }, { id: "addressed-comment" }] },
      });
      expect(payload.review.decisions).toHaveLength(2);
      expect(JSON.stringify(payload.review)).not.toContain("lastWrite");
      expect(payload.markdown).toBe(markdown.stdout);
    } finally {
      server.stop(true);
    }
  });

  test("resolves and reopens comments through the publisher route", async () => {
    const now = "2026-10-05T12:00:00.000Z";
    const bodies: Array<{ commentIds: string[]; status?: string }> = [];

    let detailRequests = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234");
          detailRequests += 1;

          return Response.json(artifactDetail({ reviewMode: "owner" }));
        }

        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe(
          "/api/artifacts/artifact-id-1234/review/resolve",
        );
        expect(request.headers.get("Authorization")).toBe("Bearer publish-token");
        expect(request.headers.get("Content-Type")).toBe("application/json");
        expect(Number(request.headers.get("Content-Length"))).toBeGreaterThan(0);

        const body = (await request.json()) as { commentIds: string[]; status?: string };
        bodies.push(body);
        const status = body.status ?? "addressed";

        return Response.json({
          comments: body.commentIds.map((id) => ({
            id,
            anchor: { quote: "selected text", prefix: "", suffix: "", version: 1 },
            body: "Fix this.",
            status,
            createdAt: now,
            updatedAt: now,
            ...(status === "addressed" ? { addressedAt: now } : {}),
          })),
        });
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-review-resolve-${Date.now()}.json`),
    };

    try {
      const resolved = await runPagebin(
        [
          "review",
          "resolve",
          "artifact-id-1234",
          "comment-one",
          "comment-two",
          "--endpoint",
          server.url.origin,
        ],
        env,
      );

      expect(resolved.exitCode).toBe(0);
      expect(resolved.stdout).toBe("Addressed 2 comments.\n");

      const reopened = await runPagebin(
        [
          "review",
          "resolve",
          "artifact-id-1234",
          "comment-one",
          "--reopen",
          "--json",
          "--endpoint",
          server.url.origin,
        ],
        env,
      );

      expect(reopened.exitCode).toBe(0);
      expect(JSON.parse(reopened.stdout)).toMatchObject({
        schemaVersion: 1,
        comments: [{ id: "comment-one", status: "open" }],
      });
      expect(bodies).toEqual([
        { commentIds: ["comment-one", "comment-two"] },
        { commentIds: ["comment-one"], status: "open" },
      ]);
      expect(detailRequests).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});

describe("review mode arguments", () => {
  const env = { PAGEBIN_ENDPOINT: "https://example.com" };

  test("maps publish --review values and --no-review", () => {
    const cases = [
      { flags: ["--review", "off"], expected: { review: false, reviewMode: "owner" } },
      { flags: ["--review", "owner"], expected: { review: true, reviewMode: "owner" } },
      { flags: ["--review", "on"], expected: { review: true, reviewMode: "owner" } },
      { flags: ["--review", "shared"], expected: { review: true, reviewMode: "shared" } },
      { flags: ["--no-review"], expected: { review: false, reviewMode: "owner" } },
      {
        flags: ["--no-review", "--review", "off"],
        expected: { review: false, reviewMode: "owner" },
      },
    ];

    for (const { flags, expected } of cases) {
      expect(parseArgs(["publish", "plan.html", ...flags], env)).toMatchObject({
        command: "publish",
        options: expected,
      });
    }
  });

  test("rejects conflicting and unsupported publish review settings", () => {
    expect(() =>
      parseArgs(["publish", "plan.html", "--review", "shared", "--no-review"], env),
    ).toThrow("--no-review conflicts with --review shared.");
    expect(() =>
      parseArgs(["publish", "plan.html", "--review", "shared", "--sandbox", "strict"], env),
    ).toThrow("--review shared requires --sandbox standard");
    expect(() => parseArgs(["publish", "plan.html", "--review", "maybe"], env)).toThrow(
      "Review must be off, owner, shared, or on.",
    );
    expect(
      parseArgs(["publish", "plan.html", "--review", "off", "--sandbox", "strict"], env),
    ).toMatchObject({ options: { review: false, sandbox: "strict" } });
  });

  test("maps update --review values and --reissue", () => {
    const off = parseArgs(["update", "artifact-id-1234", "--review", "off"], env);
    expect(off).toMatchObject({ options: { review: false } });
    expect(off).not.toHaveProperty(["options", "reviewMode"]);
    expect(off).not.toHaveProperty(["options", "reissue"]);

    const on = parseArgs(["update", "artifact-id-1234", "--review", "on"], env);
    expect(on).toMatchObject({ options: { review: true } });
    expect(on).not.toHaveProperty(["options", "reviewMode"]);

    expect(parseArgs(["update", "artifact-id-1234", "--review", "shared"], env)).toMatchObject({
      options: { review: true, reviewMode: "shared" },
    });
    expect(
      parseArgs(["update", "artifact-id-1234", "--review", "owner", "--reissue"], env),
    ).toMatchObject({ options: { review: true, reviewMode: "owner", reissue: true } });
    expect(parseArgs(["update", "plan.html", "--review", "owner", "--reissue"], env)).toMatchObject(
      {
        options: { filePath: "plan.html", receiptLookup: true, reviewMode: "owner", reissue: true },
      },
    );
    expect(parseArgs(["update", "artifact-id-1234", "--reissue"], env)).toMatchObject({
      options: { filePath: null, reissue: true },
    });
  });

  test("parses review filters and subcommands", () => {
    expect(
      parseArgs(
        ["review", "abc1234567890123", "--author", " Ada ", "--group-by", "author", "--json"],
        env,
      ),
    ).toEqual({
      command: "review",
      options: {
        action: "show",
        commentIds: [],
        endpoint: "https://example.com",
        filePath: null,
        filterAuthor: "Ada",
        groupByAuthor: true,
        id: "abc1234567890123",
        json: true,
        receiptLookup: false,
        reopen: false,
        url: null,
      },
    });

    expect(
      parseArgs(["review", "resolve", "abc1234567890123", "c1", "--reply", "- fixed"], env),
    ).toMatchObject({
      options: { action: "resolve", commentIds: ["c1"], text: "- fixed" },
    });
    expect(
      parseArgs(["review", "resolve", "abc1234567890123", "c1", "--reply-file", "-"], env),
    ).toMatchObject({ options: { action: "resolve", textFile: "-" } });
    expect(
      parseArgs(["review", "resolve", "abc1234567890123", "c1", "c2", "--no-reply"], env),
    ).toMatchObject({ options: { action: "resolve", commentIds: ["c1", "c2"], noReply: true } });
    expect(
      parseArgs(["review", "reply", "abc1234567890123", "c1", "--body-file", "notes.md"], env),
    ).toMatchObject({ options: { action: "reply", commentIds: ["c1"], textFile: "notes.md" } });
    expect(parseArgs(["review", "delete", "abc1234567890123", "c1", "--json"], env)).toMatchObject({
      options: { action: "delete", commentIds: ["c1"], json: true },
    });
  });

  test("rejects invalid review option combinations", () => {
    const target = "abc1234567890123";

    const cases = [
      {
        args: ["resolve", target, "c1", "--reply", "Done", "--no-reply"],
        error: "Use only one of --reply, --reply-file, and --no-reply.",
      },
      {
        args: ["resolve", target, "c1", "--reply", "Done", "--reply-file", "notes.md"],
        error: "Use only one of --reply, --reply-file, and --no-reply.",
      },
      {
        args: ["resolve", target, "c1", "--reply", "Done", "--as", "Tony"],
        error: "Unknown option for review: --as",
      },
      {
        args: ["reply", target, "c1", "--body", "Done", "--as", "Tony"],
        error: "Unknown option for review: --as",
      },
      { args: ["resolve", target, "c1", "--reply", " "], error: "--reply must not be empty." },
      { args: ["resolve", target, "c1", "--reply", "--json"], error: "--reply requires a value." },
      {
        args: ["resolve", target, "c1", "--author", "Ada"],
        error: "--author is not valid with pagebin review resolve.",
      },
      { args: [target, "--reply", "Done"], error: "--reply is not valid with pagebin review." },
      { args: [target, "--group-by", "date"], error: "--group-by only supports author." },
      { args: ["reply", target, "c1"], error: "requires --body <text> or --body-file <path|->." },
      {
        args: ["reply", target, "c1", "--body", "Hi", "--body-file", "notes.md"],
        error: "Use either --body or --body-file, not both.",
      },
      {
        args: ["reply", target, "c1", "c2", "--body", "Hi"],
        error: "pagebin review reply accepts exactly one comment id.",
      },
      {
        args: ["delete", target],
        error: "pagebin review delete requires a target and at least one comment id.",
      },
      {
        args: ["delete", target, "c1", "--no-reply"],
        error: "--no-reply is not valid with pagebin review delete.",
      },
    ];

    for (const { args, error } of cases) {
      expect(() => parseArgs(["review", ...args], env)).toThrow(error);
    }
  });
});

describe("review modes on publish and update", () => {
  test("publishes shared review, saves the mode in the receipt, and explains it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-shared-publish-"));
    const statePath = join(directory, "artifacts.json");
    const jsonFile = join(directory, "shared.html");
    const humanFile = join(directory, "shared-human.html");
    await writeFile(jsonFile, "<!doctype html><h1>shared</h1>");
    await writeFile(humanFile, "<!doctype html><h1>shared human</h1>");
    const forms: Array<{ review: unknown; reviewMode: unknown }> = [];
    let count = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe("/api/publish");
        const form = await request.formData();
        forms.push({ review: form.get("review"), reviewMode: form.get("reviewMode") });
        count += 1;
        const id = `shared-artifact-${count}0000`;

        return Response.json(
          {
            id,
            url: `${new URL(request.url).origin}/p/${id}/view-token`,
            expiresAt: null,
            sandbox: "standard",
            review: true,
            reviewMode: "shared",
            revision: 1,
            version: 1,
            contentSha256: "a".repeat(64),
            attributes: {},
          },
          { status: 201 },
        );
      },
    });

    const env = { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath };

    try {
      const structured = await runPagebin(
        [
          "publish",
          jsonFile,
          "--review",
          "shared",
          "--no-infer",
          "--json",
          "--endpoint",
          server.url.origin,
        ],
        env,
      );

      expect(structured.exitCode).toBe(0);
      expect(JSON.parse(structured.stdout)).toMatchObject({ review: true, reviewMode: "shared" });

      const human = await runPagebin(
        ["publish", humanFile, "--review", "shared", "--no-infer", "--endpoint", server.url.origin],
        env,
      );

      expect(human.exitCode).toBe(0);
      expect(human.stdout).toBe(`${server.url.origin}/p/shared-artifact-20000/view-token\n`);
      expect(human.stderr).toContain("Shared review: anyone with this link can read every comment");
      expect(forms).toEqual([
        { review: "true", reviewMode: "shared" },
        { review: "true", reviewMode: "shared" },
      ]);

      const shown = await runPagebin(["show", jsonFile, "--json"], env);
      expect(JSON.parse(shown.stdout)).toMatchObject({ review: true, reviewMode: "shared" });
    } finally {
      server.stop(true);
    }
  });

  test("sends off and owner modes on direct publish", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-owner-publish-"));
    const forms: Array<{ review: unknown; reviewMode: unknown }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const form = await request.formData();
        forms.push({ review: form.get("review"), reviewMode: form.get("reviewMode") });
        const id = `owner-artifact-${forms.length}00000`;

        return Response.json({
          id,
          url: `${new URL(request.url).origin}/p/${id}/view-token`,
          expiresAt: null,
          sandbox: "standard",
          review: form.get("review") === "true",
          revision: 1,
          version: 1,
          contentSha256: "a".repeat(64),
          attributes: {},
        });
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(directory, "artifacts.json"),
    };

    try {
      for (const [name, flags] of [
        ["off.html", ["--review", "off"]],
        ["no-review.html", ["--no-review"]],
        ["on.html", ["--review", "on"]],
      ] as const) {
        const filePath = join(directory, name);
        await writeFile(filePath, "<h1>owner</h1>");

        const result = await runPagebin(
          ["publish", filePath, ...flags, "--no-infer", "--json", "--endpoint", server.url.origin],
          env,
        );

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toMatchObject({ reviewMode: "owner" });
      }

      expect(forms).toEqual([
        { review: "false", reviewMode: "owner" },
        { review: "false", reviewMode: "owner" },
        { review: "true", reviewMode: "owner" },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("warns when switching an owner artifact with comments to shared", async () => {
    const patches: unknown[] = [];
    let storedMode = "owner";
    let reviewReads = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        if (request.method === "GET") {
          expect(pathname).toBe("/api/artifacts/artifact-id-1234/review");
          reviewReads += 1;

          return Response.json({
            id: "artifact-id-1234",
            version: 1,
            title: "Plan",
            filename: "plan.html",
            reviewMode: storedMode,
            review: {
              schemaVersion: 1,
              rev: 3,
              comments: [reviewComment({ id: "c1" }), reviewComment({ id: "c2", anchor: null })],
              decisions: [],
              updatedAt: FIXTURE_TIME,
            },
          });
        }

        expect(request.method).toBe("PATCH");
        const body = await request.json();
        patches.push(body);

        return Response.json(updatePayload({ review: true, reviewMode: "shared" }));
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-owner-to-shared-${Date.now()}.json`),
    };

    try {
      const switched = await runPagebin(
        ["update", "artifact-id-1234", "--review", "shared", "--endpoint", server.url.origin],
        env,
      );

      expect(switched.exitCode).toBe(0);
      expect(switched.stderr).toContain(
        "Warning: this artifact already has 2 comments that are now visible to anyone with the link.",
      );

      storedMode = "shared";

      const again = await runPagebin(
        ["update", "artifact-id-1234", "--review", "shared", "--endpoint", server.url.origin],
        env,
      );

      expect(again.exitCode).toBe(0);
      expect(again.stderr).not.toContain("Warning:");

      const on = await runPagebin(
        ["update", "artifact-id-1234", "--review", "on", "--endpoint", server.url.origin],
        env,
      );

      expect(on.exitCode).toBe(0);
      expect(reviewReads).toBe(2);
      expect(patches).toEqual([
        { review: true, reviewMode: "shared" },
        { review: true, reviewMode: "shared" },
        { review: true },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("explains that shared to owner requires --reissue", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PATCH");
        expect(await request.json()).toEqual({ review: true, reviewMode: "owner" });

        return Response.json(
          {
            error:
              "Switching a shared artifact back to owner mode requires reissuing its viewer link (--reissue).",
          },
          { status: 409 },
        );
      },
    });

    try {
      const result = await runPagebin(
        ["update", "artifact-id-1234", "--review", "owner", "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-shared-to-owner-${Date.now()}.json`),
        },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        "Switching a shared artifact back to owner mode requires --reissue",
      );
      expect(result.stderr).toContain("Rerun with --reissue.");
    } finally {
      server.stop(true);
    }
  });

  test("reissues on shared to owner and saves the new URL in the receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-reissue-owner-"));
    const statePath = join(directory, "artifacts.json");
    const id = "artifact-id-1234";
    let rotation = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("PATCH");
        expect(await request.json()).toEqual({ review: true, reviewMode: "owner", reissue: true });
        rotation += 1;

        return Response.json(
          updatePayload({
            reviewMode: "owner",
            url: `${new URL(request.url).origin}/p/${id}/new-token-${rotation}`,
          }),
        );
      },
    });

    const origin = server.url.origin;

    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        artifacts: [
          {
            endpoint: origin,
            id,
            url: `${origin}/p/${id}/old-token`,
            rawUrl: `${origin}/raw/${id}/old-token`,
            filePath: join(directory, "plan.html"),
            createdAt: FIXTURE_TIME,
            updatedAt: FIXTURE_TIME,
            revision: 1,
            review: true,
            reviewMode: "shared",
            contentSha256: null,
            attributes: {},
          },
        ],
      }),
    );

    const env = { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath };

    try {
      const human = await runPagebin(
        ["update", id, "--review", "owner", "--reissue", "--endpoint", origin],
        env,
      );

      expect(human.exitCode).toBe(0);
      expect(human.stdout).toBe(`${origin}/p/${id}/new-token-1\n`);
      expect(human.stderr).toContain(
        "Reissued the viewer link; the previous link no longer works.",
      );

      const shown = await runPagebin(["show", id, "--json"], env);
      expect(JSON.parse(shown.stdout)).toMatchObject({
        url: `${origin}/p/${id}/new-token-1`,
        rawUrl: `${origin}/raw/${id}/new-token-1`,
        reviewMode: "owner",
      });

      const structured = await runPagebin(
        ["update", id, "--review", "owner", "--reissue", "--json", "--endpoint", origin],
        env,
      );

      expect(structured.exitCode).toBe(0);
      expect(structured.stderr).toBe("");
      expect(JSON.parse(structured.stdout)).toMatchObject({
        url: `${origin}/p/${id}/new-token-2`,
        reviewMode: "owner",
      });
    } finally {
      server.stop(true);
    }
  });

  test("forwards review mode and reissue through staged bundle updates", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-bundle-reissue-"));
    const statePath = join(directory, "artifacts.json");
    const filePath = join(directory, "index.html");
    await writeFile(filePath, "<h1>bundle</h1>");
    const id = "artifact-id-1234";
    let sessionBody: Record<string, unknown> = {};

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);

        if (request.method === "GET") return Response.json(artifactDetail());

        if (url.pathname === "/api/uploads") {
          sessionBody = (await request.json()) as Record<string, unknown>;

          return Response.json({ id, sessionId: "session-id-12345", missing: ["index.html"] });
        }

        if (url.pathname.endsWith("/file")) return Response.json({ uploaded: true });

        return Response.json({
          ...updatePayload({ reviewMode: "owner", version: 2 }),
          url: `${url.origin}/p/${id}/bundle-token`,
          rawUrl: `${url.origin}/raw/${id}/bundle-token/v/2/index.html`,
          downloadUrl: `${url.origin}/download/${id}/bundle-token/v/2/index.html`,
          entrypoint: "index.html",
          files: [],
        });
      },
    });

    const origin = server.url.origin;

    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        artifacts: [
          {
            endpoint: origin,
            id,
            url: `${origin}/p/${id}/old-token`,
            rawUrl: `${origin}/raw/${id}/old-token`,
            filePath,
            createdAt: FIXTURE_TIME,
            updatedAt: FIXTURE_TIME,
            revision: 1,
            review: true,
            reviewMode: "shared",
            contentSha256: null,
            attributes: {},
            bundle: true,
            assets: [],
          },
        ],
      }),
    );

    const env = { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath };

    try {
      const result = await runPagebin(
        [
          "update",
          filePath,
          "--review",
          "owner",
          "--reissue",
          "--no-infer",
          "--json",
          "--endpoint",
          origin,
        ],
        env,
      );

      expect(result.exitCode).toBe(0);
      expect(sessionBody).toMatchObject({ id, review: true, reviewMode: "owner", reissue: true });
      expect(JSON.parse(result.stdout)).toMatchObject({
        url: `${origin}/p/${id}/bundle-token`,
        rawUrl: `${origin}/raw/${id}/bundle-token/v/2/index.html`,
      });

      const shown = await runPagebin(["show", filePath, "--json"], env);
      expect(JSON.parse(shown.stdout)).toMatchObject({
        url: `${origin}/p/${id}/bundle-token`,
        rawUrl: `${origin}/raw/${id}/bundle-token`,
        reviewMode: "owner",
      });
    } finally {
      server.stop(true);
    }
  });

  test("sends add/remove tag edits in the staged bundle session instead of a full tag list", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-bundle-tags-"));
    const statePath = join(directory, "artifacts.json");
    const filePath = join(directory, "index.html");
    await writeFile(filePath, "<h1>bundle</h1>");
    const id = "artifact-id-1234";
    let sessionBody: Record<string, unknown> = {};

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);

        if (request.method === "GET") return Response.json(artifactDetail());

        if (url.pathname === "/api/uploads") {
          sessionBody = (await request.json()) as Record<string, unknown>;

          return Response.json({ id, sessionId: "session-id-12345", missing: ["index.html"] });
        }

        if (url.pathname.endsWith("/file")) return Response.json({ uploaded: true });

        return Response.json({
          ...updatePayload({ version: 2 }),
          entrypoint: "index.html",
          files: [],
        });
      },
    });

    const origin = server.url.origin;

    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        artifacts: [
          {
            endpoint: origin,
            id,
            url: `${origin}/p/${id}/token`,
            rawUrl: `${origin}/raw/${id}/token`,
            filePath,
            createdAt: FIXTURE_TIME,
            updatedAt: FIXTURE_TIME,
            revision: 1,
            review: true,
            reviewMode: "owner",
            contentSha256: null,
            attributes: {},
            bundle: true,
            assets: [],
          },
        ],
      }),
    );

    try {
      const result = await runPagebin(
        [
          "update",
          filePath,
          "--add-tag",
          "Shipped",
          "--remove-tag",
          "draft",
          "--no-infer",
          "--endpoint",
          origin,
        ],
        { PAGEBIN_PUBLISH_TOKEN: "publish-token", PAGEBIN_STATE_PATH: statePath },
      );

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(sessionBody).toMatchObject({ id, addTags: ["shipped"], removeTags: ["draft"] });
      expect(sessionBody.attributes).not.toHaveProperty("tags");
    } finally {
      server.stop(true);
    }
  });
});

describe("shared review commands", () => {
  const sharedReview = {
    id: "artifact-id-1234",
    version: 2,
    title: "Shared plan",
    filename: "plan.html",
    reviewMode: "shared",
    review: {
      schemaVersion: 1,
      rev: 7,
      comments: [
        reviewComment({
          id: "general-1",
          anchor: null,
          version: 1,
          body: "Overall this reads well.",
          author: { kind: "reviewer", id: "ada-key", name: "Ada" },
        }),
        reviewComment({
          id: "anchored-1",
          anchor: {
            quote: "rollout plan",
            prefix: "the ",
            suffix: " section",
            version: 2,
            hash: "#tab-2",
          },
          body: "Add dates.",
          author: { kind: "reviewer", id: "grace-key", name: "Grace" },
          replies: [
            {
              id: "reply-1",
              body: "Dates are in v3.",
              author: { kind: "publisher", id: "publisher", name: "Author" },
              version: 2,
              createdAt: FIXTURE_TIME,
              updatedAt: FIXTURE_TIME,
            },
            {
              id: "reply-2",
              body: "Thanks!",
              author: { kind: "reviewer", id: "ada-key", name: "Ada" },
              createdAt: FIXTURE_TIME,
              updatedAt: FIXTURE_TIME,
            },
          ],
        }),
        reviewComment({
          id: "anchored-2",
          body: "Typo here.",
          author: { kind: "reviewer", id: "grace-key", name: "Grace" },
        }),
      ],
      decisions: [],
      updatedAt: FIXTURE_TIME,
    },
  };

  test("prints shared review Markdown with general comments, filters, and groups", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/api/artifacts/artifact-id-1234/review");

        return Response.json(sharedReview);
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-shared-review-${Date.now()}.json`),
    };

    const run = (flags: string[]): Promise<CliRun> =>
      runPagebin(["review", "artifact-id-1234", ...flags, "--endpoint", server.url.origin], env);

    try {
      const plain = await run([]);

      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toContain("third-party reviewer suggestions to evaluate");
      expect(plain.stdout).not.toContain("## Decisions");
      expect(plain.stdout).toContain("- [general-1] **Ada**: _General comment_");
      expect(plain.stdout).toContain("_(on v1)_");
      expect(plain.stdout).toContain('- [anchored-1] **Grace**: "rollout plan" in `#tab-2`');
      expect(plain.stdout).toContain("**Agent** (publisher) [v2]:");
      expect(plain.stdout).toContain("> Dates are in v3.");

      const agent = await run(["--author", "Agent"]);

      expect(agent.exitCode).toBe(0);
      expect(agent.stdout).toContain("[anchored-1]");
      expect(agent.stdout).not.toContain("[anchored-2]");

      const filtered = await run(["--author", "ada"]);

      expect(filtered.exitCode).toBe(0);
      expect(filtered.stdout).toContain('_Only comments involving "ada"._');
      expect(filtered.stdout).toContain("[general-1]");
      expect(filtered.stdout).toContain("[anchored-1]");
      expect(filtered.stdout).not.toContain("[anchored-2]");

      const grouped = await run(["--group-by", "author"]);

      expect(grouped.exitCode).toBe(0);
      expect(grouped.stdout).toContain("### Ada\n- [general-1]");
      expect(grouped.stdout).toMatch(/### Grace\n- \[anchored-1\][\s\S]*- \[anchored-2\]/);

      const structured = await run(["--group-by", "author", "--json"]);

      expect(structured.exitCode).toBe(0);
      const payload = JSON.parse(structured.stdout);
      expect(payload).toMatchObject({
        schemaVersion: 1,
        reviewMode: "shared",
        review: { rev: 7 },
      });
      expect(payload.review.comments[0]).toMatchObject({ id: "general-1", anchor: null });
      expect(payload.markdown).toBe(grouped.stdout);
    } finally {
      server.stop(true);
    }
  });

  test("defaults reviewMode to owner when an older Worker omits it", async () => {
    const { reviewMode: _reviewMode, ...legacy } = sharedReview;

    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json(legacy);
      },
    });

    try {
      const result = await runPagebin(
        ["review", "artifact-id-1234", "--json", "--endpoint", server.url.origin],
        {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-legacy-review-${Date.now()}.json`),
        },
      );

      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload.reviewMode).toBe("owner");
      expect(payload.markdown).not.toContain("third-party reviewer suggestions");
    } finally {
      server.stop(true);
    }
  });

  test("rejects malformed review contracts", async () => {
    const cases = [
      {
        payload: { ...sharedReview, reviewMode: "public" },
        args: ["review", "artifact-id-1234"],
        error: "Invalid review response",
      },
      {
        payload: {
          ...sharedReview,
          review: { ...sharedReview.review, comments: [reviewComment({ anchor: undefined })] },
        },
        args: ["review", "artifact-id-1234"],
        error: "Invalid review response",
      },
      {
        payload: {
          ...sharedReview,
          review: {
            ...sharedReview.review,
            comments: [reviewComment({ author: { kind: "admin", id: "x", name: "X" } })],
          },
        },
        args: ["review", "artifact-id-1234"],
        error: "Invalid review response",
      },
      {
        payload: { ...sharedReview, review: { ...sharedReview.review, rev: -1 } },
        args: ["review", "artifact-id-1234"],
        error: "Invalid review response",
      },
      {
        payload: { reply: { id: "r1", body: "x" }, comment: reviewComment() },
        args: ["review", "reply", "artifact-id-1234", "c1", "--body", "x"],
        error: "Invalid review reply response",
      },
      {
        payload: { deleted: false, id: "c1" },
        args: ["review", "delete", "artifact-id-1234", "c1"],
        error: "Invalid review comment delete response",
      },
    ];

    for (const { payload, args, error } of cases) {
      const server = Bun.serve({
        port: 0,
        fetch() {
          return Response.json(payload);
        },
      });

      try {
        const result = await runPagebin([...args, "--endpoint", server.url.origin], {
          PAGEBIN_PUBLISH_TOKEN: "publish-token",
          PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-review-contract-${Date.now()}.json`),
        });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(error);
      } finally {
        server.stop(true);
      }
    }
  });

  test("requires a reply or --no-reply to resolve shared comments", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pagebin-shared-resolve-"));
    const replyFile = join(directory, "reply.md");
    await writeFile(replyFile, "Rewrote the intro.\n");
    const bodies: unknown[] = [];
    let detailRequests = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          detailRequests += 1;

          return Response.json(artifactDetail({ reviewMode: "shared" }));
        }

        expect(new URL(request.url).pathname).toBe(
          "/api/artifacts/artifact-id-1234/review/resolve",
        );
        const body = (await request.json()) as { commentIds: string[]; status?: string };
        bodies.push(body);

        return Response.json({
          comments: body.commentIds.map((id) =>
            reviewComment({ id, status: body.status ?? "addressed" }),
          ),
          rev: 8,
        });
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(directory, "artifacts.json"),
    };

    const resolveWith = (flags: string[], stdin?: string): Promise<CliRun> =>
      runPagebin(
        ["review", "resolve", "artifact-id-1234", "c1", ...flags, "--endpoint", server.url.origin],
        env,
        stdin,
      );

    try {
      const blocked = await resolveWith([]);

      expect(blocked.exitCode).toBe(1);
      expect(blocked.stderr).toBe(
        "Resolving comments on a shared artifact requires --reply <text> (or --reply-file <path>) so reviewers see what changed. Pass --no-reply to resolve without a reply.\n",
      );
      expect(bodies).toEqual([]);

      const inline = await resolveWith(["--reply", "Fixed the dates."]);
      expect(inline.exitCode).toBe(0);
      expect(inline.stdout).toBe("Addressed 1 comment with a reply.\n");

      const fromFile = await resolveWith(["--reply-file", replyFile]);
      expect(fromFile.exitCode).toBe(0);

      const fromStdin = await resolveWith(["--reply-file", "-", "--json"], "Piped reply.\n");
      expect(fromStdin.exitCode).toBe(0);
      expect(JSON.parse(fromStdin.stdout)).toMatchObject({ schemaVersion: 1, rev: 8 });

      const silent = await resolveWith(["--no-reply"]);
      expect(silent.exitCode).toBe(0);
      expect(silent.stdout).toBe("Addressed 1 comment.\n");

      const reopened = await resolveWith(["--reopen"]);
      expect(reopened.exitCode).toBe(0);
      expect(reopened.stdout).toBe("Reopened 1 comment.\n");

      expect(bodies).toEqual([
        { commentIds: ["c1"], reply: "Fixed the dates." },
        { commentIds: ["c1"], reply: "Rewrote the intro." },
        { commentIds: ["c1"], reply: "Piped reply." },
        { commentIds: ["c1"] },
        { commentIds: ["c1"], status: "open" },
      ]);
      expect(detailRequests).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("replies to and deletes comments through the publisher routes", async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;

        if (request.method === "DELETE") {
          requests.push({ method: "DELETE", path, body: null });

          return Response.json({ deleted: true, id: "c1", rev: 9 });
        }

        expect(Number(request.headers.get("Content-Length"))).toBeGreaterThan(0);
        expect(request.headers.get("Content-Type")).toBe("application/json");
        const body = (await request.json()) as { body: string };
        requests.push({ method: request.method, path, body });

        const reply = {
          id: "reply-1",
          body: body.body,
          author: { kind: "publisher", id: "publisher", name: "Agent" },
          version: 1,
          createdAt: FIXTURE_TIME,
          updatedAt: FIXTURE_TIME,
        };

        return Response.json(
          { reply, comment: reviewComment({ id: "c1", replies: [reply] }), rev: 8 },
          { status: 201 },
        );
      },
    });

    const env = {
      PAGEBIN_PUBLISH_TOKEN: "publish-token",
      PAGEBIN_STATE_PATH: join(tmpdir(), `pagebin-review-reply-${Date.now()}.json`),
    };

    const review = (args: string[], stdin?: string): Promise<CliRun> =>
      runPagebin(["review", ...args, "--endpoint", server.url.origin], env, stdin);

    try {
      const replied = await review([
        "reply",
        "artifact-id-1234",
        "c1",
        "--body",
        "Can you say more?",
      ]);

      expect(replied.exitCode).toBe(0);
      expect(replied.stdout).toBe("Replied to comment c1.\n");

      const piped = await review(
        ["reply", "artifact-id-1234", "c1", "--body-file", "-", "--json"],
        "From stdin.\n",
      );

      expect(piped.exitCode).toBe(0);
      expect(JSON.parse(piped.stdout)).toMatchObject({
        schemaVersion: 1,
        reply: { body: "From stdin.", author: { kind: "publisher", name: "Agent" } },
        comment: { id: "c1" },
        rev: 8,
      });

      const deleted = await review(["delete", "artifact-id-1234", "c1"]);
      expect(deleted.exitCode).toBe(0);
      expect(deleted.stdout).toBe("Deleted comment c1.\n");

      const deletedJson = await review(["delete", "artifact-id-1234", "c1", "--json"]);
      expect(JSON.parse(deletedJson.stdout)).toEqual({
        schemaVersion: 1,
        deleted: true,
        id: "c1",
        rev: 9,
      });

      expect(requests).toEqual([
        {
          method: "POST",
          path: "/api/artifacts/artifact-id-1234/review/reply",
          body: { commentId: "c1", body: "Can you say more?" },
        },
        {
          method: "POST",
          path: "/api/artifacts/artifact-id-1234/review/reply",
          body: { commentId: "c1", body: "From stdin." },
        },
        {
          method: "DELETE",
          path: "/api/artifacts/artifact-id-1234/review/comments/c1",
          body: null,
        },
        {
          method: "DELETE",
          path: "/api/artifacts/artifact-id-1234/review/comments/c1",
          body: null,
        },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("auth login-link command", () => {
  test("requests a one-time login link in plain and JSON modes and handles 404/401 errors", async () => {
    const requests: Array<{ method: string; path: string; authorization: string | null }> = [];
    let mode: "ok" | "disabled" | "unauthorized" = "ok";

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);

        requests.push({
          method: request.method,
          path: url.pathname,
          authorization: request.headers.get("Authorization"),
        });

        if (url.pathname !== "/api/auth/login-link" || request.method !== "POST") {
          return new Response(JSON.stringify({ error: "Not found." }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (mode === "disabled") {
          return new Response(JSON.stringify({ error: "Not found." }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (mode === "unauthorized") {
          return new Response(JSON.stringify({ error: "Unauthorized." }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response(
          JSON.stringify({
            url: "https://admin.page-bin.com/auth/login-link/one-time-secret",
            expiresAt: FIXTURE_TIME,
          }),
          {
            status: 201,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    try {
      const endpoint = `http://127.0.0.1:${server.port}`;

      const plain = await runPagebin(["auth", "login-link", "--endpoint", endpoint], {
        PAGEBIN_PUBLISH_TOKEN: "pb_cli_testtoken123",
      });

      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toBe("https://admin.page-bin.com/auth/login-link/one-time-secret\n");
      expect(plain.stderr).toContain("Expires at 2026-10-05T12:00:00Z.");

      const asJson = await runPagebin(["auth", "login-link", "--endpoint", endpoint, "--json"], {
        PAGEBIN_PUBLISH_TOKEN: "pb_cli_testtoken123",
      });

      expect(asJson.exitCode).toBe(0);
      expect(asJson.stderr).toBe("");
      expect(JSON.parse(asJson.stdout)).toEqual({
        schemaVersion: 1,
        url: "https://admin.page-bin.com/auth/login-link/one-time-secret",
        expiresAt: FIXTURE_TIME,
      });

      mode = "disabled";

      const disabled = await runPagebin(["auth", "login-link", "--endpoint", endpoint], {
        PAGEBIN_PUBLISH_TOKEN: "pb_cli_testtoken123",
      });

      expect(disabled.exitCode).toBe(1);
      expect(disabled.stdout).toBe("");
      expect(disabled.stderr).toContain("Login links are not enabled");
      expect(disabled.stderr).toContain("404");

      mode = "unauthorized";

      const unauthorized = await runPagebin(["auth", "login-link", "--endpoint", endpoint], {
        PAGEBIN_PUBLISH_TOKEN: "pb_cli_badtoken",
      });

      expect(unauthorized.exitCode).toBe(1);
      expect(unauthorized.stdout).toBe("");
      expect(unauthorized.stderr).toContain("Authentication failed");
      expect(unauthorized.stderr).toContain("401");

      expect(requests).toEqual([
        {
          method: "POST",
          path: "/api/auth/login-link",
          authorization: "Bearer pb_cli_testtoken123",
        },
        {
          method: "POST",
          path: "/api/auth/login-link",
          authorization: "Bearer pb_cli_testtoken123",
        },
        {
          method: "POST",
          path: "/api/auth/login-link",
          authorization: "Bearer pb_cli_testtoken123",
        },
        {
          method: "POST",
          path: "/api/auth/login-link",
          authorization: "Bearer pb_cli_badtoken",
        },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

function reviewComment(overrides: Record<string, unknown> = {}) {
  return {
    id: "comment-1",
    anchor: { quote: "selected text", prefix: "", suffix: "", version: 1 },
    body: "Fix this.",
    status: "open",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    ...overrides,
  };
}

function updatePayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "artifact-id-1234",
    filename: "plan.html",
    updatedAt: FIXTURE_TIME,
    expiresAt: null,
    sandbox: "standard",
    review: true,
    size: 31,
    revision: 2,
    version: 1,
    contentSha256: "a".repeat(64),
    attributes: {},
    ...overrides,
  };
}

function artifactDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: "artifact-id-1234",
    filename: "plan.html",
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    expiresAt: null,
    sandbox: "standard",
    review: true,
    size: 31,
    revision: 1,
    version: 1,
    contentSha256: "a".repeat(64),
    attributes: {},
    versions: [
      {
        version: 1,
        size: 31,
        createdAt: FIXTURE_TIME,
        contentSha256: "a".repeat(64),
        current: true,
      },
    ],
    ...overrides,
  };
}

async function writeTempFile(filename: string, contents: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pagebin-test-"));
  const filePath = join(directory, filename);

  await writeFile(filePath, contents);

  return filePath;
}

function capabilitiesResponse(): Response {
  return Response.json({ visibility: true, shareTtl: true, archive: true });
}

function updateResponseBody(overrides: Record<string, string | number | boolean | null> = {}) {
  return {
    id: "artifact-id-1234",
    filename: "plan.html",
    updatedAt: "2026-07-15T00:00:00.000Z",
    expiresAt: null,
    sandbox: "standard",
    size: 31,
    revision: 2,
    version: 1,
    contentSha256: "a".repeat(64),
    attributes: {},
    visibility: "link",
    shareExpiresAt: null,
    archived: false,
    ...overrides,
  };
}

async function tempStatePath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "pagebin-state-")), "artifacts.json");
}

async function seedReceipt(
  endpoint: string,
  filePath: string,
  overrides: {
    url?: string | null;
    revision?: number;
    urlRevision?: number;
    contentSha256?: string;
  } = {},
): Promise<string> {
  const statePath = await tempStatePath();

  const url =
    overrides.url === undefined ? `${endpoint}/p/artifact-id-1234/view-token` : overrides.url;

  await writeFile(
    statePath,
    JSON.stringify({
      schemaVersion: 1,
      artifacts: [
        {
          endpoint,
          id: "artifact-id-1234",
          url,
          rawUrl: url ? url.replace("/p/", "/raw/") : null,
          filePath: resolve(filePath),
          createdAt: "2026-10-06T00:00:00.000Z",
          updatedAt: "2026-10-06T00:00:00.000Z",
          revision: overrides.revision ?? 1,
          ...(overrides.urlRevision !== undefined ? { urlRevision: overrides.urlRevision } : {}),
          review: true,
          reviewMode: "owner",
          contentSha256: overrides.contentSha256 ?? null,
          attributes: {},
        },
      ],
    }),
  );

  return statePath;
}

async function runPagebin(
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<CliRun> {
  const baseEnv = { ...process.env };

  delete baseEnv.PAGEBIN_ENDPOINT;
  delete baseEnv.PAGEBIN_PUBLISH_TOKEN;

  const proc = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    cwd: process.cwd(),
    env: {
      ...baseEnv,
      ...env,
    },
    stderr: "pipe",
    stdout: "pipe",
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return {
    exitCode,
    stderr,
    stdout,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      const check = async (): Promise<void> => {
        if (await predicate()) {
          resolve();

          return;
        }

        setTimeout(() => {
          check().catch(reject);
        }, 10);
      };

      check().catch(reject);
    }),
    3000,
  );
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`Timed out after ${milliseconds}ms.`));
    }, milliseconds);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
