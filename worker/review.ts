import {
  type DecisionControl,
  type DecisionOption,
  type DecisionValue,
  type DecisionWrite,
  type ReviewAnchor,
  type ReviewAuthor,
  type ReviewComment,
  type ReviewCommentStatus,
  type ReviewDecision,
  type ReviewMode,
  type ReviewRecord,
  type ReviewReply,
  type ReviewReplyAction,
  REVIEW_LIMITS,
  reviewCommentForResponse,
  reviewDecisionForResponse,
  reviewRecordForResponse,
  reviewReplyForResponse,
} from "../shared/review";
import {
  DASHBOARD_INDEX_KEY,
  summarizeReviewRecord,
  updateDashboardIndexReviewCounts,
} from "./dashboard-index";

export interface ReviewStorageEnv {
  ARTIFACTS: R2Bucket;
}

export interface ReviewArtifact {
  id: string;
  filename: string;
  title: string;
  version: number;
  versions: number[];
  mode: ReviewMode;
  isLive: () => Promise<boolean>;
  isDeleted: () => Promise<boolean>;
}

interface StoredReview {
  review: ReviewRecord;
  etag: string | null;
}

interface ReviewMutation<T> {
  review: ReviewRecord;
  value: T;
}

interface MutationResult<T> {
  value: T;
  rev: number;
}

// A reviewer proves authorship with a client-held key; only its hash is stored.
interface ReviewerIdentity {
  author: ReviewAuthor;
  authorKeyHash: string;
}

interface CallerIdentity {
  author?: ReviewAuthor;
  authorKeyHash?: string;
}

interface CommentLocation {
  index: number;
  comment: ReviewComment;
}

interface ReplyLocation extends CommentLocation {
  replyIndex: number;
  reply: ReviewReply;
}

class ReviewRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413,
  ) {
    super(message);
  }
}

export const AUTHOR_KEY_HEADER = "X-PageBin-Author-Key";

const REVIEW_WRITE_ATTEMPTS = 4;

const DECISION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

const COMMENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const AUTHOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const AUTHOR_KEY_PATTERN = /^[\x21-\x7e]{16,128}$/;

const AUTHOR_KEY_HASH_PATTERN = /^[a-f0-9]{64}$/;

const UNSAFE_NAME_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const WRITE_PAGE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const CONTROL_TYPES = new Set(["radio", "checkbox", "range", "select", "text", "textarea"]);

const PUBLISHER_AUTHOR_ID = "publisher";

const ANONYMOUS_REVIEWER_ID = "reviewer";

const EMPTY_REVIEW_ETAG = "empty";

export function reviewObjectKey(id: string): string {
  return `artifacts/${id}/review.json`;
}

export function isReviewObjectKey(key: string): boolean {
  return key.endsWith("/review.json");
}

export function reviewNotFound(): Response {
  return reviewJson({ error: "Artifact not found." }, 404);
}

// The ETag covers the payload's version and mode too, so a pointer move or mode switch is never
// answered with a stale 304.
export async function getViewerReview(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
): Promise<Response> {
  const { review, etag } = await readStoredReview(env, artifact.id);
  const tag = `"${etag ?? EMPTY_REVIEW_ETAG}.v${artifact.version}.${artifact.mode}"`;

  if (ifNoneMatchIncludes(request.headers.get("If-None-Match"), tag)) {
    const headers = reviewHeaders();

    headers.delete("Content-Type");
    headers.set("ETag", tag);

    return new Response(null, { status: 304, headers });
  }

  const response = reviewJson({
    review: reviewRecordForResponse(review, { stripDecisions: artifact.mode === "shared" }),
    version: artifact.version,
    mode: artifact.mode,
  });

  response.headers.set("ETag", tag);

  return response;
}

