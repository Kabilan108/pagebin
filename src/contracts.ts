import {
  CITATION_LIMITS,
  type CitationRect,
  type PdfCitation,
  type PdfCitationInput,
  isValidCitationId,
  isValidPageNumber,
  normalizeCitationRect,
} from "../shared/citations";
import { type ContentFile, validPath, FILE_COUNT_LIMIT } from "../shared/content";
import {
  type DecisionControl,
  type DecisionOption,
  type DecisionValue,
  type ReviewAnchor,
  type ReviewAuthor,
  type ReviewComment,
  type ReviewDecision,
  type ReviewMode,
  type ReviewRecord,
  type ReviewReply,
  REVIEW_LIMITS,
} from "../shared/review";
import { isAbsolute } from "node:path";

export interface ClientManifest {
  entrypoint: string;
  files: ContentFile[];
  sha256: string;
}

export type ArtifactVisibility = "link" | "owner";

// shareExpiresAt ends link access without deleting the artifact; expiresAt deletes it.
export interface ArtifactSharing {
  visibility: ArtifactVisibility;
  shareExpiresAt: string | null;
  archived: boolean;
}

export interface PublishResponse extends ArtifactSharing {
  rawUrl?: string;
  downloadUrl?: string;
  id: string;
  url: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  revision: number;
  version: number;
  contentSha256: string;
  attributes: ArtifactAttributes;
}

export interface ReissueResponse {
  id: string;
  url: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  revision: number;
}

// url, rawUrl, and downloadUrl are present only when the update reissued the viewer link.
export interface UpdateResponse extends ArtifactSharing {
  entrypoint?: string;
  id: string;
  url?: string;
  rawUrl?: string;
  downloadUrl?: string;
  filename: string;
  updatedAt: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  version: number;
  contentSha256: string | null;
  attributes: ArtifactAttributes;
}

export interface DeleteResponse {
  id: string;
  deleted: boolean;
}

export interface CapabilitiesResponse {
  visibility: boolean;
  shareTtl: boolean;
  archive: boolean;
}

export interface ListResponse {
  artifacts: ListedArtifact[];
}

export interface ListedArtifact extends ArtifactSharing {
  id: string;
  filename: string;
  createdAt: string;
  expiresAt: string | null;
  sandbox: SandboxMode;
  review: boolean;
  reviewMode: ReviewMode;
  size: number;
  revision: number;
  contentSha256: string | null;
  attributes: ArtifactAttributes;
}

export interface ArtifactAttributes {
  title?: string;
  project?: string;
  repo?: string;
  sourceHost?: string;
  gitBranch?: string;
  gitCommit?: string;
  sourcePath?: string;
  artifactType?: ArtifactType;
  agent?: string;
}

export interface ArtifactDetailResponse extends ListedArtifact {
  manifest?: ClientManifest;
  updatedAt: string;
  version: number;
  versions: ArtifactVersionSummary[];
}

export interface ArtifactVersionSummary {
  version: number;
  size: number;
  createdAt: string;
  contentSha256: string | null;
  current: boolean;
}

export interface VerificationResult {
  verified: true;
  method: "raw" | "metadata";
  id: string;
  url: string | null;
  localSha256: string;
  remoteSha256: string;
  size: number;
  revision: number | null;
}

export interface ArtifactReceipt {
  assets?: string[];
  bundle?: boolean;
  endpoint: string;
  id: string;
  url: string | null;
  rawUrl: string | null;
  // The revision at which url was issued or confirmed; absent on receipts from older CLIs.
  urlRevision?: number;
  filePath: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  review?: boolean;
  reviewMode?: ReviewMode;
  contentSha256: string | null;
  attributes: ArtifactAttributes;
  watch?: WatchOwnership;
}

export interface WatchOwnership {
  pid: number;
  host: string;
  startedAt: string;
}

export interface PublishClaim extends WatchOwnership {
  endpoint: string;
  filePath: string;
}

export interface ReceiptStore {
  schemaVersion: 1;
  artifacts: ArtifactReceipt[];
  claims?: PublishClaim[];
}

export type SandboxMode = "standard" | "strict";

