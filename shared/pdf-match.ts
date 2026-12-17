export type PdfMatchStrategy = "exact" | "compact" | "bookend";

export interface PdfTextMatch {
  start: number;
  end: number;
  strategy: PdfMatchStrategy;
  score: number;
}

export interface PdfPageText {
  page: number;
  text: string;
}

export interface PdfPageSpan {
  page: number;
  start: number;
  end: number;
}

export interface PdfDocumentMatch {
  startPage: number;
  endPage: number;
  spans: PdfPageSpan[];
  strategy: PdfMatchStrategy;
  score: number;
}

interface MappedText {
  text: string;
  starts: number[];
  ends: number[];
}

const CONTEXT_WINDOW = 48;

const MIN_COMPACT_LENGTH = 3;

const MIN_BOOKEND_LENGTH = 48;

const LIGATURES = new Map<string, string>([
  ["\ufb00", "ff"],
  ["\ufb01", "fi"],
  ["\ufb02", "fl"],
  ["\ufb03", "ffi"],
  ["\ufb04", "ffl"],
  ["\ufb05", "st"],
  ["\ufb06", "st"],
]);

function isIgnoredChar(char: string): boolean {
  return (
    char === "\u00ad" ||
    char === "\u200b" ||
    char === "\u200c" ||
    char === "\u200d" ||
    char === "\ufeff"
  );
}

function isWhitespaceChar(char: string): boolean {
  return char.trim() === "" || char === "\u00a0" || char === "\u2028" || char === "\u2029";
}

function canonicalizeChar(char: string): string {
  const ligature = LIGATURES.get(char);

  if (ligature) return ligature;

  if (
    char === "\u201c" ||
    char === "\u201d" ||
    char === "\u201e" ||
    char === "\u201f" ||
    char === "\u00ab" ||
    char === "\u00bb"
  ) {
    return '"';
  }

  if (char === "\u2018" || char === "\u2019" || char === "\u201a" || char === "\u201b") {
    return "'";
  }

  if (
    char === "\u2010" ||
    char === "\u2011" ||
    char === "\u2012" ||
    char === "\u2013" ||
    char === "\u2014" ||
    char === "\u2212"
  ) {
    return "-";
  }

  return char.toLowerCase();
}

export function normalizeWithMap(raw: string): MappedText {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let inSpace = true;

  for (let index = 0; index < raw.length;) {
    const codePoint = raw.codePointAt(index)!;
    const width = codePoint > 0xffff ? 2 : 1;
    const rawChar = raw.slice(index, index + width);
    const nextIndex = index + width;

    if (isIgnoredChar(rawChar)) {
      index = nextIndex;
      continue;
    }

    if (isWhitespaceChar(rawChar)) {
      if (!inSpace) {
        chars.push(" ");
        starts.push(index);
        ends.push(nextIndex);
        inSpace = true;
      } else if (ends.length > 0 && chars[chars.length - 1] === " ") {
        ends[ends.length - 1] = nextIndex;
      }

      index = nextIndex;
      continue;
    }

    const mapped = canonicalizeChar(rawChar);

    for (const outChar of mapped) {
      chars.push(outChar);
      starts.push(index);
      ends.push(nextIndex);
    }

    inSpace = false;
    index = nextIndex;
  }

  while (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    starts.pop();
    ends.pop();
  }

  return { text: chars.join(""), starts, ends };
}

export function compactWithMap(raw: string): MappedText {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  for (let index = 0; index < raw.length;) {
    const codePoint = raw.codePointAt(index)!;
    const width = codePoint > 0xffff ? 2 : 1;
    const rawChar = raw.slice(index, index + width);
    const nextIndex = index + width;

    if (isIgnoredChar(rawChar) || isWhitespaceChar(rawChar)) {
      index = nextIndex;
      continue;
    }

    const mapped = canonicalizeChar(rawChar);

    for (const outChar of mapped) {
      if (/[\p{L}\p{N}]/u.test(outChar)) {
        chars.push(outChar);
        starts.push(index);
        ends.push(nextIndex);
      }
    }

    index = nextIndex;
  }

  return { text: chars.join(""), starts, ends };
}

function scoreContext(
  haystack: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string,
): number {
  const wantedBefore = prefix.trimEnd().slice(-CONTEXT_WINDOW);
  const wantedAfter = suffix.trimStart().slice(0, CONTEXT_WINDOW);
  const before = haystack.slice(Math.max(0, start - CONTEXT_WINDOW), start).trimEnd();
  const after = haystack.slice(end, end + CONTEXT_WINDOW).trimStart();

  let tailScore = 0;

  while (
    tailScore < before.length &&
    tailScore < wantedBefore.length &&
    before[before.length - 1 - tailScore] === wantedBefore[wantedBefore.length - 1 - tailScore]
  ) {
    tailScore += 1;
  }

  let headScore = 0;

  while (
    headScore < after.length &&
    headScore < wantedAfter.length &&
    after[headScore] === wantedAfter[headScore]
  ) {
    headScore += 1;
  }

  return tailScore + headScore;
}