export function createViewerComment(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
): Promise<Response> {
  return handleReviewErrors(async () => {
    const body = await parseJsonBody(request);

    if (
      !hasOnlyKeys(body, ["anchor", "body", "authorName", "version"]) ||
      !Object.hasOwn(body, "anchor") ||
      !Object.hasOwn(body, "body")
    ) {
      return badRequest("Comment body must contain anchor and body, and may contain authorName.");
    }

    const anchor = parseRequestAnchor(body.anchor, artifact.versions);
    const commentBody = parseCommentBody(body.body);
    const version = parseCommentVersion(body.version, anchor, artifact);

    const identity = await callerIdentity(
      request,
      artifact,
      parseOptionalAuthorName(body.authorName),
    );

    const now = new Date().toISOString();

    const comment: ReviewComment = {
      id: randomBase64Url(16),
      anchor,
      body: commentBody,
      status: "open",
      ...identity,
      ...(anchor === null ? { version } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const result = await mutateReview(env, artifact, (review) => {
      assertItemCapacity(review, 1);

      return {
        review: updatedReview(review, { comments: [...review.comments, comment] }, now),
        value: comment,
      };
    });

    return reviewJson({ comment: reviewCommentForResponse(result.value), rev: result.rev }, 201);
  });
}

export function patchViewerComment(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId)) return reviewNotFound();

    const body = await parseJsonBody(request);

    if (
      !hasOnlyKeys(body, ["body", "status", "authorName", "replyBody"]) ||
      (!Object.hasOwn(body, "body") && !Object.hasOwn(body, "status"))
    ) {
      return badRequest("Comment update must contain body, status, or both.");
    }

    const replacementBody = Object.hasOwn(body, "body") ? parseCommentBody(body.body) : null;

    if (Object.hasOwn(body, "status") && body.status !== "open") {
      return badRequest('Readers may only set comment status to "open".');
    }

    const reopens = body.status === "open";

    if (Object.hasOwn(body, "replyBody") && !reopens) {
      return badRequest("replyBody is only accepted when reopening a comment.");
    }

    const replyBody = Object.hasOwn(body, "replyBody")
      ? parseCommentBody(body.replyBody).trim()
      : "";

    const authorName = parseOptionalAuthorName(body.authorName);
    const callerHash = await readAuthorKeyHash(request);
    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const { index, comment: previous } = findComment(review, commentId);
      const reopening = reopens && previous.status === "addressed";

      if (replacementBody !== null && previous.status === "addressed") {
        throw new ReviewRequestError("Addressed comments cannot be edited. Reopen it first.", 409);
      }

      if (artifact.mode === "shared" && replacementBody !== null) {
        assertOwnsItem(previous.authorKeyHash, callerHash, "comment");
      }

      let replies = previous.replies;

      if (reopening && (artifact.mode === "shared" || replyBody)) {
        const reopener = reopenerIdentity(artifact, authorName, callerHash);

        assertItemCapacity(review, 1);
        replies = [
          ...(previous.replies ?? []),
          {
            id: randomBase64Url(16),
            body: replyBody || "Reopened",
            ...reopener,
            action: "reopened",
            version: artifact.version,
            createdAt: now,
            updatedAt: now,
          },
        ];
      }

      const comment: ReviewComment = {
        ...previous,
        ...(replacementBody !== null ? { body: replacementBody } : {}),
        ...(reopens ? { status: "open" as const } : {}),
        ...(replies ? { replies } : {}),
        updatedAt: now,
      };

      if (reopens) delete comment.addressedAt;

      return {
        review: updatedReview(
          review,
          { comments: replaceAt(review.comments, index, comment) },
          now,
        ),
        value: comment,
      };
    });

    return reviewJson({ comment: reviewCommentForResponse(result.value), rev: result.rev });
  });
}

export function deleteViewerComment(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId)) return reviewNotFound();

    const callerHash = await readAuthorKeyHash(request);
    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const { index, comment } = findComment(review, commentId);

      if (artifact.mode === "shared") {
        assertOwnsItem(comment.authorKeyHash, callerHash, "comment");

        if ((comment.replies ?? []).some((reply) => reply.authorKeyHash !== callerHash)) {
          throw new ReviewRequestError(
            "Comments with replies from other people cannot be deleted.",
            409,
          );
        }
      }

      return {
        review: updatedReview(review, { comments: removeAt(review.comments, index) }, now),
        value: true,
      };
    });

    return reviewJson({ deleted: true, rev: result.rev });
  });
}

export function createViewerReply(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId)) return reviewNotFound();

    const body = await parseJsonBody(request);

    if (!hasOnlyKeys(body, ["body", "authorName"]) || !Object.hasOwn(body, "body")) {
      return badRequest("Reply body must contain body and may contain authorName.");
    }

    const replyBody = parseReplyBody(body.body);

    const identity = await callerIdentity(
      request,
      artifact,
      parseOptionalAuthorName(body.authorName),
    );

    const now = new Date().toISOString();

    const reply: ReviewReply = {
      id: randomBase64Url(16),
      body: replyBody,
      ...identity,
      version: artifact.version,
      createdAt: now,
      updatedAt: now,
    };

    const result = await mutateReview(env, artifact, (review) => {
      const { index, comment: previous } = findComment(review, commentId);

      assertItemCapacity(review, 1);

      const comment: ReviewComment = {
        ...previous,
        replies: [...(previous.replies ?? []), reply],
        updatedAt: now,
      };

      return {
        review: updatedReview(
          review,
          { comments: replaceAt(review.comments, index, comment) },
          now,
        ),
        value: comment,
      };
    });

    return reviewJson(
      {
        reply: reviewReplyForResponse(reply),
        comment: reviewCommentForResponse(result.value),
        rev: result.rev,
      },
      201,
    );
  });
}