export type ArtifactType =
  | "plan"
  | "report"
  | "review"
  | "explainer"
  | "implementation-log"
  | "other";

export interface ManifestResponse {
  manifest: ClientManifest;
  version: number;
  revision: number;
}

export interface UploadSessionResponse {
  id: string;
  sessionId: string;
  missing: string[];
}

export interface ReviewResponse {
  id: string;
  version: number;
  title: string;
  filename: string;
  reviewMode: ReviewMode;
  review: ReviewRecord;
}

export interface ResolveReviewResponse {
  comments: ReviewComment[];
  rev?: number;
}

export interface ReplyReviewResponse {
  reply: ReviewReply;
  comment: ReviewComment;
  rev?: number;
}

export interface DeleteReviewCommentResponse {
  deleted: true;
  id: string;
  rev?: number;
}

export interface LoginLinkResponse {
  url: string;
  expiresAt: string;
}

export interface CitationsListResponse {
  id: string;
  version: number;
  title: string;
  filename: string;
  citations: PdfCitation[];
  rev?: number;
}

export interface CreateCitationResponse {
  id: string;
  version: number;
  citation: PdfCitation;
  rev?: number;
}

export interface CreateBatchCitationsResponse {
  id: string;
  version: number;
  citations: PdfCitation[];
  rev?: number;
}

export interface BatchCitationsRequest {
  citations: PdfCitationInput[];
}

export interface DeleteCitationResponse {
  deleted: true;
  id: string;
  rev?: number;
}

// This module validates untrusted JSON at the CLI's API and receipt boundaries.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isId(value: unknown): value is string {
  return isString(value) && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

function isHttpUrl(value: unknown): value is string {
  if (!isString(value)) return false;

  try {
    const url = new URL(value);

    return (
      (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

function isArtifactUrl(
  value: unknown,
  id: string,
  route: "p" | "raw" | "download",
): value is string {
  if (!isHttpUrl(value)) return false;
  const segments = new URL(value).pathname.split("/");

  return (
    segments[1] === route &&
    segments[2] === id &&
    isString(segments[3]) &&
    /^[A-Za-z0-9_-]+$/.test(segments[3])
  );
}

function isDate(value: unknown): value is string {
  if (!isString(value) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
    return false;
  const timestamp = Date.parse(value);

  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRevision(value: unknown): value is number {
  return isSize(value) && value > 0;
}

function isHash(value: unknown): value is string {
  return isString(value) && /^[a-f0-9]{64}$/.test(value);
}

function isSandbox(value: unknown): value is SandboxMode {
  return value === "standard" || value === "strict";
}

function isReviewMode(value: unknown): value is ReviewMode {
  return value === "owner" || value === "shared";
}

function isOptionalReviewMode(value: unknown): boolean {
  return value === undefined || isReviewMode(value);
}

// Older Workers omit sharing fields; withSharingDefaults fills them in.
function hasOptionalSharing(value: Record<string, unknown>): boolean {
  return (
    (value.visibility === undefined ||
      value.visibility === "link" ||
      value.visibility === "owner") &&
    (value.shareExpiresAt === undefined ||
      value.shareExpiresAt === null ||
      isDate(value.shareExpiresAt)) &&
    (value.archived === undefined || typeof value.archived === "boolean")
  );
}

function isArtifactType(value: unknown): value is ArtifactType {
  return (
    value === "plan" ||
    value === "report" ||
    value === "review" ||
    value === "explainer" ||
    value === "implementation-log" ||
    value === "other"
  );
}

function isAttributes(value: unknown): value is ArtifactAttributes {
  if (!isObject(value)) return false;

  const stringKeys = [
    "title",
    "project",
    "repo",
    "sourceHost",
    "gitBranch",
    "gitCommit",
    "sourcePath",
    "agent",
  ];

  return (
    stringKeys.every((key) => value[key] === undefined || isString(value[key])) &&
    (value.artifactType === undefined || isArtifactType(value.artifactType))
  );
}

function isContentFile(value: unknown): value is ContentFile {
  return (
    isObject(value) &&
    isString(value.path) &&
    validPath(value.path) &&
    isString(value.contentType) &&
    isSize(value.size) &&
    isHash(value.sha256)
  );
}

function isManifest(value: unknown): value is ClientManifest {
  return (
    isObject(value) &&
    isString(value.entrypoint) &&
    validPath(value.entrypoint) &&
    isHash(value.sha256) &&
    Array.isArray(value.files) &&
    value.files.length > 0 &&
    value.files.length <= FILE_COUNT_LIMIT &&
    value.files.every(isContentFile) &&
    new Set(value.files.map((file) => file.path)).size === value.files.length &&
    value.files.some((file) => file.path === value.entrypoint)
  );
}

function isPublishResponse(value: unknown): value is PublishResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isArtifactUrl(value.url, value.id, "p") &&
    (value.expiresAt === null || isDate(value.expiresAt)) &&
    isSandbox(value.sandbox) &&
    (value.review === undefined || typeof value.review === "boolean") &&
    isOptionalReviewMode(value.reviewMode) &&
    isRevision(value.revision) &&
    isRevision(value.version) &&
    isHash(value.contentSha256) &&
    isAttributes(value.attributes) &&
    hasOptionalSharing(value) &&
    (value.rawUrl === undefined || isArtifactUrl(value.rawUrl, value.id, "raw")) &&
    (value.downloadUrl === undefined || isArtifactUrl(value.downloadUrl, value.id, "download"))
  );
}

function isReissueResponse(value: unknown): value is ReissueResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isArtifactUrl(value.url, value.id, "p") &&
    (value.expiresAt === null || isDate(value.expiresAt)) &&
    isSandbox(value.sandbox) &&
    isRevision(value.revision)
  );
}

function isUpdateResponse(value: unknown): value is UpdateResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isString(value.filename) &&
    isDate(value.updatedAt) &&
    (value.expiresAt === null || isDate(value.expiresAt)) &&
    isSandbox(value.sandbox) &&
    (value.review === undefined || typeof value.review === "boolean") &&
    isOptionalReviewMode(value.reviewMode) &&
    isSize(value.size) &&
    isRevision(value.revision) &&
    isRevision(value.version) &&
    (value.contentSha256 === null || isHash(value.contentSha256)) &&
    isAttributes(value.attributes) &&
    hasOptionalSharing(value) &&
    (value.entrypoint === undefined ||
      (isString(value.entrypoint) && validPath(value.entrypoint))) &&
    (value.url === undefined || isArtifactUrl(value.url, value.id, "p")) &&
    (value.rawUrl === undefined || isArtifactUrl(value.rawUrl, value.id, "raw")) &&
    (value.downloadUrl === undefined || isArtifactUrl(value.downloadUrl, value.id, "download"))
  );
}

