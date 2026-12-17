import {
  CITATION_LIMITS,
  type CitationRecord,
  type CitationRect,
  type PdfCitation,
  type PdfCitationInput,
  isValidCitationId,
  isValidPageNumber,
  normalizeCitationRect,
} from "../shared/citations";

export interface CitationStorageEnv {
  ARTIFACTS: R2Bucket;
}

export interface CitationArtifact {
  id: string;
  filename: string;
  title: string;
  version: number;
  versions: number[];
  isLive: () => Promise<boolean>;
  isDeleted: () => Promise<boolean>;
}

interface StoredCitations {
  record: CitationRecord;
  etag: string | null;
}

interface CitationMutation<T> {
  record: CitationRecord;
  value: T;
}

interface MutationResult<T> {
  value: T;
  rev: number;
}

class CitationRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 413,
  ) {
    super(message);
  }
}

const CITATION_WRITE_ATTEMPTS = 4;

const EMPTY_CITATIONS_ETAG = "empty";

export function citationObjectKey(id: string): string {
  return `artifacts/${id}/citations.json`;
}

export function isCitationObjectKey(key: string): boolean {
  return key.endsWith("/citations.json");
}

export function citationNotFound(): Response {
  return citationJson({ error: "Artifact not found." }, 404);
}

export async function getViewerCitations(
  request: Request,
  env: CitationStorageEnv,
  artifact: CitationArtifact,
): Promise<Response> {
  const { record, etag } = await readStoredCitations(env, artifact.id);
  const tag = `"${etag ?? EMPTY_CITATIONS_ETAG}.v${artifact.version}"`;

  if (ifNoneMatchIncludes(request.headers.get("If-None-Match"), tag)) {
    const headers = citationHeaders();

    headers.delete("Content-Type");
    headers.set("ETag", tag);

    return new Response(null, { status: 304, headers });
  }

  const response = citationJson({
    id: artifact.id,
    version: artifact.version,
    title: artifact.title,
    filename: artifact.filename,
    citations: record.citations,
    rev: record.rev ?? 0,
  });

  response.headers.set("ETag", tag);

  return response;
}

export async function getPublisherCitations(
  env: CitationStorageEnv,
  artifact: CitationArtifact,
): Promise<Response> {
  const { record } = await readStoredCitations(env, artifact.id);

  return citationJson({
    id: artifact.id,
    version: artifact.version,
    title: artifact.title,
    filename: artifact.filename,
    citations: record.citations,
    rev: record.rev ?? 0,
  });
}

export function createPublisherCitations(
  request: Request,
  env: CitationStorageEnv,
  artifact: CitationArtifact,
): Promise<Response> {
  return handleCitationErrors(async () => {
    const body = await readJsonObject(request);
    const isBatch = Object.hasOwn(body, "citations");

    const items = isBatch
      ? parseBatchItems(body.citations, artifact)
      : [parseCitationInput(body, artifact)];

    const now = new Date().toISOString();

    const result = await mutateCitations(env, artifact, (record) => {
      if (record.citations.length + items.length > CITATION_LIMITS.citations) {
        throw new CitationRequestError(
          `An artifact may have at most ${CITATION_LIMITS.citations} citations.`,
          413,
        );
      }

      const existingIds = new Set(record.citations.map((entry) => entry.id));
      const created: PdfCitation[] = [];

      for (const item of items) {
        let id = randomCitationId();

        while (existingIds.has(id)) id = randomCitationId();
        existingIds.add(id);

        const citation: PdfCitation = {
          id,
          ...item.input,
          version: item.version,
          createdAt: now,
          updatedAt: now,
        };

        created.push(citation);
      }

      return {
        record: updatedRecord(record, [...record.citations, ...created], now),
        value: created,
      };
    });

    if (isBatch) {
      return citationJson(
        {
          id: artifact.id,
          version: artifact.version,
          citations: result.value,
          rev: result.rev,
        },
        201,
      );
    }

    return citationJson(
      {
        id: artifact.id,
        version: artifact.version,
        citation: result.value[0]!,
        rev: result.rev,
      },
      201,
    );
  });
}