export function patchViewerReply(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
  replyId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId) || !COMMENT_ID_PATTERN.test(replyId)) {
      return reviewNotFound();
    }

    const body = await parseJsonBody(request);

    if (!hasExactKeys(body, ["body"])) {
      return badRequest("Reply update must contain only body.");
    }

    const replyBody = parseReplyBody(body.body);
    const callerHash = await readAuthorKeyHash(request);
    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const location = findEditableReply(review, commentId, replyId);

      if (artifact.mode === "shared") {
        assertOwnsItem(location.reply.authorKeyHash, callerHash, "reply");
      }

      const reply: ReviewReply = { ...location.reply, body: replyBody, updatedAt: now };

      const comment: ReviewComment = {
        ...location.comment,
        replies: replaceAt(location.comment.replies ?? [], location.replyIndex, reply),
        updatedAt: now,
      };

      return {
        review: updatedReview(
          review,
          { comments: replaceAt(review.comments, location.index, comment) },
          now,
        ),
        value: { reply, comment },
      };
    });

    return reviewJson({
      reply: reviewReplyForResponse(result.value.reply),
      comment: reviewCommentForResponse(result.value.comment),
      rev: result.rev,
    });
  });
}

export function deleteViewerReply(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
  replyId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId) || !COMMENT_ID_PATTERN.test(replyId)) {
      return reviewNotFound();
    }

    const callerHash = await readAuthorKeyHash(request);
    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const location = findEditableReply(review, commentId, replyId);

      if (artifact.mode === "shared") {
        assertOwnsItem(location.reply.authorKeyHash, callerHash, "reply");
      }

      const comment: ReviewComment = {
        ...location.comment,
        replies: removeAt(location.comment.replies ?? [], location.replyIndex),
        updatedAt: now,
      };

      return {
        review: updatedReview(
          review,
          { comments: replaceAt(review.comments, location.index, comment) },
          now,
        ),
        value: comment,
      };
    });

    return reviewJson({
      deleted: true,
      comment: reviewCommentForResponse(result.value),
      rev: result.rev,
    });
  });
}

export function putViewerDecision(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  decisionId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (artifact.mode === "shared") {
      return reviewJson({ error: "Decisions are disabled in shared review mode." }, 403);
    }

    const body = await parseJsonBody(request);

    if (!DECISION_ID_PATTERN.test(decisionId)) {
      return badRequest("Decision id is invalid.");
    }

    const parsed = parseDecision(body, decisionId, artifact.versions);

    if ("response" in parsed) return parsed.response;

    const now = new Date().toISOString();
    const decision: ReviewDecision = { ...parsed.decision, updatedAt: now };

    if (serializedBytes(decision) > REVIEW_LIMITS.decisionBytes) {
      return tooLarge(
        `A decision may use at most ${REVIEW_LIMITS.decisionBytes} serialized bytes.`,
      );
    }

    const result = await mutateReview(env, artifact, (review) => {
      const index = review.decisions.findIndex((candidate) => candidate.id === decisionId);
      const stored = review.decisions[index];

      if (stored && isStaleWrite(stored.lastWrite, decision.lastWrite)) {
        return { review, value: stored };
      }

      const decisions = [...review.decisions];

      if (index === -1) {
        if (decisions.length >= REVIEW_LIMITS.decisions) {
          throw new ReviewRequestError(
            `A review may contain at most ${REVIEW_LIMITS.decisions} decisions.`,
            413,
          );
        }

        decisions.push(decision);
      } else {
        decisions[index] = decision;
      }

      return {
        review: updatedReview(review, { decisions }, now),
        value: decision,
      };
    });

    return reviewJson({ decision: reviewDecisionForResponse(result.value), rev: result.rev });
  });
}

export async function getPublisherReview(
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
): Promise<Response> {
  const { review } = await readStoredReview(env, artifact.id);

  return reviewJson({
    id: artifact.id,
    version: artifact.version,
    title: artifact.title,
    filename: artifact.filename,
    reviewMode: artifact.mode,
    review: reviewRecordForResponse(review),
  });
}

export function resolvePublisherComments(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
): Promise<Response> {
  return handleReviewErrors(async () => {
    const body = await parseJsonBody(request);

    if (
      !hasOnlyKeys(body, ["commentIds", "status", "reply", "authorName"]) ||
      !Object.hasOwn(body, "commentIds")
    ) {
      return badRequest(
        "Resolve body must contain commentIds and may contain status, reply, and authorName.",
      );
    }

    const requestedIds = body.commentIds;

    if (!isCommentIdArray(requestedIds)) {
      return badRequest("commentIds must be a non-empty array of unique comment ids.");
    }

    if (body.status !== undefined && body.status !== "addressed" && body.status !== "open") {
      return badRequest('Resolve status must be "addressed" or "open".');
    }

    const replyBody = body.reply === undefined ? "" : parseCommentBody(body.reply).trim();
    const author = publisherAuthor(parseOptionalAuthorName(body.authorName));
    const commentIds = new Set(requestedIds);
    const status: ReviewCommentStatus = body.status ?? "addressed";
    const action: ReviewReplyAction = status === "addressed" ? "addressed" : "reopened";
    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const known = new Set(review.comments.map((comment) => comment.id));
      const missing = requestedIds.filter((id) => !known.has(id));

      if (missing.length > 0) {
        throw new ReviewRequestError(`Unknown comment ids: ${missing.join(", ")}.`, 404);
      }

      if (replyBody) assertItemCapacity(review, commentIds.size);

      const changed: ReviewComment[] = [];

      const comments = review.comments.map((comment) => {
        if (!commentIds.has(comment.id)) return comment;

        const replies = replyBody
          ? [
              ...(comment.replies ?? []),
              {
                id: randomBase64Url(16),
                body: replyBody,
                author,
                action,
                version: artifact.version,
                createdAt: now,
                updatedAt: now,
              },
            ]
          : comment.replies;

        const next: ReviewComment = {
          ...comment,
          status,
          ...(replies ? { replies } : {}),
          updatedAt: now,
          ...(status === "addressed" ? { addressedAt: now } : {}),
        };

        if (status === "open") delete next.addressedAt;
        changed.push(next);

        return next;
      });

      return {
        review: updatedReview(review, { comments }, now),
        value: changed,
      };
    });

    return reviewJson({
      comments: result.value.map(reviewCommentForResponse),
      rev: result.rev,
    });
  });
}

