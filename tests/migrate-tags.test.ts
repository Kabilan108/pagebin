import { describe, expect, test } from "bun:test";

import {
  isMetadataKey,
  type MigrationStore,
  migrateMetadataText,
  runMigration,
  type StoredText,
} from "../scripts/migrate-tags";
import { DASHBOARD_INDEX_KEY, LEGACY_DASHBOARD_INDEX_KEYS } from "../shared/dashboard-index";

class MemoryStore implements MigrationStore {
  readonly objects = new Map<string, StoredText>();
  readonly puts: string[] = [];
  private sequence = 0;
  // Simulates a concurrent Worker write landing between our read and our conditional write.
  racesBeforePut = new Map<string, number>();

  set(key: string, value: Record<string, unknown> | string): void {
    this.sequence += 1;
    this.objects.set(key, {
      text: typeof value === "string" ? value : JSON.stringify(value),
      etag: `e${this.sequence}`,
    });
  }

  async listKeys(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  async get(key: string): Promise<StoredText | null> {
    return this.objects.get(key) ?? null;
  }

  async putIfMatch(key: string, text: string, etag: string): Promise<boolean> {
    const races = this.racesBeforePut.get(key) ?? 0;

    if (races > 0) {
      this.racesBeforePut.set(key, races - 1);
      const current = this.objects.get(key)!;
      const concurrent = JSON.parse(current.text);
      concurrent.revision = (concurrent.revision ?? 1) + 1;
      this.set(key, concurrent);
    }

    if (this.objects.get(key)?.etag !== etag) return false;

    this.puts.push(key);
    this.set(key, text);

    return true;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  json(key: string): Record<string, unknown> {
    return JSON.parse(this.objects.get(key)!.text);
  }
}

const metadataKey = (id: string): string => `artifacts/${id}/metadata.json`;

describe("migrateMetadataText", () => {
  test("moves artifactType into tags, merging with existing tags", () => {
    const result = migrateMetadataText(
      JSON.stringify({
        id: "a",
        revision: 3,
        attributes: { title: "T", artifactType: "plan", tags: ["work", "plan"] },
      }),
    );

    expect(result).toEqual({
      status: "migrated",
      tags: ["work", "plan"],
      text: JSON.stringify({
        id: "a",
        revision: 3,
        attributes: { title: "T", tags: ["work", "plan"] },
      }),
    });
  });

  test("drops other without adding tags and is idempotent", () => {
    const first = migrateMetadataText(JSON.stringify({ attributes: { artifactType: "other" } }));

    expect(first).toEqual({ status: "migrated", tags: [], text: '{"attributes":{}}' });
    expect(first.status === "migrated" && migrateMetadataText(first.text)).toEqual({
      status: "unchanged",
    });
    expect(migrateMetadataText(JSON.stringify({ id: "no-attributes" }))).toEqual({
      status: "unchanged",
    });
  });

  test("reports malformed metadata instead of rewriting it", () => {
    expect(migrateMetadataText("{nope")).toEqual({ status: "malformed", reason: "invalid JSON" });
    expect(migrateMetadataText("[]")).toMatchObject({ status: "malformed" });
    expect(migrateMetadataText('{"attributes":"x"}')).toMatchObject({ status: "malformed" });
  });

  test("reports malformed attributes.tags instead of rewriting it, with or without artifactType", () => {
    for (const tags of [{}, "work", ["ok", 5], ["Bad Tag"]]) {
      expect(
        migrateMetadataText(JSON.stringify({ attributes: { artifactType: "plan", tags } })),
      ).toMatchObject({ status: "malformed", reason: expect.stringContaining("attributes.tags") });
      expect(migrateMetadataText(JSON.stringify({ attributes: { tags } }))).toMatchObject({
        status: "malformed",
      });
    }
  });

  test("selects only artifact metadata keys", () => {
    expect(isMetadataKey("artifacts/abc/metadata.json")).toBe(true);
    expect(isMetadataKey("artifacts/abc/review.json")).toBe(false);
    expect(isMetadataKey("artifacts/abc/nested/metadata.json")).toBe(false);
  });
});

describe("runMigration", () => {
  const seed = (): MemoryStore => {
    const store = new MemoryStore();

    store.set(metadataKey("legacy"), { id: "legacy", attributes: { artifactType: "review" } });
    store.set(metadataKey("other"), { id: "other", attributes: { artifactType: "other" } });
    store.set(metadataKey("done"), { id: "done", attributes: { tags: ["work"] } });
    store.set(metadataKey("broken"), "{not json");
    store.set("artifacts/legacy/review.json", { comments: [] });
    store.set(DASHBOARD_INDEX_KEY, { schemaVersion: 2 });

    for (const key of LEGACY_DASHBOARD_INDEX_KEYS) store.set(key, { schemaVersion: 1 });

    return store;
  };

  test("dry run reports changes without writing", async () => {
    const store = seed();
    const before = new Map(store.objects);
    const report = await runMigration(store, true);

    expect(report).toMatchObject({
      scanned: 4,
      migrated: [metadataKey("legacy"), metadataKey("other")],
      unchanged: 1,
      malformed: [metadataKey("broken")],
      conflicts: [],
      deletedIndexes: [],
    });
    expect(store.objects).toEqual(before);
  });

  test("rewrites legacy metadata, deletes every dashboard index, and is idempotent", async () => {
    const store = seed();
    const lines: string[] = [];
    const report = await runMigration(store, false, (line) => lines.push(line));

    expect(report.migrated).toEqual([metadataKey("legacy"), metadataKey("other")]);
    expect(store.json(metadataKey("legacy"))).toEqual({
      id: "legacy",
      attributes: { tags: ["review"] },
    });
    expect(store.json(metadataKey("other"))).toEqual({ id: "other", attributes: {} });
    expect(store.json(metadataKey("done"))).toEqual({ id: "done", attributes: { tags: ["work"] } });
    expect(store.objects.get(metadataKey("broken"))?.text).toBe("{not json");
    expect(report.deletedIndexes).toEqual([DASHBOARD_INDEX_KEY, ...LEGACY_DASHBOARD_INDEX_KEYS]);
    expect(store.objects.has(DASHBOARD_INDEX_KEY)).toBe(false);
    expect(lines).toContain(`migrated ${metadataKey("legacy")} -> tags [review]`);

    store.set(DASHBOARD_INDEX_KEY, { schemaVersion: 2 });
    const putsBefore = store.puts.length;
    const again = await runMigration(store, false);

    expect(again.migrated).toEqual([]);
    expect(store.puts.length).toBe(putsBefore);
    expect(again.deletedIndexes).toEqual([]);
    expect(store.objects.has(DASHBOARD_INDEX_KEY)).toBe(true);
  });

  test("re-reads and keeps concurrent writes when the ETag precondition fails", async () => {
    const store = new MemoryStore();

    store.set(metadataKey("busy"), {
      id: "busy",
      revision: 1,
      attributes: { artifactType: "plan" },
    });
    store.racesBeforePut.set(metadataKey("busy"), 1);

    const report = await runMigration(store, false);

    expect(report.migrated).toEqual([metadataKey("busy")]);
    expect(store.json(metadataKey("busy"))).toEqual({
      id: "busy",
      revision: 2,
      attributes: { tags: ["plan"] },
    });
  });

  test("skips and reports records with malformed tags without touching them", async () => {
    const store = new MemoryStore();
    const malformed = JSON.stringify({ id: "bad", attributes: { artifactType: "plan", tags: {} } });

    store.set(metadataKey("bad"), malformed);
    store.set(metadataKey("good"), { id: "good", attributes: { artifactType: "plan" } });

    const lines: string[] = [];
    const report = await runMigration(store, false, (line) => lines.push(line));

    expect(report.malformed).toEqual([metadataKey("bad")]);
    expect(report.migrated).toEqual([metadataKey("good")]);
    expect(store.objects.get(metadataKey("bad"))?.text).toBe(malformed);
    expect(store.puts).toEqual([metadataKey("good")]);
    expect(lines.some((line) => line.startsWith(`skip ${metadataKey("bad")}`))).toBe(true);
  });

  test("gives up after repeated conflicts and reports the key", async () => {
    const store = new MemoryStore();

    store.set(metadataKey("hot"), { id: "hot", attributes: { artifactType: "plan" } });
    store.racesBeforePut.set(metadataKey("hot"), 10);

    const report = await runMigration(store, false);

    expect(report.conflicts).toEqual([metadataKey("hot")]);
    expect(report.migrated).toEqual([]);
    expect(store.json(metadataKey("hot")).attributes).toEqual({ artifactType: "plan" });
  });
});
