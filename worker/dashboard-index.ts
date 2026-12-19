import type { ArtifactAttributes } from "../shared/attributes.ts";
import type { ContentKind } from "../shared/content.ts";
import type { DecisionValue, ReviewMode, ReviewRecord } from "../shared/review.ts";

import { DASHBOARD_INDEX_KEY } from "../shared/dashboard-index.ts";

export { DASHBOARD_INDEX_KEY };

export const DASHBOARD_INDEX_SCHEMA_VERSION = 2;

const REVIEW_READ_CONCURRENCY = 6;

const INDEX_WRITE_ATTEMPTS = 5;

const INDEX_CONTENT_TYPE = "application/json; charset=utf-8";

export interface ReviewCountsSummary {
  commentCount: number;
  openCommentCount: number;
  addressedCommentCount: number;
  decisionCount: number;
  answeredDecisionCount: number;
}

export interface DashboardVersionSummary {
  version: number;
  size: number;
  createdAt: string;
  contentSha256: string | null;
  current: boolean;
}

export interface DashboardIndexEntry extends ReviewCountsSummary {
  id: string;
  filename: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  sandbox: "standard" | "strict";
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  contentSha256: string | null;
  visibility: "link" | "owner";
  shareExpiresAt: string | null;
  archived: boolean;
  attributes: ArtifactAttributes;
  kind: ContentKind;
  contentType: string;
  fileCount: number;
  linkRecoverable: boolean;
  version: number;
  versions: DashboardVersionSummary[];
  watchLeaseUntil: string | null;
  reviewRev?: number | undefined;
  watchLeaseUpdatedAt?: string | undefined;
  thumbnailVersion?: string | undefined;
  mediaDuration?: number | undefined;
}

export interface DashboardIndex {
  schemaVersion: typeof DASHBOARD_INDEX_SCHEMA_VERSION;
  updatedAt: string;
  entries: Record<string, DashboardIndexEntry>;
}

export const EMPTY_REVIEW_COUNTS: ReviewCountsSummary = {
  commentCount: 0,
  openCommentCount: 0,
  addressedCommentCount: 0,
  decisionCount: 0,
  answeredDecisionCount: 0,
};

function canonicalDecisionValue(value: DecisionValue | undefined): DecisionValue {
  return Array.isArray(value) ? [...value].sort() : (value ?? null);
}

export function summarizeReviewRecord(record: ReviewRecord, mode: ReviewMode): ReviewCountsSummary {
  const commentCount = record.comments.length;

  const openCommentCount = record.comments.filter(
    (comment) => comment.status !== "addressed",
  ).length;

  const decisions = mode === "shared" ? [] : record.decisions;

  const answeredDecisionCount = decisions.filter(
    (decision) =>
      decision.interacted ||
      decision.controls.some(
        (control) =>
          !control.name.endsWith(":note") &&
          JSON.stringify(canonicalDecisionValue(decision.values[control.name])) !==
            JSON.stringify(canonicalDecisionValue(control.default)),
      ),
  ).length;

  return {
    commentCount,
    openCommentCount,
    addressedCommentCount: commentCount - openCommentCount,
    decisionCount: decisions.length,
    answeredDecisionCount,
  };
}

function isJsonObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDashboardIndex(value: unknown): value is DashboardIndex {
  // Only the Worker writes index entries. Validate the versioned envelope.
  return (
    isJsonObject(value) &&
    "schemaVersion" in value &&
    value.schemaVersion === DASHBOARD_INDEX_SCHEMA_VERSION &&
    "entries" in value &&
    isJsonObject(value.entries)
  );
}

export async function readDashboardIndex(
  bucket: R2Bucket,
): Promise<{ index: DashboardIndex; etag: string } | null> {
  const stored = await bucket.get(DASHBOARD_INDEX_KEY);

  if (!stored) return null;

  const serialized = await stored.text();

  let index: unknown;

  try {
    index = JSON.parse(serialized);
  } catch (error) {
    console.error("Unable to parse the dashboard index.", error);

    return null;
  }

  if (!isDashboardIndex(index)) {
    console.error("Invalid dashboard index schema.");

    return null;
  }

  return { index, etag: stored.etag };
}