export function replyAsPublisher(
  request: Request,
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
): Promise<Response> {
  return handleReviewErrors(async () => {
    const body = await parseJsonBody(request);

    if (
      !hasOnlyKeys(body, ["commentId", "body", "authorName"]) ||
      !Object.hasOwn(body, "commentId") ||
      !Object.hasOwn(body, "body")
    ) {
      return badRequest("Reply body must contain commentId and body, and may contain authorName.");
    }

    if (!isString(body.commentId) || !COMMENT_ID_PATTERN.test(body.commentId)) {
      return badRequest("commentId must be a comment id.");
    }

    const commentId = body.commentId;
    const replyBody = parseReplyBody(body.body);
    const now = new Date().toISOString();

    const reply: ReviewReply = {
      id: randomBase64Url(16),
      body: replyBody,
      author: publisherAuthor(parseOptionalAuthorName(body.authorName)),
      version: artifact.version,
      createdAt: now,
      updatedAt: now,
    };

    const result = await mutateReview(env, artifact, (review) => {
      const { index, comment: previous } = findComment(review, commentId);

      assertItemCapacity(review, 1);

      const comment: ReviewComment = {
        ...previous,
        replies: [...(previous.replies ?? []), reply],
        updatedAt: now,
      };

      return {
        review: updatedReview(
          review,
          { comments: replaceAt(review.comments, index, comment) },
          now,
        ),
        value: comment,
      };
    });

    return reviewJson(
      {
        reply: reviewReplyForResponse(reply),
        comment: reviewCommentForResponse(result.value),
        rev: result.rev,
      },
      201,
    );
  });
}

export function deletePublisherComment(
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  commentId: string,
): Promise<Response> {
  return handleReviewErrors(async () => {
    if (!COMMENT_ID_PATTERN.test(commentId)) return reviewNotFound();

    const now = new Date().toISOString();

    const result = await mutateReview(env, artifact, (review) => {
      const { index } = findComment(review, commentId);

      return {
        review: updatedReview(review, { comments: removeAt(review.comments, index) }, now),
        value: true,
      };
    });

    return reviewJson({ deleted: true, id: commentId, rev: result.rev });
  });
}

async function handleReviewErrors(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ReviewRequestError) {
      return reviewJson({ error: error.message }, error.status);
    }

    throw error;
  }
}

// Every check against stored state runs inside mutate, against the record this attempt read.
async function mutateReview<T>(
  env: ReviewStorageEnv,
  artifact: ReviewArtifact,
  mutate: (review: ReviewRecord) => ReviewMutation<T>,
): Promise<MutationResult<T>> {
  for (let attempt = 0; attempt < REVIEW_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, (15 + Math.random() * 35) * attempt));

      if (!(await artifact.isLive())) throw new ReviewRequestError("Artifact not found.", 404);
    }

    const stored = await readStoredReview(env, artifact.id);
    const mutation = mutate(stored.review);

    if (mutation.review === stored.review) {
      return { value: mutation.value, rev: stored.review.rev ?? 0 };
    }

    const serializedReview = JSON.stringify(mutation.review);

    if (new TextEncoder().encode(serializedReview).byteLength > REVIEW_LIMITS.recordBytes) {
      throw new ReviewRequestError(
        `A review may use at most ${REVIEW_LIMITS.recordBytes} serialized bytes.`,
        413,
      );
    }

    const result = await env.ARTIFACTS.put(reviewObjectKey(artifact.id), serializedReview, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      onlyIf: stored.etag ? { etagMatches: stored.etag } : { etagDoesNotMatch: "*" },
    });

    if (result !== null) {
      if (!(await artifact.isLive())) {
        // Only a tombstone is final. An expired artifact can still be extended, so expiry
        // cleanup is left to the sweep, which retires it through the metadata CAS.
        if (await artifact.isDeleted()) await env.ARTIFACTS.delete(reviewObjectKey(artifact.id));

        throw new ReviewRequestError("Artifact not found.", 404);
      }

      try {
        await updateDashboardIndexReviewCounts(
          env.ARTIFACTS,
          artifact.id,
          summarizeReviewRecord(mutation.review, artifact.mode),
          mutation.review.rev ?? 0,
        );
      } catch (error) {
        console.error(`Failed to update dashboard review counts for ${artifact.id}.`, error);

        await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY).catch((deleteError) => {
          console.error("Failed to invalidate the dashboard index.", deleteError);
        });
      }

      return { value: mutation.value, rev: mutation.review.rev ?? 0 };
    }
  }

  throw new ReviewRequestError("Review changed concurrently. Retry the request.", 409);
}

