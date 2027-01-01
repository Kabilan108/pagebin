import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TargetError,
  type TargetPaths,
  checkCliArgs,
  cliEnvironment,
  parseConfigFile,
  parseTargetArgs,
  resolveTarget,
} from "../scripts/target";

const TARGET_SCRIPT = join(import.meta.dir, "..", "scripts", "target.ts");

const STAGE_ENDPOINT = "https://feature-x-pagebin-stage.example.workers.dev";

let dir: string;

let paths: TargetPaths;

function writeConfig(path: string, endpoint: string, token = "synthetic-token"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `PAGEBIN_ENDPOINT=${endpoint}\nPAGEBIN_PUBLISH_TOKEN=${token}\n`, {
    mode: 0o600,
  });
}

const localConfig = (): string => join(dir, "root", ".dev", "local.env");

const stageConfig = (name: string): string =>
  join(dir, "state", "pagebin", "stages", `${name}.env`);

const prodConfig = (): string => join(dir, "config", "pagebin", "env");

function resolve(target: string, args: string[]) {
  return resolveTarget(parseTargetArgs(target, args), paths);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pagebin-target-"));
  paths = {
    root: join(dir, "root"),
    env: { XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config") },
    currentBranch: () => "feature/x",
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseTargetArgs", () => {
  test("takes a leading --name only for stage", () => {
    expect(parseTargetArgs("stage", ["--name", "demo", "list"])).toEqual({
      target: "stage",
      stage: "demo",
      cliArgs: ["list"],
    });
    expect(parseTargetArgs("stage", ["--name=demo", "list"]).stage).toBe("demo");
    expect(() => parseTargetArgs("local", ["--name", "demo", "list"])).toThrow(TargetError);
  });

  test("passes a later --name through to the CLI", () => {
    expect(parseTargetArgs("stage", ["list", "--name", "x"]).cliArgs).toEqual([
      "list",
      "--name",
      "x",
    ]);
  });

  test("refuses an unknown target, a bare --name and a missing command", () => {
    expect(() => parseTargetArgs("production", ["list"])).toThrow(/unknown target/);
    expect(() => parseTargetArgs("stage", ["--name"])).toThrow(/requires a stage name/);
    expect(() => parseTargetArgs("prod", [])).toThrow(/no pagebin command/);
  });
});

describe("resolveTarget", () => {
  test("local reads the checkout's .dev/local.env", () => {
    writeConfig(localConfig(), "http://127.0.0.1:8787");

    const resolved = resolve("local", ["list"]);

    expect(resolved.configPath).toBe(localConfig());
    expect(resolved.endpoint).toBe("http://127.0.0.1:8787");
    expect(resolved.allowedOrigins).toContain("http://localhost:8787");
  });

  test("local refuses a non-loopback or portless endpoint", () => {
    for (const endpoint of [
      "https://api.page-bin.com",
      "http://100.64.0.1:8787",
      "http://127.0.0.1",
    ]) {
      writeConfig(localConfig(), endpoint);
      expect(() => resolve("local", ["list"])).toThrow(/not http on a localhost port/);
    }
  });

  test("stage defaults to the branch's Preview name", () => {
    writeConfig(stageConfig("feature-x"), STAGE_ENDPOINT);

    expect(resolve("stage", ["list"])).toMatchObject({
      configPath: stageConfig("feature-x"),
      endpoint: STAGE_ENDPOINT,
    });
  });

  test("stage honors --name and refuses an endpoint for another Preview", () => {
    writeConfig(stageConfig("demo"), STAGE_ENDPOINT);

    expect(() => resolve("stage", ["--name", "demo", "list"])).toThrow(/not the "demo" Preview/);

    writeConfig(stageConfig("demo"), "https://demo-pagebin-stage.example.workers.dev");

    expect(resolve("stage", ["--name", "Demo", "list"]).configPath).toBe(stageConfig("demo"));
  });

  test("stage refuses production endpoints and non-https endpoints", () => {
    for (const endpoint of [
      "https://api.page-bin.com",
      "http://feature-x-pagebin-stage.example.workers.dev",
      "https://feature-x-pagebin.example.workers.dev",
      "https://feature-x-pagebin-stage.example.workers.dev.evil.test",
    ]) {
      writeConfig(stageConfig("feature-x"), endpoint);
      expect(() => resolve("stage", ["list"])).toThrow(/not the "feature-x" Preview/);
    }
  });

  test("stage refuses reserved names and a detached HEAD", () => {
    expect(() => resolve("stage", ["--name", "main", "list"])).toThrow(/reserved for production/);

    paths.currentBranch = () => "main";
    expect(() => resolve("stage", ["list"])).toThrow(/reserved for production/);

    paths.currentBranch = () => "HEAD";
    expect(() => resolve("stage", ["list"])).toThrow(/detached HEAD/);
  });

  test("prod reads XDG_CONFIG_HOME/pagebin/env and accepts only production origins", () => {
    writeConfig(prodConfig(), "https://api.page-bin.com/");

    expect(resolve("prod", ["list"])).toMatchObject({
      configPath: prodConfig(),
      endpoint: "https://api.page-bin.com",
    });

    for (const endpoint of [
      "http://127.0.0.1:8787",
      STAGE_ENDPOINT,
      "https://api.page-bin.com.evil.test",
    ]) {
      writeConfig(prodConfig(), endpoint);
      expect(() => resolve("prod", ["list"])).toThrow(/not https:\/\/api\.page-bin\.com/);
    }
  });

  test("fails closed on a missing file, missing keys or an endpoint with a path", () => {
    expect(() => resolve("prod", ["list"])).toThrow(/no prod config at/);
    expect(() => resolve("local", ["list"])).toThrow(/start `bun run dev`/);

    mkdirSync(join(prodConfig(), ".."), { recursive: true });
    writeFileSync(prodConfig(), "PAGEBIN_ENDPOINT=https://api.page-bin.com\n");
    expect(() => resolve("prod", ["list"])).toThrow(
      /must set PAGEBIN_ENDPOINT and PAGEBIN_PUBLISH_TOKEN/,
    );

    writeConfig(prodConfig(), "https://user:pw@api.page-bin.com");
    expect(() => resolve("prod", ["list"])).toThrow(/bare origin/);

    writeConfig(prodConfig(), "https://api.page-bin.com/other");
    expect(() => resolve("prod", ["list"])).toThrow(/bare origin/);
  });
});

describe("parseConfigFile", () => {
  test("matches the CLI's export, quote, comment and last-wins rules", () => {
    const values = parseConfigFile(
      [
        "# comment",
        "export PAGEBIN_ENDPOINT='https://old.example'",
        'PAGEBIN_ENDPOINT="https://api.page-bin.com" # trailing',
        "PAGEBIN_PUBLISH_TOKEN=abc # note",
        "PAGEBIN_EMPTY=",
      ].join("\n"),
    );

    expect(values.get("PAGEBIN_ENDPOINT")).toBe("https://api.page-bin.com");
    expect(values.get("PAGEBIN_PUBLISH_TOKEN")).toBe("abc");
    expect(values.has("PAGEBIN_EMPTY")).toBe(false);
  });
});

describe("checkCliArgs", () => {
  test("refuses --endpoint in either form", () => {
    writeConfig(prodConfig(), "https://api.page-bin.com");
    const resolved = resolve("prod", ["list"]);

    expect(() =>
      checkCliArgs(["list", "--endpoint", "https://api.page-bin.com"], resolved),
    ).toThrow(/--endpoint is not allowed/);
    expect(() => checkCliArgs(["list", "--endpoint=http://127.0.0.1:1"], resolved)).toThrow(
      /--endpoint is not allowed/,
    );
  });

  test("refuses viewer URLs on another target's origin", () => {
    writeConfig(localConfig(), "http://127.0.0.1:8787");
    const local = resolve("local", ["verify"]);

    expect(() =>
      checkCliArgs(["verify", "https://page-bin.com/p/abc/token", "page.html"], local),
    ).toThrow(/is not the local target/);
    expect(() => checkCliArgs(["verify", "http://127.0.0.1:9999/p/a/t", "x.html"], local)).toThrow(
      /is not the local target/,
    );
    expect(() =>
      checkCliArgs(["verify", "http://localhost:8787/p/abc/token", "page.html"], local),
    ).not.toThrow();
  });

  test("lets prod viewer URLs through for the prod target", () => {
    writeConfig(prodConfig(), "https://api.page-bin.com");

    expect(() =>
      checkCliArgs(
        ["update", "https://page-bin.com/p/abc/token", "page.html"],
        resolve("prod", ["x"]),
      ),
    ).not.toThrow();
  });
});

describe("cliEnvironment", () => {
  test("drops inherited overrides and pins the selected config and endpoint", () => {
    writeConfig(stageConfig("feature-x"), STAGE_ENDPOINT);

    const env = cliEnvironment(resolve("stage", ["list"]), {
      PATH: "/bin",
      PAGEBIN_ENDPOINT: "https://api.page-bin.com",
      PAGEBIN_PUBLISH_TOKEN: "inherited",
      PAGEBIN_CONFIG: "/elsewhere",
      PAGEBIN_SESSION_SECRET: "inherited",
      CLOUDFLARE_API_TOKEN: "inherited",
    });

    expect(env).toEqual({
      PATH: "/bin",
      PAGEBIN_CONFIG: stageConfig("feature-x"),
      PAGEBIN_ENDPOINT: STAGE_ENDPOINT,
    });
  });
});

describe("target script", () => {
  async function runTarget(args: string[], env: Record<string, string>) {
    const child = Bun.spawn([process.execPath, TARGET_SCRIPT, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return { stdout, stderr, code };
  }

  test("runs the checkout CLI with the prod config and ignores shell overrides", async () => {
    writeConfig(prodConfig(), "https://api.page-bin.com");

    const result = await runTarget(["prod", "version"], {
      XDG_CONFIG_HOME: join(dir, "config"),
      PAGEBIN_ENDPOINT: "http://127.0.0.1:1",
      PAGEBIN_CONFIG: join(dir, "nowhere.env"),
    });

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.stderr).toContain("ignoring PAGEBIN_ENDPOINT, PAGEBIN_CONFIG");
  });

  test("exits non-zero without running the CLI when the target config is wrong", async () => {
    writeConfig(prodConfig(), STAGE_ENDPOINT);

    const result = await runTarget(["prod", "version"], { XDG_CONFIG_HOME: join(dir, "config") });

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("refusing a non-production target");
  });
});
