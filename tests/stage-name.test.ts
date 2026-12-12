import { describe, expect, test } from "bun:test";

import { stageName, stageNameRefusal } from "../scripts/stage-name";

describe("stageName", () => {
  const cases: [input: string, expected: string][] = [
    ["feat/worker-previews", "feat-worker-previews"],
    ["t3/on-demand-worker-staging", "t3-on-demand-worker-staging"],
    ["Fix_Login--Page", "fix-login-page"],
    ["-leading/and/trailing-", "leading-and-trailing"],
    ["dependabot/npm_and_yarn/wrangler-4.173.1", "dependabot-npm-and-yarn-wrangler-4-173-1"],
  ];

  for (const [input, expected] of cases) {
    test(`maps ${input} to ${expected}`, () => {
      expect(stageName(input)).toBe(expected);
    });
  }

  test("truncates long names to 40 characters with a stable hash suffix", () => {
    const branch = "feature/a-very-long-branch-name-that-keeps-going-past-the-dns-label-budget";
    const name = stageName(branch);

    expect(name).toHaveLength(40);
    expect(name).toMatch(/^feature-a-very-long-branch-name-t-[0-9a-f]{6}$/);
    expect(stageName(branch)).toBe(name);
    expect(stageName(`${branch}-2`)).not.toBe(name);
  });
});

describe("stageNameRefusal", () => {
  const refused: [input: string, reason: RegExp][] = [
    ["main", /reserved for production/],
    ["Main", /reserved for production/],
    ["prod", /reserved for production/],
    ["production", /reserved for production/],
    ["///", /no letters or digits/],
  ];

  for (const [input, reason] of refused) {
    test(`refuses ${input}`, () => {
      expect(stageNameRefusal(stageName(input))).toMatch(reason);
    });
  }

  test("allows names that only contain a reserved word", () => {
    expect(stageNameRefusal(stageName("fix/prod-banner"))).toBeNull();
    expect(stageNameRefusal(stageName("main-menu"))).toBeNull();
  });
});