async function readStoredReview(env: ReviewStorageEnv, id: string): Promise<StoredReview> {
  const object = await env.ARTIFACTS.get(reviewObjectKey(id));

  if (!object) {
    return { review: emptyReview(), etag: null };
  }

  const value: unknown = JSON.parse(await object.text());
  const review = isPlainObject(value) && Object.hasOwn(value, "review") ? value.review : value;

  if (isReviewRecord(review)) {
    return {
      review,
      etag: object.etag,
    };
  }

  throw new SyntaxError(`Stored review for ${id} does not match schema version 1.`);
}

export async function readReviewRecordForIndex(
  env: ReviewStorageEnv,
  id: string,
): Promise<{ record: ReviewRecord; etag: string } | null> {
  const stored = await readStoredReview(env, id);

  return stored.etag === null ? null : { record: stored.review, etag: stored.etag };
}

function emptyReview(): ReviewRecord {
  return { schemaVersion: 1, comments: [], decisions: [], updatedAt: null };
}

function updatedReview(
  review: ReviewRecord,
  change: { comments?: ReviewComment[]; decisions?: ReviewDecision[] },
  updatedAt: string,
): ReviewRecord {
  return {
    ...review,
    rev: (review.rev ?? 0) + 1,
    ...(change.comments ? { comments: change.comments } : {}),
    ...(change.decisions ? { decisions: change.decisions } : {}),
    updatedAt,
  };
}

function reviewItemCount(review: ReviewRecord): number {
  let count = review.comments.length;

  for (const comment of review.comments) count += comment.replies?.length ?? 0;

  return count;
}

function assertItemCapacity(review: ReviewRecord, adding: number): void {
  if (reviewItemCount(review) + adding > REVIEW_LIMITS.comments) {
    throw new ReviewRequestError(
      `A review may contain at most ${REVIEW_LIMITS.comments} comments and replies.`,
      413,
    );
  }
}

function findComment(review: ReviewRecord, commentId: string): CommentLocation {
  const index = review.comments.findIndex((comment) => comment.id === commentId);
  const comment = review.comments[index];

  if (!comment) throw new ReviewRequestError("Comment not found.", 404);

  return { index, comment };
}

// Status-change replies are an audit trail, and an addressed thread is closed until reopened.
function findEditableReply(
  review: ReviewRecord,
  commentId: string,
  replyId: string,
): ReplyLocation {
  const location = findComment(review, commentId);
  const replies = location.comment.replies ?? [];
  const replyIndex = replies.findIndex((reply) => reply.id === replyId);
  const reply = replies[replyIndex];

  if (!reply) throw new ReviewRequestError("Reply not found.", 404);

  if (location.comment.status === "addressed") {
    throw new ReviewRequestError("Replies on addressed comments cannot be changed.", 409);
  }

  if (reply.action !== undefined) {
    throw new ReviewRequestError("Status replies cannot be changed.", 409);
  }

  return { ...location, replyIndex, reply };
}

// Legacy items without a key hash predate shared mode and stay read-only to its viewers.
function assertOwnsItem(
  storedHash: string | undefined,
  callerHash: string | null,
  noun: "comment" | "reply",
): void {
  if (storedHash === undefined || callerHash === null || storedHash !== callerHash) {
    throw new ReviewRequestError(`Only the author of this ${noun} can change it.`, 403);
  }
}

function replaceAt<T>(items: T[], index: number, item: T): T[] {
  const next = [...items];

  next[index] = item;

  return next;
}

function removeAt<T>(items: T[], index: number): T[] {
  const next = [...items];

  next.splice(index, 1);

  return next;
}

// Shared mode requires a name and key for every new item; owner mode accepts either or neither.
async function callerIdentity(
  request: Request,
  artifact: ReviewArtifact,
  authorName: string | undefined,
): Promise<CallerIdentity> {
  const authorKeyHash = await readAuthorKeyHash(request);

  if (artifact.mode === "shared") return requireReviewer(authorName, authorKeyHash);

  return {
    ...(authorName === undefined ? {} : { author: reviewerAuthor(authorName, authorKeyHash) }),
    ...(authorKeyHash === null ? {} : { authorKeyHash }),
  };
}

function reopenerIdentity(
  artifact: ReviewArtifact,
  authorName: string | undefined,
  authorKeyHash: string | null,
): CallerIdentity {
  if (artifact.mode === "shared") return requireReviewer(authorName, authorKeyHash);

  return authorName === undefined ? {} : { author: reviewerAuthor(authorName, authorKeyHash) };
}