export function deletePublisherCitation(
  env: CitationStorageEnv,
  artifact: CitationArtifact,
  citeId: string,
): Promise<Response> {
  return handleCitationErrors(async () => {
    if (!isValidCitationId(citeId)) {
      return citationJson({ error: "Citation not found." }, 404);
    }

    const now = new Date().toISOString();

    const result = await mutateCitations(env, artifact, (record) => {
      const index = record.citations.findIndex((entry) => entry.id === citeId);

      if (index === -1) {
        throw new CitationRequestError("Citation not found.", 404);
      }

      const next = [...record.citations.slice(0, index), ...record.citations.slice(index + 1)];

      return {
        record: updatedRecord(record, next, now),
        value: true,
      };
    });

    return citationJson({ deleted: true, id: citeId, rev: result.rev });
  });
}

async function handleCitationErrors(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof CitationRequestError) {
      return citationJson({ error: error.message }, error.status);
    }

    throw error;
  }
}

async function mutateCitations<T>(
  env: CitationStorageEnv,
  artifact: CitationArtifact,
  mutate: (record: CitationRecord) => CitationMutation<T>,
): Promise<MutationResult<T>> {
  for (let attempt = 0; attempt < CITATION_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, (15 + Math.random() * 35) * attempt));

      if (!(await artifact.isLive())) throw new CitationRequestError("Artifact not found.", 404);
    }

    const stored = await readStoredCitations(env, artifact.id);
    const mutation = mutate(stored.record);

    if (mutation.record === stored.record) {
      return { value: mutation.value, rev: stored.record.rev ?? 0 };
    }

    const serialized = JSON.stringify(mutation.record);

    if (new TextEncoder().encode(serialized).byteLength > CITATION_LIMITS.recordBytes) {
      throw new CitationRequestError(
        `Citations may use at most ${CITATION_LIMITS.recordBytes} serialized bytes.`,
        413,
      );
    }

    const result = await env.ARTIFACTS.put(citationObjectKey(artifact.id), serialized, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      onlyIf: stored.etag ? { etagMatches: stored.etag } : { etagDoesNotMatch: "*" },
    });

    if (result !== null) {
      if (!(await artifact.isLive())) {
        if (await artifact.isDeleted()) await env.ARTIFACTS.delete(citationObjectKey(artifact.id));

        throw new CitationRequestError("Artifact not found.", 404);
      }

      return { value: mutation.value, rev: mutation.record.rev ?? 0 };
    }
  }

  throw new CitationRequestError("Citations changed concurrently. Retry the request.", 409);
}

function updatedRecord(
  record: CitationRecord,
  citations: PdfCitation[],
  now: string,
): CitationRecord {
  return {
    schemaVersion: 1,
    rev: (record.rev ?? 0) + 1,
    citations,
    updatedAt: now,
  };
}

function emptyCitations(): CitationRecord {
  return { schemaVersion: 1, citations: [], updatedAt: null };
}

async function readStoredCitations(env: CitationStorageEnv, id: string): Promise<StoredCitations> {
  const object = await env.ARTIFACTS.get(citationObjectKey(id));

  if (!object) {
    return { record: emptyCitations(), etag: null };
  }

  const parsed: unknown = JSON.parse(await object.text());

  if (isCitationRecord(parsed)) {
    return { record: parsed, etag: object.etag };
  }

  throw new SyntaxError(`Stored citations for ${id} do not match schema version 1.`);
}