export interface ReviewReadForIndex {
  record: ReviewRecord;
  etag: string;
}

export interface RebuildDashboardIndexOptions {
  readReviewRecord?: (id: string) => Promise<ReviewReadForIndex | null>;
  verifySnapshot?: () => Promise<boolean>;
}

// The review reader should return null for missing or invalid records.
export async function rebuildDashboardIndex(
  bucket: R2Bucket,
  entries: DashboardIndexEntry[],
  options: RebuildDashboardIndexOptions = {},
): Promise<{ index: DashboardIndex; stale: boolean; etag: string | null }> {
  const summaries = [...entries];

  if (options.readReviewRecord) {
    let nextIndex = 0;

    const readNext = async (): Promise<void> => {
      while (nextIndex < entries.length) {
        const position = nextIndex;
        nextIndex += 1;
        const entry = entries[position];

        if (!entry?.review || entry.kind !== "document") continue;

        let loaded: ReviewReadForIndex | null;

        try {
          loaded = await options.readReviewRecord!(entry.id);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;

          console.error(`Unable to parse the review for ${entry.id}.`, error);
          continue;
        }

        if (loaded) {
          summaries[position] = {
            ...entry,
            ...summarizeReviewRecord(loaded.record, entry.reviewMode),
            reviewRev: loaded.record.rev ?? 0,
          };
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(REVIEW_READ_CONCURRENCY, entries.length) }, readNext),
    );
  }

  const index: DashboardIndex = {
    schemaVersion: DASHBOARD_INDEX_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    entries: Object.fromEntries(summaries.map((entry) => [entry.id, entry])),
  };

  if (options.verifySnapshot && !(await options.verifySnapshot())) {
    return { index, stale: true, etag: null };
  }

  const written = await bucket.put(DASHBOARD_INDEX_KEY, JSON.stringify(index), {
    httpMetadata: { contentType: INDEX_CONTENT_TYPE },
    onlyIf: { etagDoesNotMatch: "*" },
  });

  if (written !== null && options.verifySnapshot && !(await options.verifySnapshot())) {
    // A mutation landed between our scan and the write; drop our snapshot so warm reads never serve stale state.
    await bucket.delete(DASHBOARD_INDEX_KEY).catch((error) => {
      console.error("Failed to remove a stale dashboard index snapshot.", error);
    });

    return { index, stale: true, etag: null };
  }

  return { index, stale: false, etag: written?.etag ?? null };
}

export async function mutateDashboardIndex(
  bucket: R2Bucket,
  mutator: (entries: Record<string, DashboardIndexEntry>) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < INDEX_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, (15 + Math.random() * 35) * attempt));
    }

    const current = await readDashboardIndex(bucket);

    // Only a full rebuild can create the index.
    if (!current) return;

    const entries = { ...current.index.entries };

    if (!mutator(entries)) return;

    const index: DashboardIndex = {
      ...current.index,
      updatedAt: new Date().toISOString(),
      entries,
    };

    const result = await bucket.put(DASHBOARD_INDEX_KEY, JSON.stringify(index), {
      httpMetadata: { contentType: INDEX_CONTENT_TYPE },
      onlyIf: { etagMatches: current.etag },
    });

    if (result !== null) return;
  }

  await bucket.delete(DASHBOARD_INDEX_KEY);
}

