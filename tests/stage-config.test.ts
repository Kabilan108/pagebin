import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { STAGE_WORKER, checkStageConfig, stageConfigProblems } from "../scripts/stage-config";

const ROOT = join(import.meta.dir, "..");

const PROD = { name: "pagebin", main: "worker/index.ts", compatibility_date: "2024-11-01" };

function safeStage(): Parameters<typeof stageConfigProblems>[0] {
  return {
    name: STAGE_WORKER,
    main: PROD.main,
    compatibility_date: PROD.compatibility_date,
    r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "pagebin-preview" }],
    vars: { PAGEBIN_STAGE_ADMIN: "1" },
    previews: {
      r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "pagebin-preview" }],
      vars: { PAGEBIN_STAGE_ADMIN: "1" },
    },
  };
}

describe("stageConfigProblems", () => {
  test("accepts the repository's stage config", () => {
    expect(checkStageConfig(ROOT)).toEqual([]);
  });

  test("accepts a minimal safe config", () => {
    expect(stageConfigProblems(safeStage(), PROD)).toEqual([]);
  });

  test("refuses the production Worker name", () => {
    const problems = stageConfigProblems({ ...safeStage(), name: "pagebin" }, PROD);

    expect(problems).toContain("name matches the production Worker pagebin");
  });

  test("refuses the production bucket in the base config or [previews]", () => {
    const prodBucket = [{ binding: "ARTIFACTS", bucket_name: "pagebin-artifacts" }];
    const stage = safeStage();

    expect(stageConfigProblems({ ...stage, r2_buckets: prodBucket }, PROD).join("\n")).toMatch(
      /base config binds R2 bucket pagebin-artifacts/,
    );

    expect(
      stageConfigProblems(
        { ...stage, previews: { ...stage.previews, r2_buckets: prodBucket } },
        PROD,
      ).join("\n"),
    ).toMatch(/\[previews\] binds R2 bucket pagebin-artifacts/);
  });

  test("refuses settings outside the allow-lists and production-only vars", () => {
    const stage = {
      ...safeStage(),
      routes: [{ pattern: "page-bin.com", custom_domain: true }],
      triggers: { crons: ["0 0 * * SUN"] },
      env: { prod: {} },
      kv_namespaces: [{ binding: "CACHE", id: "prod" }],
      vars: { PAGEBIN_GOOGLE_CLIENT_ID: "x", PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com" },
    };

    expect(stageConfigProblems(stage, PROD)).toEqual([
      "the base config sets routes, which Previews do not allow",
      "the base config sets triggers, which Previews do not allow",
      "the base config sets env, which Previews do not allow",
      "the base config sets kv_namespaces, which Previews do not allow",
      "the base config sets production-only var PAGEBIN_GOOGLE_CLIENT_ID",
      "the base config sets production-only var PAGEBIN_SESSION_COOKIE_DOMAIN",
    ]);
  });

  test("refuses bindings and routes added to [previews]", () => {
    const stage = safeStage();
    const previews = { ...stage.previews, services: [{ binding: "PROD", service: "pagebin" }] };

    expect(stageConfigProblems({ ...stage, previews }, PROD)).toEqual([
      "[previews] sets services, which Previews do not allow",
    ]);
  });

  test("refuses a Preview with no bucket binding", () => {
    const stage = safeStage();

    expect(stageConfigProblems({ ...stage, previews: { vars: {} } }, PROD)).toEqual([
      "[previews] binds no R2 bucket",
    ]);
  });

  test("the cleanup workflow deletes Previews of the stage Worker", () => {
    const workflow = readFileSync(
      join(ROOT, ".github", "workflows", "preview-cleanup.yml"),
      "utf8",
    );

    expect(workflow).toContain(`STAGE_WORKER: ${STAGE_WORKER}`);
    expect(workflow).not.toMatch(/workers\/workers\/pagebin\//);
  });
});
