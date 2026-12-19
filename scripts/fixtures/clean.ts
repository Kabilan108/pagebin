import { type ContentFile, manifestSource } from "../../shared/content.ts";
import {
  artifactPrefix,
  type BundleArtifact,
  encodeJson,
  type ExpiryClass,
  FixtureError,
  isJsonObject,
  isNumber,
  isString,
  type JsonObject,
  type JsonValue,
  type ObjectRecord,
  parseJsonObject,
  sha256Hex,
} from "./lib.ts";

// Fields the Worker writes into metadata.json (ArtifactMetadata in worker/index.ts). Anything
// else stops the export, so a new credential-bearing field cannot slip into a bundle unnoticed.
const METADATA_KEYS = new Set([
  "id",
  "filename",
  "tokenHash",
  "createdAt",
  "updatedAt",
  "expiresAt",
  "sandbox",
  "review",
  "reviewMode",
  "visibility",
  "shareExpiresAt",
  "archived",
  "size",
  "revision",
  "contentKey",
  "contentSha256",
  "versions",
  "currentVersion",
  "deletedAt",
  "attributes",
]);

// Capability fields: the AES-GCM sealed viewer token. Dropped outright.
const METADATA_CAPABILITY_KEYS = new Set(["encryptedToken"]);

// "status" is a legacy attribute that normalizeMetadata discards on read; "artifactType" is the
// pre-tags attribute it folds into "tags".
const ATTRIBUTE_KEYS = new Set([
  "title",
  "project",
  "repo",
  "sourceHost",
  "gitBranch",
  "gitCommit",
  "sourcePath",
  "artifactType",
  "tags",
  "agent",
  "status",
]);

const VERSION_KEYS = new Set([
  "manifest",
  "filename",
  "version",
  "contentKey",
  "contentSha256",
  "size",
  "createdAt",
]);

const FUTURE_EXPIRY_DAYS = 30;

// A path separator as published content may spell it: plain, JSON-escaped, percent-encoded or
// as an HTML entity.
const SEP = String.raw`(?:/|\\/|%2[Ff]|&#[xX]2[Ff];|&#47;)`;

const ID = "[A-Za-z0-9_-]{16,64}";

// /p|raw|download|frame/<id>/<token> and the viewer review API path carry a live viewer token
// (group 2). Published HTML sometimes links other production artifacts this way.
const CAPABILITY_LINK_PATTERN = new RegExp(
  `(${SEP}(?:p|raw|download|frame|api${SEP}artifacts${SEP}${ID}${SEP}review)${SEP}(?:${ID}${SEP})?)([A-Za-z0-9_-]{40,})`,
  "g",
);

const REDACTED_TOKEN = "redacted-capability";

export interface CleanedArtifact {
  artifact: Omit<BundleArtifact, "source" | "note">;
  objects: ObjectRecord[];
  dropped: string[];
  missing: string[];
  redactedLinks: number;
  capabilityLinks: number;
}

function stringField(object: JsonObject, key: string): string | null {
  const value = object[key];

  return isString(value) ? value : null;
}

function numberField(object: JsonObject, key: string): number | null {
  const value = object[key];

  return isNumber(value) ? value : null;
}