function requireReviewer(
  authorName: string | undefined,
  authorKeyHash: string | null,
): ReviewerIdentity {
  if (authorName === undefined || authorKeyHash === null) {
    throw new ReviewRequestError(
      `Shared review requires authorName and an ${AUTHOR_KEY_HEADER} header.`,
      400,
    );
  }

  return { author: reviewerAuthor(authorName, authorKeyHash), authorKeyHash };
}

function reviewerAuthor(name: string, authorKeyHash: string | null): ReviewAuthor {
  return {
    kind: "reviewer",
    id: authorKeyHash === null ? ANONYMOUS_REVIEWER_ID : `r_${authorKeyHash.slice(0, 12)}`,
    name,
  };
}

function publisherAuthor(name: string | undefined): ReviewAuthor {
  return { kind: "publisher", id: PUBLISHER_AUTHOR_ID, name: name ?? "Author" };
}

async function readAuthorKeyHash(request: Request): Promise<string | null> {
  const key = request.headers.get(AUTHOR_KEY_HEADER);

  if (key === null) return null;

  if (!AUTHOR_KEY_PATTERN.test(key)) {
    throw new ReviewRequestError(
      `${AUTHOR_KEY_HEADER} must be 16 to 128 printable ASCII characters.`,
      400,
    );
  }

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ifNoneMatchIncludes(header: string | null, tag: string): boolean {
  if (!header) return false;

  return header
    .split(",")
    .some((candidate) => candidate.trim().replace(/^W\//, "") === tag || candidate.trim() === "*");
}

// Review request and stored-record validators narrow external JSON into the shared contract.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters
async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  const lengthValue = request.headers.get("Content-Length");
  const length = lengthValue && /^\d+$/.test(lengthValue) ? Number(lengthValue) : Number.NaN;

  if (!Number.isSafeInteger(length) || length > REVIEW_LIMITS.requestBytes) {
    throw new ReviewRequestError(
      `Review requests require Content-Length of at most ${REVIEW_LIMITS.requestBytes} bytes.`,
      413,
    );
  }

  if (
    request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    throw new ReviewRequestError("Review mutations require Content-Type: application/json.", 400);
  }

  const text = await request.text();

  if (new TextEncoder().encode(text).byteLength > REVIEW_LIMITS.requestBytes) {
    throw new ReviewRequestError(
      `Review requests may use at most ${REVIEW_LIMITS.requestBytes} bytes.`,
      413,
    );
  }

  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    throw new ReviewRequestError("Review body must be valid JSON.", 400);
  }

  if (!isPlainObject(value)) {
    throw new ReviewRequestError("Review body must be a JSON object.", 400);
  }

  return value;
}

function parseRequestAnchor(value: unknown, versions: number[]): ReviewAnchor | null {
  if (value === null) return null;

  if (!isReviewAnchor(value) || !versions.includes(value.version)) {
    throw new ReviewRequestError(
      "Comment anchor must be null or reference an existing artifact version.",
      400,
    );
  }

  const { hash, ...anchor } = value;

  return hash ? { ...anchor, hash } : anchor;
}

function parseCommentVersion(
  value: unknown,
  anchor: ReviewAnchor | null,
  artifact: ReviewArtifact,
): number {
  if (value === undefined) return anchor?.version ?? artifact.version;

  if (
    typeof value !== "number" ||
    !artifact.versions.includes(value) ||
    (anchor !== null && anchor.version !== value)
  ) {
    throw new ReviewRequestError(
      "Comment version must reference an existing artifact version and match its anchor.",
      400,
    );
  }

  return value;
}

function parseCommentBody(value: unknown): string {
  if (!isBoundedString(value, REVIEW_LIMITS.commentBody)) {
    throw new ReviewRequestError(
      `Comment body must be a string of at most ${REVIEW_LIMITS.commentBody} characters.`,
      400,
    );
  }

  return value;
}

function parseReplyBody(value: unknown): string {
  const body = parseCommentBody(value);

  if (!body.trim()) throw new ReviewRequestError("Reply body must not be empty.", 400);

  return body;
}

function parseOptionalAuthorName(value: unknown): string | undefined {
  if (value === undefined) return undefined;

  const name = typeof value === "string" ? value.trim() : "";

  if (!isAuthorName(name)) {
    throw new ReviewRequestError(
      `authorName must be a single line of 1 to ${REVIEW_LIMITS.authorName} characters.`,
      400,
    );
  }

  return name;
}

function isAuthorName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= REVIEW_LIMITS.authorName &&
    value.trim() === value &&
    !UNSAFE_NAME_PATTERN.test(value)
  );
}

type ParsedDecision = { decision: Omit<ReviewDecision, "updatedAt"> } | { response: Response };