// This boundary validates untrusted JSON from HTTP requests and stored R2 records.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoredRect(value: unknown): value is CitationRect {
  if (!isPlainObject(value)) return false;

  return (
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

function isStoredCitation(value: unknown): value is PdfCitation {
  if (!isPlainObject(value)) return false;

  if (typeof value.id !== "string" || !isValidCitationId(value.id)) return false;

  if (
    typeof value.version !== "number" ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1
  )
    return false;

  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;

  if (
    value.page !== undefined &&
    (typeof value.page !== "number" || !isValidPageNumber(value.page))
  )
    return false;

  if (
    value.endPage !== undefined &&
    (typeof value.endPage !== "number" || !isValidPageNumber(value.endPage))
  ) {
    return false;
  }

  if (value.quote !== undefined && typeof value.quote !== "string") return false;

  if (value.prefix !== undefined && typeof value.prefix !== "string") return false;

  if (value.suffix !== undefined && typeof value.suffix !== "string") return false;

  if (value.label !== undefined && typeof value.label !== "string") return false;

  if (value.note !== undefined && typeof value.note !== "string") return false;

  if (
    value.rects !== undefined &&
    (!Array.isArray(value.rects) || !value.rects.every(isStoredRect))
  ) {
    return false;
  }

  return true;
}

function isCitationRecord(value: unknown): value is CitationRecord {
  if (!isPlainObject(value) || value.schemaVersion !== 1) return false;

  if (
    value.rev !== undefined &&
    (typeof value.rev !== "number" || !Number.isSafeInteger(value.rev) || value.rev < 0)
  ) {
    return false;
  }

  if (value.updatedAt !== null && typeof value.updatedAt !== "string") return false;

  return Array.isArray(value.citations) && value.citations.every(isStoredCitation);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const lengthHeader = request.headers.get("Content-Length");

  if (lengthHeader !== null) {
    const parsedLength = Number(lengthHeader);

    if (Number.isFinite(parsedLength) && parsedLength > CITATION_LIMITS.requestBytes) {
      throw new CitationRequestError(
        `Request body exceeds ${CITATION_LIMITS.requestBytes} bytes.`,
        413,
      );
    }
  }

  const raw = await request.text();

  if (new TextEncoder().encode(raw).byteLength > CITATION_LIMITS.requestBytes) {
    throw new CitationRequestError(
      `Request body exceeds ${CITATION_LIMITS.requestBytes} bytes.`,
      413,
    );
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CitationRequestError("Request body must be valid JSON.", 400);
  }

  if (!isPlainObject(parsed)) {
    throw new CitationRequestError("Request body must be a JSON object.", 400);
  }

  return parsed;
}

interface ParsedCitationItem {
  input: PdfCitationInput;
  version: number;
}

function parseBatchItems(value: unknown, artifact: CitationArtifact): ParsedCitationItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CitationRequestError("citations must be a non-empty array.", 400);
  }

  if (value.length > CITATION_LIMITS.batchItems) {
    throw new CitationRequestError(
      `At most ${CITATION_LIMITS.batchItems} citations may be created in one batch.`,
      400,
    );
  }

  const parsed: ParsedCitationItem[] = [];

  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];

    if (!isPlainObject(item)) {
      throw new CitationRequestError(`citations[${index}] must be an object.`, 400);
    }

    parsed.push(parseCitationInput(item, artifact));
  }

  return parsed;
}

function parseOptionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value !== "string") {
    throw new CitationRequestError(`${field} must be a string.`, 400);
  }

  const trimmed = value.trim();

  if (!trimmed) return undefined;

  if (trimmed.length > maxLength) {
    throw new CitationRequestError(`${field} must be at most ${maxLength} characters.`, 400);
  }

  return trimmed;
}

function parseOptionalPage(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value !== "number" || !isValidPageNumber(value)) {
    throw new CitationRequestError(
      `${field} must be an integer between 1 and ${CITATION_LIMITS.maxPage}.`,
      400,
    );
  }

  return value;
}