function isDeleteResponse(value: unknown): value is DeleteResponse {
  return isObject(value) && isId(value.id) && value.deleted === true;
}

function isListedArtifact(value: unknown): value is ListedArtifact {
  return (
    isObject(value) &&
    isId(value.id) &&
    isString(value.filename) &&
    isDate(value.createdAt) &&
    (value.expiresAt === null || isDate(value.expiresAt)) &&
    isSandbox(value.sandbox) &&
    (value.review === undefined || typeof value.review === "boolean") &&
    isOptionalReviewMode(value.reviewMode) &&
    isSize(value.size) &&
    isRevision(value.revision) &&
    (value.contentSha256 === null || isHash(value.contentSha256)) &&
    isAttributes(value.attributes) &&
    hasOptionalSharing(value)
  );
}

function isListResponse(value: unknown): value is ListResponse {
  return (
    isObject(value) && Array.isArray(value.artifacts) && value.artifacts.every(isListedArtifact)
  );
}

function isVersionSummary(value: unknown): value is ArtifactVersionSummary {
  return (
    isObject(value) &&
    isRevision(value.version) &&
    isSize(value.size) &&
    isDate(value.createdAt) &&
    (value.contentSha256 === null || isHash(value.contentSha256)) &&
    typeof value.current === "boolean"
  );
}

function isArtifactDetailResponse(value: unknown): value is ArtifactDetailResponse {
  return (
    isListedArtifact(value) &&
    "updatedAt" in value &&
    isDate(value.updatedAt) &&
    "version" in value &&
    isRevision(value.version) &&
    "versions" in value &&
    Array.isArray(value.versions) &&
    value.versions.length > 0 &&
    value.versions.every(isVersionSummary) &&
    (!("manifest" in value) || value.manifest === undefined || isManifest(value.manifest))
  );
}