function parseDecision(
  value: Record<string, unknown>,
  pathId: string,
  artifactVersions: number[],
): ParsedDecision {
  const keys = ["id", "question", "controls", "values", "interacted", "answeredVersion"];

  if (
    !hasOnlyKeys(value, [...keys, "clientSeq"]) ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    return {
      response: badRequest(
        `Decision body must contain ${keys.join(", ")} and may contain clientSeq.`,
      ),
    };
  }

  if (value.clientSeq !== undefined && !isDecisionWrite(value.clientSeq)) {
    return { response: badRequest("Decision clientSeq must be { page, n } with a positive n.") };
  }

  if (value.id !== pathId || typeof value.id !== "string") {
    return { response: badRequest("Decision id must match the path id.") };
  }

  if (typeof value.question !== "string") {
    return { response: badRequest("Decision question must be a string.") };
  }

  if (!isDecisionControls(value.controls)) {
    return { response: badRequest("Decision controls are invalid.") };
  }

  const controls = value.controls;
  const controlNames = new Set<string>();

  for (const control of controls) {
    if (
      (control.name !== pathId &&
        (!control.name.startsWith(`${pathId}:`) || control.name.length === pathId.length + 1)) ||
      controlNames.has(control.name)
    ) {
      return {
        response: badRequest(
          "Control names must be unique and equal the decision id or use its prefix.",
        ),
      };
    }

    controlNames.add(control.name);
  }

  if (!isDecisionValues(value.values, controlNames)) {
    return { response: badRequest("Decision values must match declared control names.") };
  }

  if (typeof value.interacted !== "boolean") {
    return { response: badRequest("Decision interacted must be a boolean.") };
  }

  if (
    typeof value.answeredVersion !== "number" ||
    !Number.isSafeInteger(value.answeredVersion) ||
    !artifactVersions.includes(value.answeredVersion)
  ) {
    return { response: badRequest("Decision answeredVersion must reference an existing version.") };
  }

  return {
    decision: {
      id: value.id,
      question: value.question,
      controls,
      values: value.values,
      interacted: value.interacted,
      answeredVersion: value.answeredVersion,
      ...(isDecisionWrite(value.clientSeq) ? { lastWrite: value.clientSeq } : {}),
    },
  };
}

function isDecisionWrite(value: unknown): value is DecisionWrite {
  return (
    isPlainObject(value) &&
    hasExactKeys(value, ["page", "n"]) &&
    typeof value.page === "string" &&
    WRITE_PAGE_PATTERN.test(value.page) &&
    typeof value.n === "number" &&
    Number.isSafeInteger(value.n) &&
    value.n > 0
  );
}

// Writes from other pages always apply; within one page load, only a higher counter does.
function isStaleWrite(
  stored: DecisionWrite | undefined,
  incoming: DecisionWrite | undefined,
): boolean {
  return (
    stored !== undefined &&
    incoming !== undefined &&
    stored.page === incoming.page &&
    incoming.n <= stored.n
  );
}

// Accepts legacy records (no rev, author, replies, or anchor hash) and current ones.
function isReviewRecord(value: unknown): value is ReviewRecord {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["schemaVersion", "rev", "comments", "decisions", "updatedAt"]) &&
    ["schemaVersion", "comments", "decisions", "updatedAt"].every((key) =>
      Object.hasOwn(value, key),
    ) &&
    value.schemaVersion === 1 &&
    (value.rev === undefined || isCount(value.rev)) &&
    Array.isArray(value.comments) &&
    value.comments.every(isReviewComment) &&
    reviewItemCount({
      schemaVersion: 1,
      comments: value.comments,
      decisions: [],
      updatedAt: null,
    }) <= REVIEW_LIMITS.comments &&
    Array.isArray(value.decisions) &&
    value.decisions.length <= REVIEW_LIMITS.decisions &&
    value.decisions.every(isReviewDecision) &&
    (value.updatedAt === null || isIsoDate(value.updatedAt)) &&
    serializedBytes(value) <= REVIEW_LIMITS.recordBytes
  );
}

function isReviewComment(value: unknown): value is ReviewComment {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, [
      "id",
      "anchor",
      "body",
      "status",
      "author",
      "authorKeyHash",
      "replies",
      "version",
      "createdAt",
      "updatedAt",
      "addressedAt",
    ]) &&
    typeof value.id === "string" &&
    COMMENT_ID_PATTERN.test(value.id) &&
    Object.hasOwn(value, "anchor") &&
    (value.anchor === null || isReviewAnchor(value.anchor)) &&
    isBoundedString(value.body, REVIEW_LIMITS.commentBody) &&
    (value.status === "open" || value.status === "addressed") &&
    (value.author === undefined || isReviewAuthor(value.author)) &&
    (value.authorKeyHash === undefined || isAuthorKeyHash(value.authorKeyHash)) &&
    (value.replies === undefined ||
      (Array.isArray(value.replies) && value.replies.every(isReviewReply))) &&
    (value.version === undefined || isVersionNumber(value.version)) &&
    isIsoDate(value.createdAt) &&
    isIsoDate(value.updatedAt) &&
    (value.addressedAt === undefined || isIsoDate(value.addressedAt))
  );
}

