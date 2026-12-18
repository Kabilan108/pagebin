export const TAG_LIMITS = {
  maxTags: 20,
  maxLength: 32,
} as const;

export const TAG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

// Values the retired `artifactType` attribute could hold, minus "other", which carried no meaning.
export const LEGACY_ARTIFACT_TYPES = [
  "plan",
  "report",
  "review",
  "explainer",
  "implementation-log",
] as const;

export type TagResult = { ok: true; tags: string[] } | { ok: false; error: string };

export type TagEdit = { set: string[] } | { add: string[]; remove: string[] };

export function normalizeTag(value: string): string {
  return value.trim().toLowerCase();
}

export function tagError(tag: string): string | null {
  if (tag === "") return "Tags must not be empty.";

  if (tag.length > TAG_LIMITS.maxLength) {
    return `Tag "${tag}" is longer than ${TAG_LIMITS.maxLength} characters.`;
  }

  if (!TAG_PATTERN.test(tag)) {
    return `Tag "${tag}" may contain only a-z, 0-9, "-" and "_", and must start with a letter or digit.`;
  }

  return null;
}

// Trims, lowercases, validates and deduplicates tags, keeping first-seen order.
export function normalizeTags(values: readonly string[]): TagResult {
  const tags: string[] = [];

  for (const value of values) {
    const tag = normalizeTag(value);
    const error = tagError(tag);

    if (error) return { ok: false, error };

    if (!tags.includes(tag)) tags.push(tag);
  }

  if (tags.length > TAG_LIMITS.maxTags) {
    return { ok: false, error: `An artifact can have at most ${TAG_LIMITS.maxTags} tags.` };
  }

  return { ok: true, tags };
}

// Splits comma-separated flag values ("work,report") and drops empty segments.
export function splitTagList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function applyTagEdit(current: readonly string[], edit: TagEdit): TagResult {
  if ("set" in edit) return normalizeTags(edit.set);

  const added = normalizeTags(edit.add);

  if (!added.ok) return added;

  const removed = normalizeTags(edit.remove);

  if (!removed.ok) return removed;

  const overlap = added.tags.find((tag) => removed.tags.includes(tag));

  if (overlap) return { ok: false, error: `Tag "${overlap}" cannot be both added and removed.` };

  const kept = current.filter((tag) => !removed.tags.includes(tag));

  return normalizeTags([...kept, ...added.tags]);
}

export function isLegacyArtifactType(
  value: string,
): value is (typeof LEGACY_ARTIFACT_TYPES)[number] {
  return LEGACY_ARTIFACT_TYPES.some((type) => type === value);
}

function isStoredString(value: unknown): value is string {
  return typeof value === "string";
}

// True when a stored `tags` value is exactly what the Worker writes: an array of valid tag names.
export function isStoredTagList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= TAG_LIMITS.maxTags &&
    value.every((tag) => isStoredString(tag) && tagError(tag) === null)
  );
}

// Reads a stored `tags` value without trusting it: keeps the valid names and drops the rest.
// Returns undefined when nothing valid remains, so readers never see a non-array.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the parser for stored JSON.
export function sanitizeStoredTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const tags: string[] = [];

  for (const item of value) {
    if (!isStoredString(item)) continue;

    const tag = normalizeTag(item);

    if (tagError(tag) === null && !tags.includes(tag)) tags.push(tag);
  }

  const kept = tags.slice(0, TAG_LIMITS.maxTags);

  return kept.length > 0 ? kept : undefined;
}

// Stored metadata JSON, read before it is trusted.
export interface LegacyTagAttributes {
  artifactType?: unknown;
  tags?: unknown;
}

export interface LegacyTagMigration {
  tags: string[] | undefined;
  changed: boolean;
}

// Folds a retired `artifactType` into `tags`. Returns the tags to store (undefined when none) and
// whether the attributes differed from that result. Idempotent: migrated input reports no change.
export function migrateLegacyArtifactType(attributes: LegacyTagAttributes): LegacyTagMigration {
  const existing = Array.isArray(attributes.tags) ? attributes.tags.filter(isStoredString) : [];
  const legacy = attributes.artifactType;
  const hadLegacyKey = Object.hasOwn(attributes, "artifactType");

  if (!hadLegacyKey) {
    return { tags: existing.length > 0 ? existing : undefined, changed: false };
  }

  const candidate =
    isStoredString(legacy) && isLegacyArtifactType(legacy) ? [...existing, legacy] : existing;

  const deduped = candidate.filter((tag, index) => candidate.indexOf(tag) === index);
  const tags = deduped.slice(0, TAG_LIMITS.maxTags);

  return { tags: tags.length > 0 ? tags : undefined, changed: true };
}