function isManifestResponse(value: unknown): value is ManifestResponse {
  return (
    isObject(value) &&
    isManifest(value.manifest) &&
    isRevision(value.version) &&
    isRevision(value.revision)
  );
}

function isWatchOwnership(value: unknown): value is WatchOwnership {
  return (
    isObject(value) &&
    isRevision(value.pid) &&
    isString(value.host) &&
    value.host.length > 0 &&
    isDate(value.startedAt)
  );
}

function isPublishClaim(value: unknown): value is PublishClaim {
  if (!isObject(value) || !isWatchOwnership(value)) return false;

  return isHttpUrl(value.endpoint) && isString(value.filePath) && isAbsolute(value.filePath);
}

function isArtifactReceipt(value: unknown): value is ArtifactReceipt {
  return (
    isObject(value) &&
    isHttpUrl(value.endpoint) &&
    isId(value.id) &&
    (value.url === null || isArtifactUrl(value.url, value.id, "p")) &&
    (value.rawUrl === null || isArtifactUrl(value.rawUrl, value.id, "raw")) &&
    isString(value.filePath) &&
    isAbsolute(value.filePath) &&
    isDate(value.createdAt) &&
    isDate(value.updatedAt) &&
    isRevision(value.revision) &&
    (value.urlRevision === undefined || isRevision(value.urlRevision)) &&
    (value.review === undefined || typeof value.review === "boolean") &&
    isOptionalReviewMode(value.reviewMode) &&
    (value.contentSha256 === null || isHash(value.contentSha256)) &&
    isAttributes(value.attributes) &&
    (value.assets === undefined || (Array.isArray(value.assets) && value.assets.every(isString))) &&
    (value.bundle === undefined || typeof value.bundle === "boolean") &&
    (value.watch === undefined || isWatchOwnership(value.watch))
  );
}

function isReceiptStore(value: unknown): value is ReceiptStore {
  return (
    isObject(value) &&
    value.schemaVersion === 1 &&
    Array.isArray(value.artifacts) &&
    value.artifacts.every(isArtifactReceipt) &&
    (value.claims === undefined ||
      (Array.isArray(value.claims) && value.claims.every(isPublishClaim)))
  );
}

function isUploadSessionResponse(value: unknown): value is UploadSessionResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isId(value.sessionId) &&
    Array.isArray(value.missing) &&
    value.missing.every((path) => isString(path) && validPath(path)) &&
    new Set(value.missing).size === value.missing.length
  );
}

function isReviewAnchor(value: unknown): value is ReviewAnchor {
  return (
    isObject(value) &&
    isString(value.quote) &&
    value.quote.length <= REVIEW_LIMITS.quote &&
    isString(value.prefix) &&
    value.prefix.length <= REVIEW_LIMITS.anchorContext &&
    isString(value.suffix) &&
    value.suffix.length <= REVIEW_LIMITS.anchorContext &&
    isRevision(value.version) &&
    (value.hash === undefined ||
      (isString(value.hash) && value.hash.length <= REVIEW_LIMITS.anchorHash))
  );
}

function isReviewItemId(value: unknown): value is string {
  return isString(value) && /^[A-Za-z0-9_-]+$/.test(value);
}

function isReviewBody(value: unknown): value is string {
  return isString(value) && value.length <= REVIEW_LIMITS.commentBody;
}

function isReviewAuthor(value: unknown): value is ReviewAuthor {
  return (
    isObject(value) &&
    (value.kind === "reviewer" || value.kind === "publisher") &&
    isString(value.id) &&
    /^[A-Za-z0-9_-]{1,64}$/.test(value.id) &&
    isString(value.name) &&
    value.name.length > 0 &&
    value.name.length <= REVIEW_LIMITS.authorName
  );
}