function isReviewReply(value: unknown): value is ReviewReply {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, [
      "id",
      "body",
      "author",
      "authorKeyHash",
      "action",
      "version",
      "createdAt",
      "updatedAt",
    ]) &&
    typeof value.id === "string" &&
    COMMENT_ID_PATTERN.test(value.id) &&
    isBoundedString(value.body, REVIEW_LIMITS.commentBody) &&
    (value.author === undefined || isReviewAuthor(value.author)) &&
    (value.authorKeyHash === undefined || isAuthorKeyHash(value.authorKeyHash)) &&
    (value.action === undefined || value.action === "addressed" || value.action === "reopened") &&
    (value.version === undefined || isVersionNumber(value.version)) &&
    isIsoDate(value.createdAt) &&
    isIsoDate(value.updatedAt)
  );
}

function isReviewAuthor(value: unknown): value is ReviewAuthor {
  return (
    isPlainObject(value) &&
    hasExactKeys(value, ["kind", "id", "name"]) &&
    (value.kind === "reviewer" || value.kind === "publisher") &&
    typeof value.id === "string" &&
    AUTHOR_ID_PATTERN.test(value.id) &&
    isAuthorName(value.name)
  );
}

function isReviewAnchor(value: unknown): value is ReviewAnchor {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["quote", "prefix", "suffix", "version", "hash"]) &&
    ["quote", "prefix", "suffix", "version"].every((key) => Object.hasOwn(value, key)) &&
    isBoundedString(value.quote, REVIEW_LIMITS.quote) &&
    isBoundedString(value.prefix, REVIEW_LIMITS.anchorContext) &&
    isBoundedString(value.suffix, REVIEW_LIMITS.anchorContext) &&
    isVersionNumber(value.version) &&
    (value.hash === undefined || isBoundedString(value.hash, REVIEW_LIMITS.anchorHash))
  );
}

function isReviewDecision(value: unknown): value is ReviewDecision {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, [
      "id",
      "question",
      "controls",
      "values",
      "interacted",
      "answeredVersion",
      "updatedAt",
      "lastWrite",
    ]) &&
    ["id", "question", "controls", "values", "interacted", "answeredVersion", "updatedAt"].every(
      (key) => Object.hasOwn(value, key),
    ) &&
    (value.lastWrite === undefined || isDecisionWrite(value.lastWrite)) &&
    typeof value.id === "string" &&
    DECISION_ID_PATTERN.test(value.id) &&
    typeof value.question === "string" &&
    Array.isArray(value.controls) &&
    value.controls.every(isDecisionControl) &&
    isPlainObject(value.values) &&
    Object.values(value.values).every(isDecisionValue) &&
    typeof value.interacted === "boolean" &&
    isVersionNumber(value.answeredVersion) &&
    isIsoDate(value.updatedAt) &&
    serializedBytes(value) <= REVIEW_LIMITS.decisionBytes
  );
}

function isDecisionControl(value: unknown): value is DecisionControl {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["name", "type", "default", "options"]) &&
    Object.hasOwn(value, "name") &&
    Object.hasOwn(value, "type") &&
    Object.hasOwn(value, "default") &&
    typeof value.name === "string" &&
    typeof value.type === "string" &&
    CONTROL_TYPES.has(value.type) &&
    isDecisionValue(value.default) &&
    (value.options === undefined ||
      (Array.isArray(value.options) && value.options.every(isDecisionOption)))
  );
}

function isDecisionControls(value: unknown): value is DecisionControl[] {
  return Array.isArray(value) && value.every(isDecisionControl);
}

function isDecisionOption(value: unknown): value is DecisionOption {
  return (
    isPlainObject(value) &&
    hasExactKeys(value, ["value", "label"]) &&
    typeof value.value === "string" &&
    typeof value.label === "string"
  );
}

function isDecisionValue(value: unknown): value is DecisionValue {
  return (
    value === null ||
    typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}

function isDecisionValues(
  value: unknown,
  controlNames: Set<string>,
): value is Record<string, DecisionValue> {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === controlNames.size &&
    Object.entries(value).every(
      ([name, answer]) => controlNames.has(name) && isDecisionValue(answer),
    )
  );
}

function isCommentIdArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= REVIEW_LIMITS.comments &&
    value.every((id) => typeof id === "string" && COMMENT_ID_PATTERN.test(id)) &&
    new Set(value).size === value.length
  );
}

function isAuthorKeyHash(value: unknown): value is string {
  return typeof value === "string" && AUTHOR_KEY_HASH_PATTERN.test(value);
}

function isVersionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length <= maximum;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;

  const time = Date.parse(value);

  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function serializedBytes(value: object): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function randomBase64Url(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";

  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function badRequest(error: string): Response {
  return reviewJson({ error }, 400);
}

function tooLarge(error: string): Response {
  return reviewJson({ error }, 413);
}

function reviewHeaders(): Headers {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });

  headers.set("Cache-Control", "private, max-age=0, no-store, no-transform");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");

  return headers;
}

function reviewJson(payload: object, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: reviewHeaders() });
}
