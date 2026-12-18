import { describe, expect, test } from "bun:test";

import { contentKind } from "../shared/content";
import {
  applyTagEdit,
  isStoredTagList,
  migrateLegacyArtifactType,
  normalizeTags,
  sanitizeStoredTags,
  splitTagList,
  TAG_LIMITS,
  tagError,
} from "../shared/tags";

describe("contentKind", () => {
  test("gives PDFs their own kind apart from HTML documents and other files", () => {
    expect(contentKind("application/pdf")).toBe("pdf");
    expect(contentKind("text/html; charset=utf-8")).toBe("document");
    expect(contentKind("application/zip")).toBe("file");
    expect(contentKind("image/png")).toBe("image");
    expect(contentKind("video/mp4")).toBe("video");
    expect(contentKind("audio/mpeg")).toBe("audio");
  });
});

describe("tag rules", () => {
  test("trims, lowercases, and deduplicates in first-seen order", () => {
    expect(normalizeTags([" Work ", "q3", "WORK", "client_a", "x-1"])).toEqual({
      ok: true,
      tags: ["work", "q3", "client_a", "x-1"],
    });
  });

  test("rejects empty, malformed, and overlong tags with a message naming the tag", () => {
    expect(tagError("")).toBe("Tags must not be empty.");
    expect(tagError("-lead")).toContain('Tag "-lead"');
    expect(tagError("has space")).toContain("may contain only");
    expect(tagError("emoji🙂")).not.toBeNull();
    expect(tagError("a".repeat(TAG_LIMITS.maxLength))).toBeNull();
    expect(tagError("a".repeat(TAG_LIMITS.maxLength + 1))).toContain("longer than 32");
    expect(normalizeTags(["ok", "Not ok"])).toEqual({
      ok: false,
      error:
        'Tag "not ok" may contain only a-z, 0-9, "-" and "_", and must start with a letter or digit.',
    });
  });

  test("caps an artifact at 20 tags after deduplication", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `t${i}`);

    expect(normalizeTags([...twenty, "T0"]).ok).toBe(true);
    expect(normalizeTags([...twenty, "t20"])).toEqual({
      ok: false,
      error: "An artifact can have at most 20 tags.",
    });
  });

  test("splits comma-separated flag values and drops empty segments", () => {
    expect(splitTagList("work, q3,,report ")).toEqual(["work", "q3", "report"]);
    expect(splitTagList(" , ")).toEqual([]);
  });

  test("applies replace and add/remove edits", () => {
    expect(applyTagEdit(["a", "b"], { set: ["C"] })).toEqual({ ok: true, tags: ["c"] });
    expect(applyTagEdit(["a", "b"], { add: ["c", "a"], remove: ["b", "missing"] })).toEqual({
      ok: true,
      tags: ["a", "c"],
    });
    expect(applyTagEdit(["a"], { add: ["x"], remove: ["X"] })).toEqual({
      ok: false,
      error: 'Tag "x" cannot be both added and removed.',
    });
    expect(
      applyTagEdit(
        Array.from({ length: 20 }, (_, i) => `t${i}`),
        { add: ["one-more"], remove: [] },
      ).ok,
    ).toBe(false);
  });
});

describe("migrateLegacyArtifactType", () => {
  test("folds a meaningful type into tags and drops other", () => {
    expect(migrateLegacyArtifactType({ artifactType: "plan" })).toEqual({
      tags: ["plan"],
      changed: true,
    });
    expect(migrateLegacyArtifactType({ artifactType: "report", tags: ["work", "report"] })).toEqual(
      {
        tags: ["work", "report"],
        changed: true,
      },
    );
    expect(migrateLegacyArtifactType({ artifactType: "other" })).toEqual({
      tags: undefined,
      changed: true,
    });
    expect(migrateLegacyArtifactType({ artifactType: 7, tags: ["work"] })).toEqual({
      tags: ["work"],
      changed: true,
    });
  });

  test("reports no change once migrated", () => {
    expect(migrateLegacyArtifactType({ tags: ["plan"] })).toEqual({
      tags: ["plan"],
      changed: false,
    });
    expect(migrateLegacyArtifactType({})).toEqual({ tags: undefined, changed: false });
  });
});

describe("stored tag values", () => {
  test("accepts only arrays of valid tag names as well-formed", () => {
    expect(isStoredTagList(["work", "q3"])).toBe(true);
    expect(isStoredTagList([])).toBe(true);

    for (const value of [{}, "work", null, ["ok", 5], ["Bad Tag"], ["Work"]]) {
      expect(isStoredTagList(value)).toBe(false);
    }

    expect(isStoredTagList(Array.from({ length: 21 }, (_, i) => `t${i}`))).toBe(false);
  });

  test("sanitizes malformed values without throwing", () => {
    expect(sanitizeStoredTags({})).toBeUndefined();
    expect(sanitizeStoredTags("work")).toBeUndefined();
    expect(sanitizeStoredTags([5, null, "Bad Tag"])).toBeUndefined();
    expect(sanitizeStoredTags(["ok", 5, "OK", " q3 ", "Bad Tag"])).toEqual(["ok", "q3"]);
    expect(sanitizeStoredTags(Array.from({ length: 25 }, (_, i) => `t${i}`))).toHaveLength(
      TAG_LIMITS.maxTags,
    );
  });
});
