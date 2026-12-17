export const CITATION_LIMITS = {
  citations: 500,
  quote: 2000,
  context: 200,
  label: 200,
  note: 2000,
  rects: 16,
  maxPage: 100000,
  recordBytes: 512 * 1024,
  requestBytes: 64 * 1024,
  batchItems: 50,
} as const;

export interface CitationRect {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfCitationInput {
  page?: number;
  endPage?: number;
  quote?: string;
  prefix?: string;
  suffix?: string;
  rects?: CitationRect[];
  label?: string;
  note?: string;
}

export interface PdfCitation extends PdfCitationInput {
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CitationRecord {
  schemaVersion: 1;
  rev?: number;
  citations: PdfCitation[];
  updatedAt: string | null;
}

export type CitationUrlTarget =
  | { kind: "id"; id: string }
  | { kind: "inline"; citation: PdfCitationInput };

const CITATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const RECT_EPSILON = 0.001;

function roundCoord(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function isValidCitationId(value: string): boolean {
  return CITATION_ID_PATTERN.test(value);
}

export function isValidPageNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= CITATION_LIMITS.maxPage;
}

export function normalizeCitationRect(rect: CitationRect): CitationRect | null {
  if (!isValidPageNumber(rect.page)) return null;

  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h)
  ) {
    return null;
  }

  if (rect.x < 0 || rect.x >= 1 || rect.y < 0 || rect.y >= 1) return null;

  if (rect.w <= 0 || rect.w > 1 || rect.h <= 0 || rect.h > 1) return null;

  if (rect.x + rect.w > 1 + RECT_EPSILON || rect.y + rect.h > 1 + RECT_EPSILON) return null;

  const x = roundCoord(rect.x);
  const y = roundCoord(rect.y);
  const w = roundCoord(Math.min(rect.w, 1 - x));
  const h = roundCoord(Math.min(rect.h, 1 - y));

  if (w <= 0 || h <= 0) return null;

  return { page: rect.page, x, y, w, h };
}

export function parseRectSpec(spec: string, defaultPage?: number): CitationRect | null {
  const trimmed = spec.trim();

  if (!trimmed) return null;

  let page = defaultPage;
  let coordsPart = trimmed;
  const colonIndex = trimmed.indexOf(":");

  if (colonIndex !== -1) {
    const pagePart = trimmed.slice(0, colonIndex).trim();

    if (!/^\d+$/.test(pagePart)) return null;

    page = Number(pagePart);
    coordsPart = trimmed.slice(colonIndex + 1).trim();
  }

  if (page === undefined || !isValidPageNumber(page)) return null;

  const parts = coordsPart.split(",").map((part) => part.trim());

  if (parts.length !== 4 || parts.some((part) => part.length === 0)) return null;

  const [x, y, w, h] = parts.map(Number);

  if (x === undefined || y === undefined || w === undefined || h === undefined) return null;

  return normalizeCitationRect({ page, x, y, w, h });
}

export function formatRectSpec(rect: CitationRect): string {
  return `${rect.page}:${roundCoord(rect.x)},${roundCoord(rect.y)},${roundCoord(rect.w)},${roundCoord(rect.h)}`;
}

export function formatPageRange(page?: number, endPage?: number): string {
  if (page === undefined) return "";

  if (endPage !== undefined && endPage > page) return `pp. ${page}–${endPage}`;

  return `p. ${page}`;
}

export function buildCitationUrl(baseUrl: string, citeId: string): string {
  const url = new URL(baseUrl);

  url.searchParams.set("cite", citeId);
  url.hash = "";

  return url.toString();
}

export function buildStatelessCitationUrl(baseUrl: string, input: PdfCitationInput): string {
  const url = new URL(baseUrl);
  const params = new URLSearchParams();

  if (input.page !== undefined) params.set("page", String(input.page));

  if (input.endPage !== undefined && input.page !== undefined && input.endPage > input.page) {
    params.set("endPage", String(input.endPage));
  }

  if (input.quote) params.set("quote", input.quote);

  if (input.prefix) params.set("prefix", input.prefix);

  if (input.suffix) params.set("suffix", input.suffix);

  if (input.rects) {
    for (const rect of input.rects) {
      params.append("rect", formatRectSpec(rect));
    }
  }

  if (input.label) params.set("label", input.label);

  if (input.note) params.set("note", input.note);

  url.searchParams.delete("cite");
  url.hash = params.toString();

  return url.toString();
}

function parsePositiveInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());

  return isValidPageNumber(parsed) ? parsed : undefined;
}

function parseTrimmedString(value: string | null, maxLength: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();

  if (!trimmed) return undefined;

  return trimmed.slice(0, maxLength);
}

function parseHashParams(hash: string): URLSearchParams {
  const stripped = hash.startsWith("#") ? hash.slice(1) : hash;
  const query = stripped.startsWith("?") ? stripped.slice(1) : stripped;

  if (!query || !query.includes("=")) return new URLSearchParams();

  return new URLSearchParams(query);
}

export function parseCitationTargetFromLocation(
  search: string,
  hash: string,
): CitationUrlTarget | null {
  const queryParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const hashParams = parseHashParams(hash);

  const citeId = (queryParams.get("cite") ?? hashParams.get("cite"))?.trim();

  if (citeId && isValidCitationId(citeId)) {
    return { kind: "id", id: citeId };
  }

  const pick = (key: string): string | null => queryParams.get(key) ?? hashParams.get(key);

  const page = parsePositiveInt(pick("page"));
  const rawEndPage = parsePositiveInt(pick("endPage"));

  const endPage =
    page !== undefined && rawEndPage !== undefined && rawEndPage >= page ? rawEndPage : undefined;

  const quote = parseTrimmedString(pick("quote"), CITATION_LIMITS.quote);
  const prefix = parseTrimmedString(pick("prefix"), CITATION_LIMITS.context);
  const suffix = parseTrimmedString(pick("suffix"), CITATION_LIMITS.context);
  const label = parseTrimmedString(pick("label"), CITATION_LIMITS.label);
  const note = parseTrimmedString(pick("note"), CITATION_LIMITS.note);

  const rawRectSpecs = [...queryParams.getAll("rect"), ...hashParams.getAll("rect")];
  const rects: CitationRect[] = [];

  for (const rawSpec of rawRectSpecs) {
    for (const part of rawSpec.split(";")) {
      if (rects.length >= CITATION_LIMITS.rects) break;

      const trimmed = part.trim();

      if (!trimmed) continue;

      const parsed = parseRectSpec(trimmed, page);

      if (parsed) rects.push(parsed);
    }
  }

  const effectivePage = page ?? rects[0]?.page;

  if (effectivePage === undefined && !quote && rects.length === 0) return null;

  const citation: PdfCitationInput = {};

  if (effectivePage !== undefined) citation.page = effectivePage;

  if (endPage !== undefined && effectivePage !== undefined && endPage > effectivePage) {
    citation.endPage = endPage;
  }

  if (quote) citation.quote = quote;

  if (prefix) citation.prefix = prefix;

  if (suffix) citation.suffix = suffix;

  if (rects.length > 0) citation.rects = rects;

  if (label) citation.label = label;

  if (note) citation.note = note;

  return { kind: "inline", citation };
}