export async function upsertDashboardIndexEntry(
  bucket: R2Bucket,
  entry: DashboardIndexEntry,
  options?: { preserveReviewCounts?: boolean; requireExisting?: boolean },
): Promise<void> {
  await mutateDashboardIndex(bucket, (entries) => {
    const existing = Object.hasOwn(entries, entry.id) ? entries[entry.id] : undefined;

    if (options?.requireExisting && !existing) {
      return false;
    }

    if (existing && existing.revision > entry.revision) {
      return false;
    }

    const keepExistingReview =
      existing !== undefined &&
      (options?.preserveReviewCounts !== false ||
        (entry.reviewRev !== undefined &&
          existing.reviewRev !== undefined &&
          entry.reviewRev < existing.reviewRev));

    const keepExistingLease =
      existing !== undefined &&
      existing.watchLeaseUpdatedAt !== undefined &&
      (entry.watchLeaseUpdatedAt === undefined ||
        entry.watchLeaseUpdatedAt < existing.watchLeaseUpdatedAt);

    const entryMediaVersion = entry.contentSha256 ?? String(entry.revision);

    const keepExistingThumbnail =
      existing !== undefined &&
      entry.thumbnailVersion === undefined &&
      existing.thumbnailVersion !== undefined &&
      existing.thumbnailVersion === entryMediaVersion;

    entries[entry.id] = {
      ...entry,
      ...(keepExistingReview
        ? {
            commentCount: existing.commentCount,
            openCommentCount: existing.openCommentCount,
            addressedCommentCount: existing.addressedCommentCount,
            decisionCount: existing.decisionCount,
            answeredDecisionCount: existing.answeredDecisionCount,
            ...(existing.reviewRev === undefined ? {} : { reviewRev: existing.reviewRev }),
          }
        : {}),
      ...(keepExistingLease
        ? {
            watchLeaseUntil: existing.watchLeaseUntil,
            watchLeaseUpdatedAt: existing.watchLeaseUpdatedAt,
          }
        : {}),
      ...(keepExistingThumbnail
        ? {
            thumbnailVersion: existing.thumbnailVersion,
            ...(existing.mediaDuration === undefined
              ? {}
              : { mediaDuration: existing.mediaDuration }),
          }
        : {}),
    };

    return true;
  });
}

export async function removeDashboardIndexEntry(bucket: R2Bucket, id: string): Promise<void> {
  await mutateDashboardIndex(bucket, (entries) => Object.hasOwn(entries, id) && delete entries[id]);
}

export async function updateDashboardIndexReviewCounts(
  bucket: R2Bucket,
  id: string,
  counts: ReviewCountsSummary,
  reviewRev?: number,
): Promise<void> {
  await mutateDashboardIndex(bucket, (entries) => {
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;

    if (!entry) return false;

    if (reviewRev !== undefined && entry.reviewRev !== undefined && reviewRev < entry.reviewRev) {
      return false;
    }

    entries[id] = {
      ...entry,
      ...counts,
      ...(reviewRev === undefined ? {} : { reviewRev }),
    };

    return true;
  });
}

export async function updateDashboardIndexWatchLease(
  bucket: R2Bucket,
  id: string,
  watchLeaseUntil: string | null,
  updatedAt?: string,
): Promise<void> {
  await mutateDashboardIndex(bucket, (entries) => {
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;

    if (!entry) return false;

    if (
      updatedAt !== undefined &&
      entry.watchLeaseUpdatedAt !== undefined &&
      updatedAt < entry.watchLeaseUpdatedAt
    ) {
      return false;
    }

    if (
      entry.watchLeaseUntil === watchLeaseUntil &&
      (updatedAt === undefined || entry.watchLeaseUpdatedAt === updatedAt)
    ) {
      return false;
    }

    entries[id] = {
      ...entry,
      watchLeaseUntil,
      ...(updatedAt === undefined ? {} : { watchLeaseUpdatedAt: updatedAt }),
    };

    return true;
  });
}

export async function updateDashboardIndexThumbnail(
  bucket: R2Bucket,
  id: string,
  thumbnailVersion: string,
  mediaDuration?: number,
): Promise<void> {
  await mutateDashboardIndex(bucket, (entries) => {
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;

    if (!entry) return false;

    const currentVersion = entry.contentSha256 ?? String(entry.revision);

    if (currentVersion !== thumbnailVersion) {
      return false;
    }

    const nextDuration = mediaDuration ?? entry.mediaDuration;

    if (entry.thumbnailVersion === thumbnailVersion && entry.mediaDuration === nextDuration) {
      return false;
    }

    entries[id] = {
      ...entry,
      thumbnailVersion,
      ...(nextDuration === undefined ? {} : { mediaDuration: nextDuration }),
    };

    return true;
  });
}