function isReviewReply(value: unknown): value is ReviewReply {
  return (
    isObject(value) &&
    isReviewItemId(value.id) &&
    isReviewBody(value.body) &&
    (value.author === undefined || isReviewAuthor(value.author)) &&
    (value.action === undefined || value.action === "addressed" || value.action === "reopened") &&
    (value.version === undefined || isRevision(value.version)) &&
    isDate(value.createdAt) &&
    isDate(value.updatedAt)
  );
}

// A general comment has a null anchor and records its artifact version in version.
function isReviewComment(value: unknown): value is ReviewComment {
  return (
    isObject(value) &&
    isReviewItemId(value.id) &&
    (value.anchor === null || isReviewAnchor(value.anchor)) &&
    isReviewBody(value.body) &&
    (value.status === "open" || value.status === "addressed") &&
    (value.author === undefined || isReviewAuthor(value.author)) &&
    (value.replies === undefined ||
      (Array.isArray(value.replies) && value.replies.every(isReviewReply))) &&
    (value.version === undefined || isRevision(value.version)) &&
    isDate(value.createdAt) &&
    isDate(value.updatedAt) &&
    (value.addressedAt === undefined || isDate(value.addressedAt))
  );
}

function isDecisionValue(value: unknown): value is DecisionValue {
  return (
    value === null ||
    isString(value) ||
    (Array.isArray(value) && value.every((item) => isString(item)))
  );
}

function isDecisionOption(value: unknown): value is DecisionOption {
  return isObject(value) && isString(value.value) && isString(value.label);
}

function isDecisionControl(value: unknown): value is DecisionControl {
  return (
    isObject(value) &&
    isString(value.name) &&
    (value.type === "radio" ||
      value.type === "checkbox" ||
      value.type === "range" ||
      value.type === "select" ||
      value.type === "text" ||
      value.type === "textarea") &&
    isDecisionValue(value.default) &&
    (value.options === undefined ||
      (Array.isArray(value.options) && value.options.every(isDecisionOption)))
  );
}

function isReviewDecision(value: unknown): value is ReviewDecision {
  return (
    isObject(value) &&
    isString(value.id) &&
    /^[A-Za-z0-9_.:-]{1,64}$/.test(value.id) &&
    isString(value.question) &&
    Array.isArray(value.controls) &&
    value.controls.every(isDecisionControl) &&
    isObject(value.values) &&
    Object.values(value.values).every(isDecisionValue) &&
    typeof value.interacted === "boolean" &&
    isRevision(value.answeredVersion) &&
    isDate(value.updatedAt) &&
    new TextEncoder().encode(JSON.stringify(value)).byteLength <= REVIEW_LIMITS.decisionBytes
  );
}

function isReviewRecord(value: unknown): value is ReviewRecord {
  return (
    isObject(value) &&
    value.schemaVersion === 1 &&
    (value.rev === undefined || isSize(value.rev)) &&
    Array.isArray(value.comments) &&
    value.comments.length <= REVIEW_LIMITS.comments &&
    value.comments.every(isReviewComment) &&
    Array.isArray(value.decisions) &&
    value.decisions.length <= REVIEW_LIMITS.decisions &&
    value.decisions.every(isReviewDecision) &&
    (value.updatedAt === null || isDate(value.updatedAt)) &&
    new TextEncoder().encode(JSON.stringify(value)).byteLength <= REVIEW_LIMITS.recordBytes
  );
}

function isReviewResponse(value: unknown): value is ReviewResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isRevision(value.version) &&
    isString(value.title) &&
    isString(value.filename) &&
    isOptionalReviewMode(value.reviewMode) &&
    isReviewRecord(value.review)
  );
}