function objectArray(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function assertKnownKeys(object: JsonObject, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(object).filter((key) => !allowed.has(key));

  if (unknown.length > 0) {
    throw new FixtureError(`${label} has unrecognized fields: ${unknown.join(", ")}`);
  }
}

// Mirrors the keys cleanupOrphanedContent keeps: the head plus everything versions[] references.
export function referencedContentKeys(id: string, metadata: JsonObject): string[] {
  const prefix = artifactPrefix(id);
  const keys = new Set<string>([stringField(metadata, "contentKey") ?? `${prefix}index.html`]);

  for (const version of objectArray(metadata.versions)) {
    const contentKey = stringField(version, "contentKey");

    if (contentKey) keys.add(contentKey);

    const manifest = isJsonObject(version.manifest) ? version.manifest : null;

    for (const file of objectArray(manifest?.files)) {
      const objectKey = stringField(file, "objectKey");

      if (objectKey) keys.add(objectKey);
    }
  }

  for (const key of keys) {
    if (!key.startsWith(prefix)) {
      throw new FixtureError(`${id}: metadata references ${key} outside ${prefix}`);
    }
  }

  return [...keys];
}

export function cleanMetadata(id: string, metadata: JsonObject, tokenHash: string): JsonObject {
  if (metadata.id !== id)
    throw new FixtureError(`${id}: metadata.json names id ${String(metadata.id)}`);

  assertKnownKeys(
    metadata,
    new Set([...METADATA_KEYS, ...METADATA_CAPABILITY_KEYS]),
    `${id} metadata.json`,
  );

  const cleaned: JsonObject = {};

  for (const [key, value] of Object.entries(metadata)) {
    if (!METADATA_CAPABILITY_KEYS.has(key)) cleaned[key] = value;
  }

  cleaned.tokenHash = tokenHash;

  if (metadata.attributes !== undefined) {
    if (!isJsonObject(metadata.attributes)) {
      throw new FixtureError(`${id}: attributes is not an object`);
    }

    assertKnownKeys(metadata.attributes, ATTRIBUTE_KEYS, `${id} attributes`);
  }

  for (const version of objectArray(metadata.versions)) {
    assertKnownKeys(version, VERSION_KEYS, `${id} versions[]`);
  }

  return cleaned;
}

interface ReviewCounts {
  comments: number;
  replies: number;
}

export interface CleanedReview {
  review: JsonObject;
  counts: ReviewCounts;
}

function placeholderAuthor(
  author: JsonValue | undefined,
  reviewers: Map<string, number>,
): JsonValue | undefined {
  if (!isJsonObject(author)) return undefined;

  if (author.kind === "publisher") return { kind: "publisher", id: "publisher", name: "Publisher" };

  const original = `${String(author.id)}:${String(author.name)}`;
  let number = reviewers.get(original);

  if (number === undefined) {
    number = reviewers.size + 1;
    reviewers.set(original, number);
  }

  return { kind: "reviewer", id: `seed-reviewer-${number}`, name: `Reviewer ${number}` };
}

function cleanReviewItem(item: JsonObject, reviewers: Map<string, number>): JsonObject {
  const cleaned: JsonObject = {};

  for (const [key, value] of Object.entries(item)) {
    if (key === "authorKeyHash" || key === "author" || key === "replies") continue;

    cleaned[key] = value;
  }

  const author = placeholderAuthor(item.author, reviewers);

  if (author !== undefined) cleaned.author = author;

  return cleaned;
}

// Drops every authorKeyHash (the edit-ownership proof) and replaces reviewer identities, whose
// ids embed a prefix of that hash, with stable "Reviewer N" placeholders.
export function cleanReview(id: string, stored: JsonObject): CleanedReview {
  const review = isJsonObject(stored.review) ? stored.review : stored;
  const reviewers = new Map<string, number>();
  const counts: ReviewCounts = { comments: 0, replies: 0 };

  if (!Array.isArray(review.comments))
    throw new FixtureError(`${id}: review.json has no comments array`);

  const comments = objectArray(review.comments).map((comment) => {
    counts.comments += 1;

    const cleaned = cleanReviewItem(comment, reviewers);

    if (comment.replies !== undefined) {
      cleaned.replies = objectArray(comment.replies).map((reply) => {
        counts.replies += 1;

        return cleanReviewItem(reply, reviewers);
      });
    }

    return cleaned;
  });

  return { review: { ...review, comments }, counts };
}

// Latin-1 maps every byte to one code unit, so matching and replacing ASCII links never
// changes a file's length, BOM or non-UTF-8 bytes.
function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

// Scans every object regardless of content type, so a mislabeled file cannot hide a token.
export function countCapabilityLinks(objects: ObjectRecord[]): number {
  let count = 0;

  for (const object of objects) {
    for (const match of latin1(object.bytes).matchAll(CAPABILITY_LINK_PATTERN)) {
      if (!match[2]?.startsWith(REDACTED_TOKEN)) count += 1;
    }
  }

  return count;
}

export interface Redaction {
  bytes: Uint8Array;
  count: number;
}

// Same-length replacement keeps every recorded size valid; only hashes need recomputing.
export function redactCapabilityLinks(bytes: Uint8Array): Redaction {
  let count = 0;

  const text = latin1(bytes).replace(
    CAPABILITY_LINK_PATTERN,
    (match, path: string, token: string) => {
      if (token.startsWith(REDACTED_TOKEN)) return match;

      count += 1;

      return `${path}${REDACTED_TOKEN.padEnd(token.length, "x").slice(0, token.length)}`;
    },
  );

  return count === 0
    ? { bytes, count }
    : { bytes: new Uint8Array(Buffer.from(text, "latin1")), count };
}

function manifestFiles(manifest: JsonObject): ContentFile[] {
  return objectArray(manifest.files).map((file) => {
    const { path, contentType, size, sha256 } = file;

    if (!isString(path) || !isString(contentType) || !isNumber(size) || !isString(sha256)) {
      throw new FixtureError("manifest file entry is malformed");
    }

    return { path, contentType, size, sha256 };
  });
}

export interface Rehash {
  metadata: JsonObject;
  // Manifest versions store their manifest at contentKey; these need rewriting to match.
  manifests: Map<string, JsonObject>;
}

// Recomputes the hashes the Worker records for rewritten content: a file's sha256, the
// manifestSource hash a manifest version uses as contentSha256, and the head contentSha256.
export function rehashContent(metadata: JsonObject, changed: Map<string, string>): Rehash {
  // SAFETY: structuredClone of a JSON object yields the same JSON structure.
  const updated = structuredClone(metadata) as JsonObject;
  const headKey = stringField(updated, "contentKey");
  const manifests = new Map<string, JsonObject>();
  let headRewritten = false;

  const replaceHead = (key: string | null, previous: JsonValue | undefined, next: string): void => {
    if (key === null || key !== headKey) return;

    headRewritten = true;

    if (updated.contentSha256 === previous) updated.contentSha256 = next;
  };

  for (const version of objectArray(updated.versions)) {
    const manifest = isJsonObject(version.manifest) ? version.manifest : null;
    const previous = version.contentSha256;

    if (manifest) {
      let touched = false;

      for (const file of objectArray(manifest.files)) {
        const next = isString(file.objectKey) ? changed.get(file.objectKey) : undefined;

        if (next) {
          file.sha256 = next;
          touched = true;
        }
      }

      if (!touched || !isString(manifest.entrypoint)) continue;

      const next = sha256Hex(manifestSource(manifest.entrypoint, manifestFiles(manifest)));

      const manifestKey = stringField(version, "contentKey");

      manifest.sha256 = next;
      version.contentSha256 = next;

      if (manifestKey) manifests.set(manifestKey, manifest);

      replaceHead(manifestKey, previous, next);
    } else {
      const key = stringField(version, "contentKey");
      const next = key ? changed.get(key) : undefined;

      if (!next) continue;

      version.contentSha256 = next;
      replaceHead(key, previous, next);
    }
  }

  // Legacy metadata, or a head no versions[] entry references (normalizeMetadata heals those).
  const unversionedHead = headKey ? changed.get(headKey) : undefined;

  if (unversionedHead && !headRewritten && isString(updated.contentSha256)) {
    updated.contentSha256 = unversionedHead;
  }

  return { metadata: updated, manifests };
}

function contentKindLabel(metadata: JsonObject): string {
  const versions = objectArray(metadata.versions);
  const current = numberField(metadata, "currentVersion");
  const head = versions.find((entry) => entry.version === current) ?? versions.at(-1);
  const manifest = head && isJsonObject(head.manifest) ? head.manifest : null;
  const filename = stringField(metadata, "filename") ?? "";

  if (!manifest) return filename.toLowerCase().endsWith(".md") ? "markdown" : "html";

  const files = objectArray(manifest.files);
  const entry = files.find((file) => file.path === manifest.entrypoint);
  const type = entry ? (stringField(entry, "contentType") ?? "") : "";

  if (type.startsWith("text/html")) return files.length > 1 ? "site" : "html";

  if (type === "application/pdf") return "pdf";

  for (const media of ["image", "video", "audio"]) {
    if (type.startsWith(`${media}/`)) return media;
  }

  return "file";
}

function expiryClass(expiresAt: JsonValue | undefined, now: number): ExpiryClass {
  if (!isString(expiresAt)) return "never";

  return Date.parse(expiresAt) <= now ? "past" : "future";
}

// Same defaults as normalizeMetadata: review is on unless stored false, and mode is owner
// unless stored shared.
function effectiveReviewMode(metadata: JsonObject): string | null {
  if (metadata.review === false) return null;

  return metadata.reviewMode === "shared" ? "shared" : "owner";
}

// The objects the Worker reads for an artifact: metadata, review, thumbnail and every content
// key metadata references. Everything else under the prefix (watch-lease.json, upload
// sessions, orphaned content) stays behind.
export function selectArtifactKeys(id: string, metadata: JsonObject, listed: string[]): string[] {
  const prefix = artifactPrefix(id);
  const present = new Set(listed);

  const wanted = [
    `${prefix}metadata.json`,
    `${prefix}review.json`,
    `${prefix}thumbnail`,
    ...referencedContentKeys(id, metadata),
  ];

  return wanted.filter((key) => present.has(key));
}

// Rewrites the credential-bearing objects of one artifact. `listed` is every key under the
// artifact prefix; `objects` holds the selectArtifactKeys subset that was downloaded.
export function cleanArtifact(
  id: string,
  listed: string[],
  objects: ObjectRecord[],
  testToken: string,
  now: number,
): CleanedArtifact {
  const prefix = artifactPrefix(id);

  for (const key of [...listed, ...objects.map((object) => object.key)]) {
    if (!key.startsWith(prefix)) throw new FixtureError(`${id}: ${key} is outside ${prefix}`);
  }

  const byKey = new Map(objects.map((object) => [object.key, object]));
  const metadataObject = byKey.get(`${prefix}metadata.json`);

  if (!metadataObject) throw new FixtureError(`${id}: metadata.json is missing`);

  const metadata = parseJsonObject(metadataObject.bytes, `${id} metadata.json`);
  const headKey = stringField(metadata, "contentKey") ?? `${prefix}index.html`;
  const kept: ObjectRecord[] = [];
  const missing: string[] = [];
  const rehashed = new Map<string, string>();
  let redactedLinks = 0;

  for (const key of referencedContentKeys(id, metadata)) {
    const object = byKey.get(key);

    if (!object) {
      if (key === headKey) throw new FixtureError(`${id}: current content ${key} is missing`);

      missing.push(key);
      continue;
    }

    const redaction = redactCapabilityLinks(object.bytes);

    if (redaction.count > 0) {
      redactedLinks += redaction.count;
      rehashed.set(key, sha256Hex(redaction.bytes));
    }

    kept.push({ ...object, bytes: redaction.bytes });
  }

  const rehash: Rehash =
    rehashed.size > 0 ? rehashContent(metadata, rehashed) : { metadata, manifests: new Map() };

  const hashedMetadata = rehash.metadata;
  const cleanedMetadata = cleanMetadata(id, hashedMetadata, sha256Hex(testToken));

  for (const [index, object] of kept.entries()) {
    const manifest = rehash.manifests.get(object.key);

    if (manifest) kept[index] = { ...object, bytes: encodeJson(manifest) };
  }

  kept.unshift({ ...metadataObject, bytes: encodeJson(cleanedMetadata) });

  const thumbnail = byKey.get(`${prefix}thumbnail`);

  if (thumbnail) {
    const matchedHead = thumbnail.customMetadata.version === metadata.contentSha256;
    const version = hashedMetadata.contentSha256;

    kept.push(
      matchedHead && isString(version)
        ? { ...thumbnail, customMetadata: { ...thumbnail.customMetadata, version } }
        : thumbnail,
    );
  }

  const reviewObject = byKey.get(`${prefix}review.json`);
  let counts: ReviewCounts = { comments: 0, replies: 0 };

  if (reviewObject) {
    const cleaned = cleanReview(id, parseJsonObject(reviewObject.bytes, `${id} review.json`));
    const redaction = redactCapabilityLinks(encodeJson(cleaned.review));

    counts = cleaned.counts;
    redactedLinks += redaction.count;
    kept.push({ ...reviewObject, bytes: redaction.bytes });
  }

  const keptKeys = new Set(kept.map((object) => object.key));
  const expiry = expiryClass(metadata.expiresAt, now);
  const attributes = isJsonObject(metadata.attributes) ? metadata.attributes : {};

  return {
    artifact: {
      id,
      kind: contentKindLabel(metadata),
      filename: stringField(metadata, "filename") ?? "",
      title: stringField(attributes, "title"),
      sandbox: stringField(metadata, "sandbox") ?? "standard",
      reviewMode: effectiveReviewMode(metadata),
      versions: objectArray(metadata.versions).length,
      currentVersion: numberField(metadata, "currentVersion"),
      comments: counts.comments,
      replies: counts.replies,
      expiry,
      expiresInDays: expiry === "future" ? FUTURE_EXPIRY_DAYS : null,
      testToken,
    },
    objects: kept,
    dropped: listed.filter((key) => !keptKeys.has(key)),
    missing,
    redactedLinks,
    capabilityLinks: countCapabilityLinks(kept),
  };
}

// Rewrites expiresAt so artifacts exported with a future expiry stay unexpired when seeded.
export function rebaseExpiry(bytes: Uint8Array, expiresInDays: number, now: number): Uint8Array {
  const metadata = parseJsonObject(bytes, "metadata.json");

  metadata.expiresAt = new Date(now + expiresInDays * 86_400_000).toISOString();

  return encodeJson(metadata);
}
