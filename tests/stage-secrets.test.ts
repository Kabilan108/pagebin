import { describe, expect, test } from "bun:test";

import {
  PAGEBIN_SHELL_KEYS,
  formatStageEnv,
  generateStageSecrets,
  isCapabilityKey,
  parseStageEnv,
  previewSecrets,
} from "../scripts/stage-secrets";

const SESSION_SECRET = "s".repeat(43);

const CAPABILITY_KEY = Buffer.from("k".repeat(32)).toString("base64url");

const OLD_ENV_FILE = [
  "# Written by `bun run stage:up`",
  "PAGEBIN_ENDPOINT=https://feature.pagebin-stage.example.workers.dev",
  "PAGEBIN_PUBLISH_TOKEN=stage-token",
  `PAGEBIN_SESSION_SECRET=${SESSION_SECRET}`,
  "",
].join("\n");

describe("stage secrets", () => {
  test("generates a 32-byte base64url capability key with the other secrets", () => {
    const secrets = generateStageSecrets();

    expect(isCapabilityKey(secrets.capabilityKey)).toBe(true);
    expect(Buffer.from(secrets.capabilityKey, "base64url").byteLength).toBe(32);
    expect(generateStageSecrets().capabilityKey).not.toBe(secrets.capabilityKey);
  });

  test("passes the capability key to wrangler preview alongside the publish token and session secret", () => {
    expect(
      previewSecrets({ publishToken: "t", sessionSecret: SESSION_SECRET, capabilityKey: "c" }),
    ).toEqual({
      PAGEBIN_PUBLISH_TOKEN: "t",
      PAGEBIN_SESSION_SECRET: SESSION_SECRET,
      PAGEBIN_CAPABILITY_KEY: "c",
    });
  });

  test("keeps a stored capability key across re-runs", () => {
    const env = {
      endpoint: "https://feature.pagebin-stage.example.workers.dev",
      publishToken: "stage-token",
      sessionSecret: SESSION_SECRET,
      capabilityKey: CAPABILITY_KEY,
    };

    const file = formatStageEnv("feature", env);

    expect(file).toContain(`PAGEBIN_CAPABILITY_KEY=${CAPABILITY_KEY}\n`);
    expect(parseStageEnv(file)).toEqual({ env, addedCapabilityKey: false });
  });

  test("adds a capability key to an env file written before it existed", () => {
    const parsed = parseStageEnv(OLD_ENV_FILE);

    expect(parsed?.addedCapabilityKey).toBe(true);
    expect(parsed?.env.sessionSecret).toBe(SESSION_SECRET);
    expect(isCapabilityKey(parsed?.env.capabilityKey ?? "")).toBe(true);

    const invalid = parseStageEnv(`${OLD_ENV_FILE}PAGEBIN_CAPABILITY_KEY=short\n`);

    expect(invalid?.addedCapabilityKey).toBe(true);
    expect(invalid?.env.capabilityKey).not.toBe("short");
  });

  test("rejects env files without an endpoint, token, or long enough session secret", () => {
    expect(parseStageEnv(OLD_ENV_FILE.replace(/PAGEBIN_ENDPOINT=.*\n/, ""))).toBeNull();
    expect(parseStageEnv(OLD_ENV_FILE.replace(SESSION_SECRET, "short"))).toBeNull();
  });

  test("strips shell PageBin credentials, including the capability key, from stage children", () => {
    expect(PAGEBIN_SHELL_KEYS).toContain("PAGEBIN_CAPABILITY_KEY");
    expect(PAGEBIN_SHELL_KEYS).toContain("PAGEBIN_SESSION_SECRET");
  });
});