function findBestSubstring(
  haystack: MappedText,
  needle: string,
  prefix: string,
  suffix: string,
): { ns: number; ne: number; score: number } | null {
  if (!needle) return null;

  let best: { ns: number; ne: number; score: number } | null = null;

  for (
    let at = haystack.text.indexOf(needle);
    at !== -1;
    at = haystack.text.indexOf(needle, at + 1)
  ) {
    const ne = at + needle.length;
    const score = scoreContext(haystack.text, at, ne, prefix, suffix);

    if (!best || score > best.score) {
      best = { ns: at, ne, score };
    }
  }

  return best;
}

interface RawBounds {
  start: number;
  end: number;
}

function trimRawBounds(raw: string, start: number, end: number): RawBounds {
  let s = start;
  let e = end;

  while (s < e && isWhitespaceChar(raw[s] ?? "")) s += 1;

  while (e > s && isWhitespaceChar(raw[e - 1] ?? "")) e -= 1;

  return { start: s, end: e };
}

function extractSignificantWords(text: string): string[] {
  const words = normalizeWithMap(text)
    .text.split(/[^a-z0-9]+/i)
    .filter((word) => word.length >= 4);

  return [...new Set(words)];
}

function tokenOverlapRatio(quote: string, candidateRaw: string): number {
  const quoteWords = extractSignificantWords(quote);

  if (quoteWords.length === 0) return 1;

  const compactCandidate = compactWithMap(candidateRaw).text;
  let matched = 0;

  for (const word of quoteWords) {
    if (compactCandidate.includes(word)) matched += 1;
  }

  return matched / quoteWords.length;
}

function findBookendMatch(
  raw: string,
  compactRaw: MappedText,
  compactQuote: string,
  compactPrefix: string,
  compactSuffix: string,
  rawQuote: string,
): PdfTextMatch | null {
  if (compactQuote.length < MIN_BOOKEND_LENGTH) return null;

  const anchorLen = Math.min(28, Math.max(14, Math.floor(compactQuote.length / 4)));
  const head = compactQuote.slice(0, anchorLen);
  const tail = compactQuote.slice(-anchorLen);
  const minSpan = Math.floor(compactQuote.length * 0.65);
  const maxSpan = Math.ceil(compactQuote.length * 1.45);

  const headPositions: number[] = [];

  for (
    let at = compactRaw.text.indexOf(head);
    at !== -1;
    at = compactRaw.text.indexOf(head, at + 1)
  ) {
    headPositions.push(at);
  }

  if (headPositions.length === 0) return null;

  let best: { start: number; end: number; score: number; delta: number } | null = null;

  for (const hs of headPositions) {
    const searchFrom = Math.max(hs + 1, hs + minSpan - anchorLen);
    const searchLimit = hs + maxSpan - anchorLen;

    for (
      let ts = compactRaw.text.indexOf(tail, searchFrom);
      ts !== -1 && ts <= searchLimit;
      ts = compactRaw.text.indexOf(tail, ts + 1)
    ) {
      const te = ts + anchorLen;
      const spanLen = te - hs;

      if (spanLen < minSpan || spanLen > maxSpan) continue;

      const rawStart = compactRaw.starts[hs];
      const rawEnd = compactRaw.ends[te - 1];

      if (rawStart === undefined || rawEnd === undefined) continue;

      const trimmed = trimRawBounds(raw, rawStart, rawEnd);

      if (tokenOverlapRatio(rawQuote, raw.slice(trimmed.start, trimmed.end)) < 0.7) continue;

      const score = scoreContext(compactRaw.text, hs, te, compactPrefix, compactSuffix);
      const delta = Math.abs(spanLen - compactQuote.length);

      if (!best || score > best.score || (score === best.score && delta < best.delta)) {
        best = { start: trimmed.start, end: trimmed.end, score, delta };
      }
    }
  }

  if (!best) return null;

  return {
    start: best.start,
    end: best.end,
    strategy: "bookend",
    score: best.score,
  };
}

export function locatePdfQuote(
  raw: string,
  quote: string,
  prefix = "",
  suffix = "",
): PdfTextMatch | null {
  if (!raw || !quote.trim()) return null;

  const normRaw = normalizeWithMap(raw);
  const normQuote = normalizeWithMap(quote).text;

  if (!normQuote) return null;

  const normPrefix = normalizeWithMap(prefix).text;
  const normSuffix = normalizeWithMap(suffix).text;

  const exactHit = findBestSubstring(normRaw, normQuote, normPrefix, normSuffix);

  if (exactHit) {
    const rawStart = normRaw.starts[exactHit.ns];
    const rawEnd = normRaw.ends[exactHit.ne - 1];

    if (rawStart !== undefined && rawEnd !== undefined) {
      const trimmed = trimRawBounds(raw, rawStart, rawEnd);

      return {
        start: trimmed.start,
        end: trimmed.end,
        strategy: "exact",
        score: exactHit.score,
      };
    }
  }

  const compactRaw = compactWithMap(raw);
  const compactQuote = compactWithMap(quote).text;

  if (compactQuote.length < MIN_COMPACT_LENGTH) return null;

  const compactPrefix = compactWithMap(prefix).text;
  const compactSuffix = compactWithMap(suffix).text;

  const compactHit = findBestSubstring(compactRaw, compactQuote, compactPrefix, compactSuffix);

  if (compactHit) {
    const rawStart = compactRaw.starts[compactHit.ns];
    const rawEnd = compactRaw.ends[compactHit.ne - 1];

    if (rawStart !== undefined && rawEnd !== undefined) {
      const trimmed = trimRawBounds(raw, rawStart, rawEnd);

      return {
        start: trimmed.start,
        end: trimmed.end,
        strategy: "compact",
        score: compactHit.score,
      };
    }
  }

  return findBookendMatch(raw, compactRaw, compactQuote, compactPrefix, compactSuffix, quote);
}