function isResolveReviewResponse(value: unknown): value is ResolveReviewResponse {
  return (
    isObject(value) &&
    Array.isArray(value.comments) &&
    value.comments.every(isReviewComment) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isReplyReviewResponse(value: unknown): value is ReplyReviewResponse {
  return (
    isObject(value) &&
    isReviewReply(value.reply) &&
    isReviewComment(value.comment) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isDeleteReviewCommentResponse(value: unknown): value is DeleteReviewCommentResponse {
  return (
    isObject(value) &&
    value.deleted === true &&
    isReviewItemId(value.id) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isLoginLinkResponse(value: unknown): value is LoginLinkResponse {
  return isObject(value) && isHttpUrl(value.url) && isDate(value.expiresAt);
}

function isCitationRectContract(value: unknown): value is CitationRect {
  return (
    isObject(value) &&
    typeof value.page === "number" &&
    typeof value.x === "number" &&
    typeof value.y === "number" &&
    typeof value.w === "number" &&
    typeof value.h === "number" &&
    normalizeCitationRect({
      page: value.page,
      x: value.x,
      y: value.y,
      w: value.w,
      h: value.h,
    }) !== null
  );
}

function isPdfCitationContract(value: unknown): value is PdfCitation {
  return (
    isObject(value) &&
    isString(value.id) &&
    isValidCitationId(value.id) &&
    isRevision(value.version) &&
    isDate(value.createdAt) &&
    isDate(value.updatedAt) &&
    (value.page === undefined ||
      (typeof value.page === "number" && isValidPageNumber(value.page))) &&
    (value.endPage === undefined ||
      (typeof value.endPage === "number" && isValidPageNumber(value.endPage))) &&
    (value.quote === undefined ||
      (isString(value.quote) && value.quote.length <= CITATION_LIMITS.quote)) &&
    (value.prefix === undefined ||
      (isString(value.prefix) && value.prefix.length <= CITATION_LIMITS.context)) &&
    (value.suffix === undefined ||
      (isString(value.suffix) && value.suffix.length <= CITATION_LIMITS.context)) &&
    (value.label === undefined ||
      (isString(value.label) && value.label.length <= CITATION_LIMITS.label)) &&
    (value.note === undefined ||
      (isString(value.note) && value.note.length <= CITATION_LIMITS.note)) &&
    (value.rects === undefined ||
      (Array.isArray(value.rects) &&
        value.rects.length <= CITATION_LIMITS.rects &&
        value.rects.every(isCitationRectContract)))
  );
}

function isCitationsListResponse(value: unknown): value is CitationsListResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isRevision(value.version) &&
    isString(value.title) &&
    isString(value.filename) &&
    Array.isArray(value.citations) &&
    value.citations.every(isPdfCitationContract) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isCreateCitationResponse(value: unknown): value is CreateCitationResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isRevision(value.version) &&
    isPdfCitationContract(value.citation) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isCreateBatchCitationsResponse(value: unknown): value is CreateBatchCitationsResponse {
  return (
    isObject(value) &&
    isId(value.id) &&
    isRevision(value.version) &&
    Array.isArray(value.citations) &&
    value.citations.every(isPdfCitationContract) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

function isDeleteCitationResponse(value: unknown): value is DeleteCitationResponse {
  return (
    isObject(value) &&
    value.deleted === true &&
    isString(value.id) &&
    isValidCitationId(value.id) &&
    (value.rev === undefined || isSize(value.rev))
  );
}

// Older Workers omit review settings; they predate both toggles, so review was on in owner mode.
function withReviewDefaults<T extends { review: boolean; reviewMode: ReviewMode }>(value: T): T {
  return { ...value, review: value.review ?? true, reviewMode: value.reviewMode ?? "owner" };
}

function withSharingDefaults<T extends ArtifactSharing>(value: T): T {
  return {
    ...value,
    visibility: value.visibility ?? "link",
    shareExpiresAt: value.shareExpiresAt ?? null,
    archived: value.archived ?? false,
  };
}

function parseContract<T>(value: unknown, guard: (value: unknown) => value is T, name: string): T {
  if (!guard(value))
    throw new Error(`Invalid ${name}: response fields do not match the expected contract.`);

  return value;
}

export function parsePublishResponse(value: unknown): PublishResponse {
  const parsed = parseContract(value, isPublishResponse, "publish response");

  return withSharingDefaults(withReviewDefaults(parsed));
}

export function parseReissueResponse(value: unknown): ReissueResponse {
  return parseContract(value, isReissueResponse, "reissue response");
}

export function parseUpdateResponse(value: unknown): UpdateResponse {
  const parsed = parseContract(value, isUpdateResponse, "update response");

  return withSharingDefaults(withReviewDefaults(parsed));
}

function isCapabilitiesResponse(value: unknown): value is CapabilitiesResponse {
  return (
    isObject(value) &&
    typeof value.visibility === "boolean" &&
    typeof value.shareTtl === "boolean" &&
    typeof value.archive === "boolean"
  );
}

export function parseCapabilitiesResponse(value: unknown): CapabilitiesResponse {
  return parseContract(value, isCapabilitiesResponse, "capabilities response");
}

export function parseDeleteResponse(value: unknown): DeleteResponse {
  return parseContract(value, isDeleteResponse, "delete response");
}

export function parseListResponse(value: unknown): ListResponse {
  const parsed = parseContract(value, isListResponse, "list response");

  return {
    artifacts: parsed.artifacts.map((artifact) =>
      withSharingDefaults(withReviewDefaults(artifact)),
    ),
  };
}

export function parseArtifactDetailResponse(value: unknown): ArtifactDetailResponse {
  const parsed = parseContract(value, isArtifactDetailResponse, "artifact detail response");

  return withSharingDefaults(withReviewDefaults(parsed));
}

export function parseManifestResponse(value: unknown): ManifestResponse {
  return parseContract(value, isManifestResponse, "manifest response");
}

export function parseReceiptStore(value: unknown): ReceiptStore {
  return parseContract(value, isReceiptStore, "PageBin receipt store");
}

export function parseUploadSessionResponse(value: unknown): UploadSessionResponse {
  return parseContract(value, isUploadSessionResponse, "upload session response");
}

export function parseReviewResponse(value: unknown): ReviewResponse {
  const parsed = parseContract(value, isReviewResponse, "review response");

  return { ...parsed, reviewMode: parsed.reviewMode ?? "owner" };
}

export function parseResolveReviewResponse(value: unknown): ResolveReviewResponse {
  return parseContract(value, isResolveReviewResponse, "review resolve response");
}

export function parseReplyReviewResponse(value: unknown): ReplyReviewResponse {
  return parseContract(value, isReplyReviewResponse, "review reply response");
}

export function parseDeleteReviewCommentResponse(value: unknown): DeleteReviewCommentResponse {
  return parseContract(value, isDeleteReviewCommentResponse, "review comment delete response");
}

export function parseLoginLinkResponse(value: unknown): LoginLinkResponse {
  return parseContract(value, isLoginLinkResponse, "login link response");
}

export function parseCitationsListResponse(value: unknown): CitationsListResponse {
  return parseContract(value, isCitationsListResponse, "citations list response");
}

export function parseCreateCitationResponse(value: unknown): CreateCitationResponse {
  return parseContract(value, isCreateCitationResponse, "create citation response");
}

export function parseCreateBatchCitationsResponse(value: unknown): CreateBatchCitationsResponse {
  return parseContract(value, isCreateBatchCitationsResponse, "create batch citations response");
}

function isPdfCitationInputContract(value: unknown): value is PdfCitationInput {
  if (!isObject(value)) return false;

  const page = value.page;
  const endPage = value.endPage;
  const rects = value.rects;

  if (page !== undefined && (typeof page !== "number" || !isValidPageNumber(page))) return false;

  if (endPage !== undefined && (typeof endPage !== "number" || !isValidPageNumber(endPage)))
    return false;

  if (value.quote !== undefined && !isString(value.quote)) return false;

  if (value.prefix !== undefined && !isString(value.prefix)) return false;

  if (value.suffix !== undefined && !isString(value.suffix)) return false;

  if (value.label !== undefined && !isString(value.label)) return false;

  if (value.note !== undefined && !isString(value.note)) return false;

  if (
    rects !== undefined &&
    (!Array.isArray(rects) ||
      rects.length > CITATION_LIMITS.rects ||
      !rects.every(isCitationRectContract))
  ) {
    return false;
  }

  return true;
}

export function parseBatchCitationsInput(value: unknown): BatchCitationsRequest | null {
  const items = Array.isArray(value)
    ? value
    : isObject(value) && Array.isArray(value.citations)
      ? value.citations
      : null;

  if (!items || !items.every(isPdfCitationInputContract)) return null;

  return { citations: items };
}

export function parseDeleteCitationResponse(value: unknown): DeleteCitationResponse {
  return parseContract(value, isDeleteCitationResponse, "delete citation response");
}
// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