function parseOptionalRects(
  value: unknown,
  defaultPage: number | undefined,
): CitationRect[] | undefined {
  if (value === undefined || value === null) return undefined;

  if (!Array.isArray(value)) {
    throw new CitationRequestError("rects must be an array.", 400);
  }

  if (value.length === 0) return undefined;

  if (value.length > CITATION_LIMITS.rects) {
    throw new CitationRequestError(`At most ${CITATION_LIMITS.rects} rects are allowed.`, 400);
  }

  const rects: CitationRect[] = [];

  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];

    if (!isPlainObject(item)) {
      throw new CitationRequestError(`rects[${index}] must be an object.`, 400);
    }

    const page = item.page === undefined ? defaultPage : item.page;

    if (
      typeof page !== "number" ||
      typeof item.x !== "number" ||
      typeof item.y !== "number" ||
      typeof item.w !== "number" ||
      typeof item.h !== "number"
    ) {
      throw new CitationRequestError(
        `rects[${index}] must include numeric page, x, y, w, and h values.`,
        400,
      );
    }

    const normalized = normalizeCitationRect({
      page,
      x: item.x,
      y: item.y,
      w: item.w,
      h: item.h,
    });

    if (!normalized) {
      throw new CitationRequestError(
        `rects[${index}] coordinates must be normalized within [0, 1] with positive width and height.`,
        400,
      );
    }

    rects.push(normalized);
  }

  return rects;
}

function parseCitationInput(
  body: Record<string, unknown>,
  artifact: CitationArtifact,
): ParsedCitationItem {
  const allowed = new Set([
    "page",
    "endPage",
    "quote",
    "prefix",
    "suffix",
    "rects",
    "label",
    "note",
    "version",
  ]);

  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new CitationRequestError(`Unknown citation field: ${key}.`, 400);
    }
  }

  const page = parseOptionalPage(body.page, "page");
  const endPage = parseOptionalPage(body.endPage, "endPage");
  const quote = parseOptionalString(body.quote, "quote", CITATION_LIMITS.quote);
  const prefix = parseOptionalString(body.prefix, "prefix", CITATION_LIMITS.context);
  const suffix = parseOptionalString(body.suffix, "suffix", CITATION_LIMITS.context);
  const label = parseOptionalString(body.label, "label", CITATION_LIMITS.label);
  const note = parseOptionalString(body.note, "note", CITATION_LIMITS.note);
  const rects = parseOptionalRects(body.rects, page);

  const effectivePage = page ?? rects?.[0]?.page;

  if (endPage !== undefined) {
    if (effectivePage === undefined) {
      throw new CitationRequestError("endPage requires page.", 400);
    }

    if (endPage < effectivePage) {
      throw new CitationRequestError("endPage must be greater than or equal to page.", 400);
    }
  }

  if (effectivePage === undefined && !quote && (!rects || rects.length === 0)) {
    throw new CitationRequestError(
      "A citation must specify at least one of page, quote, or rects.",
      400,
    );
  }

  let version = artifact.version;

  if (body.version !== undefined && body.version !== null) {
    if (
      typeof body.version !== "number" ||
      !Number.isSafeInteger(body.version) ||
      !artifact.versions.includes(body.version)
    ) {
      throw new CitationRequestError("version does not match a retained artifact version.", 400);
    }

    version = body.version;
  }

  const input: PdfCitationInput = {};

  if (effectivePage !== undefined) input.page = effectivePage;

  if (endPage !== undefined && effectivePage !== undefined && endPage > effectivePage) {
    input.endPage = endPage;
  }

  if (quote) input.quote = quote;

  if (prefix) input.prefix = prefix;

  if (suffix) input.suffix = suffix;

  if (rects && rects.length > 0) input.rects = rects;

  if (label) input.label = label;

  if (note) input.note = note;

  return { input, version };
}
// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type

function randomCitationId(): string {
  const bytes = new Uint8Array(8);

  crypto.getRandomValues(bytes);

  return `c_${base64Url(bytes)}`;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function ifNoneMatchIncludes(header: string | null, tag: string): boolean {
  if (!header) return false;

  return header
    .split(",")
    .map((candidate) => candidate.trim().replace(/^W\//, ""))
    .includes(tag);
}

function citationHeaders(): Headers {
  return new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  });
}

type CitationResponsePayload =
  | { error: string }
  | { deleted: true; id: string; rev: number }
  | { id: string; version: number; citation: PdfCitation; rev: number }
  | { id: string; version: number; citations: PdfCitation[]; rev: number }
  | {
      id: string;
      version: number;
      title: string;
      filename: string;
      citations: PdfCitation[];
      rev: number;
    };

function citationJson(payload: CitationResponsePayload, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: citationHeaders() });
}