function matchAdjacentPages(
  first: PdfPageText,
  second: PdfPageText,
  quote: string,
  prefix: string,
  suffix: string,
): PdfDocumentMatch | null {
  if (!first.text || !second.text) return null;

  const separator = "\n";
  const combined = `${first.text}${separator}${second.text}`;
  const hit = locatePdfQuote(combined, quote, prefix, suffix);

  if (!hit) return null;

  const boundary = first.text.length;
  const secondOffset = boundary + separator.length;

  if (hit.end <= boundary) {
    return {
      startPage: first.page,
      endPage: first.page,
      spans: [{ page: first.page, start: hit.start, end: hit.end }],
      strategy: hit.strategy,
      score: hit.score,
    };
  }

  if (hit.start >= secondOffset) {
    return {
      startPage: second.page,
      endPage: second.page,
      spans: [{ page: second.page, start: hit.start - secondOffset, end: hit.end - secondOffset }],
      strategy: hit.strategy,
      score: hit.score,
    };
  }

  const firstTrimmed = trimRawBounds(first.text, hit.start, boundary);
  const secondTrimmed = trimRawBounds(second.text, 0, hit.end - secondOffset);
  const spans: PdfPageSpan[] = [];

  if (firstTrimmed.end > firstTrimmed.start) {
    spans.push({ page: first.page, start: firstTrimmed.start, end: firstTrimmed.end });
  }

  if (secondTrimmed.end > secondTrimmed.start) {
    spans.push({ page: second.page, start: secondTrimmed.start, end: secondTrimmed.end });
  }

  if (spans.length === 0) return null;

  return {
    startPage: spans[0]!.page,
    endPage: spans[spans.length - 1]!.page,
    spans,
    strategy: hit.strategy,
    score: hit.score,
  };
}

function strategyRank(strategy: PdfMatchStrategy): number {
  switch (strategy) {
    case "exact":
      return 3;
    case "compact":
      return 2;
    case "bookend":
      return 1;
  }
}

export function locatePdfQuoteAcrossPages(
  pages: readonly PdfPageText[],
  quote: string,
  prefix = "",
  suffix = "",
  preferredPage?: number,
): PdfDocumentMatch | null {
  if (pages.length === 0 || !quote.trim()) return null;

  const byPage = new Map<number, PdfPageText>();

  for (const entry of pages) byPage.set(entry.page, entry);

  if (preferredPage !== undefined) {
    const target = byPage.get(preferredPage);

    if (target) {
      const single = locatePdfQuote(target.text, quote, prefix, suffix);

      if (single) {
        return {
          startPage: target.page,
          endPage: target.page,
          spans: [{ page: target.page, start: single.start, end: single.end }],
          strategy: single.strategy,
          score: single.score,
        };
      }

      const next = byPage.get(preferredPage + 1);

      if (next) {
        const cross = matchAdjacentPages(target, next, quote, prefix, suffix);

        if (cross) return cross;
      }
    }
  }

  let best: PdfDocumentMatch | null = null;

  const consider = (candidate: PdfDocumentMatch): void => {
    if (!best) {
      best = candidate;

      return;
    }

    if (candidate.score !== best.score) {
      if (candidate.score > best.score) best = candidate;

      return;
    }

    if (strategyRank(candidate.strategy) !== strategyRank(best.strategy)) {
      if (strategyRank(candidate.strategy) > strategyRank(best.strategy)) best = candidate;

      return;
    }

    if (preferredPage !== undefined) {
      const candidateDist = Math.abs(candidate.startPage - preferredPage);
      const bestDist = Math.abs(best.startPage - preferredPage);

      if (candidateDist < bestDist) best = candidate;
    }
  };

  for (const entry of pages) {
    const single = locatePdfQuote(entry.text, quote, prefix, suffix);

    if (single) {
      consider({
        startPage: entry.page,
        endPage: entry.page,
        spans: [{ page: entry.page, start: single.start, end: single.end }],
        strategy: single.strategy,
        score: single.score,
      });
    }
  }

  if (best) return best;

  for (let index = 0; index + 1 < pages.length; index += 1) {
    const first = pages[index]!;
    const second = pages[index + 1]!;

    if (second.page !== first.page + 1) continue;

    const cross = matchAdjacentPages(first, second, quote, prefix, suffix);

    if (cross) consider(cross);
  }

  return best;
}
