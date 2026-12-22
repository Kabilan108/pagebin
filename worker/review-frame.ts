import { REVIEW_LIMITS, type ReviewMode } from "../shared/review";

// Runs inside every standard document frame, before the artifact's own scripts.
//
// Links to other hosts open in a new tab because the sandbox blocks top-level navigation and
// most sites refuse to be framed.
//
// The review half owns everything that must happen inside the artifact's origin: selection
// capture, anchor resolution, highlight marks, jump emphasis, and reading and writing decision
// form controls. All review state lives in the viewer; this script only answers messages.
//
// Viewer -> frame
//   pb:ping                                       ask for pb:ready again
//   pb:highlights       { items: [{ id, anchor, state }] }
//   pb:draft            { anchor | null }         provisional highlight while composing
//   pb:jump             { id, hash? }             show a highlight, following its hash route first
//   pb:jump-decision    { id }                    owner mode only
//   pb:active           { id | null }             mark one comment's highlight as selected
//   pb:decisions-apply  { values: { [id]: { [name]: value } } }  owner mode only
//   pb:clear-selection
// Frame -> viewer
//   pb:ready            { path }
//   pb:selection        { anchor | null, rect, end, start }
//   pb:tab              { anchor, rect, end, start }  Tab pressed with text selected
//   pb:resolved         { results: [{ id, state, found, start }] }  sent when results change
//   pb:jump-result      { id, ok }                ok is false when the text could not be shown
//   pb:highlight-click  { id | null, ids, rect, end }  ids lists nested highlights, innermost first
//   pb:active-rect      { id, rect, end, visible }  the selected highlight moved; visible is false
//                                                 once no fragment shows in the frame viewport
//   pb:decisions        { decisions: [{ id, question, start, controls, values, notOffered }] }
//   pb:decision-input   { id, name, values }
//
// Anchors are { quote, prefix, suffix, hash? }; the viewer stamps the version. hash is the
// frame's location.hash when the text was selected, so single-page apps that route by hash can
// be navigated back to it. Text is compared after collapsing whitespace so a quote survives
// re-rendering. Decisions are [data-pb-decision] sections whose control names are the decision
// id or "<id>:<suffix>"; the authored default is the agent's recommendation.
//
// Highlights follow the document: a MutationObserver re-runs reconciliation when the artifact
// re-renders, and reconciliation leaves the marks alone when they already match the anchors.
const EXTERNAL_LINK_SCRIPT_BODY = `
  const navigatesFrame = (link) => ["", "_self", "_top", "_parent"].includes((link.getAttribute("target") || "").toLowerCase());
  addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest("a[href], area[href]") : null;
    if (!link || link.hasAttribute("download") || !navigatesFrame(link)) return;
    const url = new URL(link.getAttribute("href"), document.baseURI);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.host === location.host) return;
    event.preventDefault();
    window.open(url.href, "_blank", "noopener,noreferrer");
  });
`;

export interface QuoteLocation {
  ns: number;
  ne: number;
  score: number;
}

// Finds the occurrence of quote in norm whose surroundings best match the anchor's context.
// score counts matching context characters, up to `context` on each side. Embedded in the
// frame script.
export function locateQuote(
  norm: string,
  quote: string,
  prefix: string,
  suffix: string,
  context: number,
): QuoteLocation | null {
  if (!quote) return null;

  const wantedBefore = prefix.slice(-context);
  const wantedAfter = suffix.slice(0, context);
  let best: QuoteLocation | null = null;

  for (let at = norm.indexOf(quote); at !== -1; at = norm.indexOf(quote, at + 1)) {
    const before = norm.slice(Math.max(0, at - context), at);
    const after = norm.slice(at + quote.length, at + quote.length + context);
    let score = 0;

    while (
      score < before.length &&
      score < wantedBefore.length &&
      before[before.length - 1 - score] === wantedBefore[wantedBefore.length - 1 - score]
    ) {
      score += 1;
    }

    let head = 0;

    while (head < after.length && head < wantedAfter.length && after[head] === wantedAfter[head]) {
      head += 1;
    }

    score += head;

    if (!best || score > best.score) best = { ns: at, ne: at + quote.length, score };
  }

  return best;
}

// A match for an anchor made on another hash route only counts when its context agrees, so a
// short quote such as an item id is not highlighted in a navigation list that repeats it.
// Embedded in the frame script.
export function contextIsStrong(score: number, contextLength: number): boolean {
  return contextLength > 0 && score >= Math.min(12, contextLength);
}

export type FrameAnchorState = "found" | "elsewhere" | "missing";

// offView: the anchor was made on another hash route. hidden: every mark is out of the layout,
// as in a closed <details> or an inactive tab. Text that is hidden on the anchor's own route
// still counts as found, because a jump can reveal it. Embedded in the frame script.
export function anchorStateFor(
  marked: boolean,
  offView: boolean,
  hidden: boolean,
): FrameAnchorState {
  if (!marked) return offView ? "elsewhere" : "missing";

  return hidden && offView ? "elsewhere" : "found";
}

export interface ReapplyBudget {
  wait: (now: number) => number;
  record: (now: number) => boolean;
  reset: () => void;
}

// Bounds how often document mutations may rewrite the marks. An artifact that re-renders in
// response to the marks themselves would otherwise ping-pong forever; past `limit` rewrites in
// `windowMs` the observer backs off, doubling up to maxBackoffMs, until the reader interacts.
// record returns true when it started a backoff. Embedded in the frame script.
export function createReapplyBudget(
  limit: number,
  windowMs: number,
  maxBackoffMs: number,
): ReapplyBudget {
  let times: number[] = [];
  let backoff = 0;
  let until = 0;

  return {
    wait: (now) => Math.max(0, until - now),
    record: (now) => {
      times = times.filter((time) => now - time < windowMs);
      times.push(now);

      if (times.length <= limit) return false;

      backoff = Math.min(maxBackoffMs, backoff ? backoff * 2 : windowMs);
      until = now + backoff;
      times = [];

      return true;
    },
    reset: () => {
      times = [];
      backoff = 0;
      until = 0;
    },
  };
}

const REVIEW_FRAME_SCRIPT_BODY = `
  if (window.parent === window) return;

  const CONTEXT = 32;
  const DEBOUNCE_MS = 140;
  const RECONCILE_DELAY_MS = 90;
  const SETTLE_QUIET_MS = 80;
  const SETTLE_MAX_MS = 600;
  const SHARED = REVIEW_MODE === "shared";
  const MARK = "mark[data-pb-id]";
  const SKIPPED = "script,style,noscript,textarea,select,option,template,svg,[contenteditable],[data-pagebin]";
  const CONTROL_SELECTOR = "input,select,textarea";
  const EDITABLE = "input,textarea,select,[contenteditable]:not([contenteditable=false]),[contenteditable]:not([contenteditable=false]) *";
  const OBSERVED = { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open", "aria-hidden", "aria-selected", "aria-expanded"] };

  const post = (message) => window.parent.postMessage(message, VIEWER_ORIGIN);
  const root = () => document.body;
  const isSpace = (ch) => ch.trim() === "";
  const isString = (value) => typeof value === "string";

  // ---- text index ----
  // marked maps each highlight id to the raw range its marks cover and the non-space characters
  // inside them, so reconciliation can tell whether the marks already match the anchors.
  function textIndex() {
    const nodes = [];
    const starts = new Map();
    const marked = new Map();
    let raw = "";
    const body = root();
    if (body) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => (node.parentElement && node.parentElement.closest(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      let node;
      while ((node = walker.nextNode())) {
        const start = raw.length;
        nodes.push({ node, start });
        starts.set(node, start);
        raw += node.data;
        let weight = -1;
        for (let mark = node.parentElement.closest(MARK); mark; mark = mark.parentElement && mark.parentElement.closest(MARK)) {
          if (weight === -1) weight = [...node.data].filter((ch) => !isSpace(ch)).length;
          const id = mark.dataset.pbId;
          const markState = mark.dataset.pbState || "open";
          const range = marked.get(id);
          if (!range) {
            marked.set(id, { rs: start, re: raw.length, state: markState, weight });
            continue;
          }
          range.rs = Math.min(range.rs, start);
          range.re = Math.max(range.re, raw.length);
          range.weight += weight;
          if (range.state !== markState) range.state = "mixed";
        }
      }
    }
    let norm = "";
    const normToRaw = [];
    const rawToNorm = new Array(raw.length);
    let pendingSpace = false;
    let runStart = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (isSpace(ch)) {
        if (!pendingSpace) runStart = i;
        pendingSpace = norm.length > 0;
        rawToNorm[i] = norm.length;
        continue;
      }
      if (pendingSpace) {
        norm += " ";
        normToRaw.push(runStart);
        pendingSpace = false;
      }
      rawToNorm[i] = norm.length;
      norm += ch;
      normToRaw.push(i);
    }
    return { nodes, starts, marked, raw, norm, normToRaw, rawToNorm };
  }

  function rawOffset(container, offset, idx) {
    const start = idx.starts.get(container);
    if (start !== undefined) return start + Math.min(offset, container.data.length);
    const point = document.createRange();
    point.setStart(container, offset);
    for (const entry of idx.nodes) {
      if (point.comparePoint(entry.node, 0) >= 0) return entry.start;
    }
    return idx.raw.length;
  }

  const normAt = (rawIndex, idx) => (rawIndex < idx.raw.length ? idx.rawToNorm[rawIndex] : idx.norm.length);

  // The raw range of a normalized span, trimmed so marks start and end on visible characters.
  function rawRange(ns, ne, idx) {
    let rs = idx.normToRaw[ns];
    let re = idx.normToRaw[ne - 1] + 1;
    while (rs < re && isSpace(idx.raw[rs])) rs++;
    while (re > rs && isSpace(idx.raw[re - 1])) re--;
    return re > rs ? { rs, re } : null;
  }

  const LETTER = /[\\p{L}\\p{N}_]/u;
  function wordCharAt(text, i) {
    const ch = text[i];
    if (ch === undefined) return false;
    if (LETTER.test(ch)) return true;
    return (ch === "'" || ch === "\\u2019") && LETTER.test(text[i - 1] || "") && LETTER.test(text[i + 1] || "");
  }

  // The text node holding a normalized character, by binary search over the index.
  function nodeAtNorm(i, idx) {
    const rawIndex = idx.normToRaw[i];
    let low = 0;
    let high = idx.nodes.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (idx.nodes[mid].start <= rawIndex) low = mid;
      else high = mid - 1;
    }
    return idx.nodes[low] ? idx.nodes[low].node : null;
  }

  const blockCache = new Map();
  function blockOf(node) {
    let el = node.parentElement;
    while (el && el !== document.body) {
      if (!blockCache.has(el)) {
        const display = getComputedStyle(el).display;
        blockCache.set(el, !display.startsWith("inline") && display !== "contents");
      }
      if (blockCache.get(el)) return el;
      el = el.parentElement;
    }
    return el;
  }

  // Markup such as <h2>id</h2><p>The…</p> has no space between blocks, so a word only grows
  // across characters that share a block.
  function sameWord(a, b, idx) {
    if (!wordCharAt(idx.norm, a) || !wordCharAt(idx.norm, b)) return false;
    const left = nodeAtNorm(a, idx);
    const right = nodeAtNorm(b, idx);
    return left === right || (!!left && !!right && blockOf(left) === blockOf(right));
  }

  function pickRect(r) {
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }

  // ---- selection ----
  function currentSelection() {
    const sel = document.getSelection();
    const body = root();
    if (!body || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) return null;
    const idx = textIndex();
    let ns = normAt(rawOffset(range.startContainer, range.startOffset, idx), idx);
    let ne = normAt(rawOffset(range.endContainer, range.endOffset, idx), idx);
    while (ns < ne && idx.norm[ns] === " ") ns++;
    while (ne > ns && idx.norm[ne - 1] === " ") ne--;
    if (ne - ns < 1) return null;
    // Anchors cover whole words, so a drag that clips a word still quotes something readable.
    while (ns > 0 && sameWord(ns - 1, ns, idx)) ns--;
    while (ne < idx.norm.length && sameWord(ne - 1, ne, idx)) ne++;
    blockCache.clear();
    if (ne - ns > QUOTE_LIMIT) ne = ns + QUOTE_LIMIT;
    const rects = range.getClientRects();
    const anchor = {
      quote: idx.norm.slice(ns, ne),
      prefix: idx.norm.slice(Math.max(0, ns - CONTEXT), ns),
      suffix: idx.norm.slice(ne, ne + CONTEXT),
    };
    if (location.hash) anchor.hash = location.hash.slice(0, HASH_LIMIT);
    return {
      anchor,
      rect: pickRect(range.getBoundingClientRect()),
      end: pickRect(rects[rects.length - 1] || range.getBoundingClientRect()),
      start: ns,
    };
  }

  const selectingText = () => {
    const sel = document.getSelection();
    return !!sel && sel.rangeCount > 0 && !sel.isCollapsed;
  };

  // ---- marks ----
  // Splits each indexed text node once at every range boundary, then wraps every covered piece
  // in one mark per covering range, longest range outermost, so overlapping comments nest.
  // Pieces that are only whitespace stay unwrapped. parents collects nodes to normalize.
  function wrapRanges(ranges, idx, parents) {
    const sorted = [...ranges].sort((a, b) => a.rs - b.rs || b.re - a.re);
    let next = 0;
    let active = [];
    for (const entry of idx.nodes) {
      const start = entry.start;
      const end = start + entry.node.data.length;
      while (next < sorted.length && sorted[next].rs < end) active.push(sorted[next++]);
      active = active.filter((range) => range.re > start);
      if (active.length === 0) continue;
      const cuts = new Set();
      for (const range of active) {
        if (range.rs > start && range.rs < end) cuts.add(range.rs - start);
        if (range.re > start && range.re < end) cuts.add(range.re - start);
      }
      const offsets = [0, ...[...cuts].sort((a, b) => a - b), end - start];
      const pieces = [];
      let node = entry.node;
      for (let i = 1; i < offsets.length; i++) {
        const piece = node;
        if (i < offsets.length - 1) node = node.splitText(offsets[i] - offsets[i - 1]);
        pieces.push({ node: piece, from: start + offsets[i - 1], to: start + offsets[i] });
      }
      if (cuts.size > 0 && entry.node.parentNode) parents.add(entry.node.parentNode);
      for (const piece of pieces) {
        if (!piece.node.data.trim()) continue;
        const covering = active
          .filter((range) => range.rs <= piece.from && range.re >= piece.to)
          .sort((a, b) => b.re - b.rs - (a.re - a.rs) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        if (covering.length === 0) continue;
        let outer = null;
        let host = null;
        for (const range of covering) {
          const mark = document.createElement("mark");
          for (const [key, value] of Object.entries(range.attrs)) mark.setAttribute(key, value);
          if (host) host.appendChild(mark);
          else outer = mark;
          host = mark;
        }
        piece.node.parentNode.insertBefore(outer, piece.node);
        host.appendChild(piece.node);
      }
    }
  }

  // Moves a mark's children out without merging text nodes, so an index built before the call
  // still describes every text node.
  function unwrapOnly(mark) {
    const parentNode = mark.parentNode;
    if (!parentNode) return null;
    while (mark.firstChild) parentNode.insertBefore(mark.firstChild, mark);
    mark.remove();
    return parentNode;
  }

  function normalizeAll(parents) {
    for (const node of parents) if (node.isConnected) node.normalize();
  }

  // ---- mutation tracking ----
  // Our own mark writes run with the observer disconnected, so they never schedule a pass.
  let lastMutationAt = 0;
  let reconcileTimer = 0;
  let deferred = false;
  const budget = createReapplyBudget(8, 4000, 30000);
  const observer = new MutationObserver((records) => noteMutations(records));
  const ownElement = (node) => node instanceof Element && node.matches("mark[data-pb-id],mark[data-pb-draft],[data-pagebin]");

  function noteMutations(records) {
    if (!records.some((record) => !(record.type === "attributes" && ownElement(record.target)))) return;
    lastMutationAt = performance.now();
    scheduleReconcile();
  }

  function observe() {
    const body = root();
    if (body) observer.observe(body, OBSERVED);
  }

  function quietly(change) {
    const pending = observer.takeRecords();
    observer.disconnect();
    try {
      change();
    } finally {
      observer.takeRecords();
      observe();
    }
    if (pending.length > 0) noteMutations(pending);
  }

  function scheduleReconcile() {
    if (reconcileTimer) return;
    reconcileTimer = setTimeout(runScheduledReconcile, Math.max(RECONCILE_DELAY_MS, budget.wait(Date.now())));
  }

  function runScheduledReconcile() {
    const wait = budget.wait(Date.now());
    if (wait > 0) {
      reconcileTimer = setTimeout(runScheduledReconcile, wait);
      return;
    }
    reconcileTimer = 0;
    if (reconcile(false)) budget.record(Date.now());
  }

  function cancelScheduledReconcile() {
    clearTimeout(reconcileTimer);
    reconcileTimer = 0;
  }

  // ---- highlights ----
  let items = [];
  let lastResolved = "";

  const validItem = (item) => !!item && isString(item.id) && !!item.anchor && isString(item.anchor.quote) && item.anchor.quote.length > 0;
  const isHidden = (mark) => mark.closest("[hidden]") !== null || mark.getClientRects().length === 0;

  function marksById() {
    const byId = new Map();
    for (const mark of document.querySelectorAll(MARK)) {
      const id = mark.dataset.pbId;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(mark);
    }
    return byId;
  }

  function sameMarks(plans, marked) {
    if (plans.length !== marked.size) return false;
    return plans.every((plan) => {
      const range = marked.get(plan.id);
      return !!range && range.rs === plan.rs && range.re === plan.re && range.state === plan.state && range.weight === plan.weight;
    });
  }

  // One pass: index the text once, locate every anchor, rewrite the marks only when they differ
  // from the plan, then report each anchor's state. A pass waits while the reader is selecting
  // text, because rewriting marks would destroy the selection. Returns whether marks changed.
  function reconcile(announce) {
    if (selectingText()) {
      deferred = true;
      return false;
    }
    deferred = false;
    const idx = textIndex();
    const hash = location.hash;
    const outcomes = [];
    const plans = [];
    for (const item of items) {
      const anchor = item.anchor;
      const prefix = isString(anchor.prefix) ? anchor.prefix : "";
      const suffix = isString(anchor.suffix) ? anchor.suffix : "";
      const offView = isString(anchor.hash) && anchor.hash !== "" && anchor.hash !== hash;
      const loc = locateQuote(idx.norm, anchor.quote, prefix, suffix, CONTEXT);
      const contextLength = Math.min(prefix.length, CONTEXT) + Math.min(suffix.length, CONTEXT);
      const range = loc && (!offView || contextIsStrong(loc.score, contextLength)) ? rawRange(loc.ns, loc.ne, idx) : null;
      outcomes.push({ id: item.id, offView, ns: range ? loc.ns : null });
      if (!range) continue;
      const markState = item.state === "addressed" ? "addressed" : "open";
      plans.push({
        id: item.id,
        key: item.id,
        rs: range.rs,
        re: range.re,
        state: markState,
        weight: [...idx.raw.slice(range.rs, range.re)].filter((ch) => !isSpace(ch)).length,
        attrs: { "data-pb-id": item.id, "data-pb-state": markState },
      });
    }
    const rewrite = !sameMarks(plans, idx.marked);
    if (rewrite) {
      quietly(() => {
        const parents = new Set();
        for (const mark of document.querySelectorAll(MARK)) {
          const parentNode = unwrapOnly(mark);
          if (parentNode) parents.add(parentNode);
        }
        wrapRanges(plans, idx, parents);
        normalizeAll(parents);
      });
      applyActive();
    }
    const byId = marksById();
    const results = outcomes.map((outcome) => {
      const marks = outcome.ns === null ? [] : byId.get(outcome.id) || [];
      const state = anchorStateFor(marks.length > 0, outcome.offView, marks.length > 0 && marks.every(isHidden));
      return { id: outcome.id, state, found: state === "found", start: state === "found" ? outcome.ns : null };
    });
    const json = JSON.stringify(results);
    if (announce || json !== lastResolved) {
      lastResolved = json;
      post({ type: "pb:resolved", results });
    }
    return rewrite;
  }

  function applyHighlights(next) {
    items = Array.isArray(next) ? next.filter(validItem) : [];
    budget.reset();
    cancelScheduledReconcile();
    reconcile(true);
  }

  let activeId = null;
  const marksOf = (id) => [...document.querySelectorAll(MARK)].filter((mark) => mark.dataset.pbId === id);

  function applyActive() {
    for (const mark of document.querySelectorAll(MARK)) mark.toggleAttribute("data-pb-active", mark.dataset.pbId === activeId);
  }

  function marksRect(marks) {
    const rects = marks.flatMap((mark) => [...mark.getClientRects()]);
    if (rects.length === 0) return null;
    const box = {
      left: Math.min(...rects.map((r) => r.left)),
      top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
    return { rect: { ...box, width: box.right - box.left, height: box.bottom - box.top }, end: pickRect(rects[rects.length - 1]) };
  }

  const outsideX = (a, b) => a.right <= b.left || a.left >= b.right;
  const outsideY = (a, b) => a.bottom <= b.top || a.top >= b.bottom;

  // A fragment shows when it is inside the viewport and, on each axis an ancestor clips, inside
  // that ancestor. overflow-x: clip can leave the y axis visible, so the axes are tested apart.
  function fragmentVisible(mark, rect) {
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    if (outsideX(rect, viewport) || outsideY(rect, viewport)) return false;
    for (let node = mark.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const box = node.getBoundingClientRect();
      if ((clipsX && outsideX(rect, box)) || (clipsY && outsideY(rect, box))) return false;
    }
    return true;
  }

  function announceActiveRect() {
    if (!activeId) return;
    const marks = marksOf(activeId);
    const box = marksRect(marks);
    if (!box) return;
    const visible = marks.some((mark) => [...mark.getClientRects()].some((rect) => fragmentVisible(mark, rect)));
    post({ type: "pb:active-rect", id: activeId, ...box, visible });
  }

  function announceDraftRect() {
    const box = marksRect([...document.querySelectorAll("mark[data-pb-draft]")]);
    if (box) post({ type: "pb:draft-rect", ...box });
  }

  function applyDraft(anchor) {
    quietly(() => {
      const parents = new Set();
      for (const mark of document.querySelectorAll("mark[data-pb-draft]")) {
        const parentNode = unwrapOnly(mark);
        if (parentNode) parents.add(parentNode);
      }
      normalizeAll(parents);
      if (!anchor || !isString(anchor.quote)) return;
      const idx = textIndex();
      const loc = locateQuote(idx.norm, anchor.quote, isString(anchor.prefix) ? anchor.prefix : "", isString(anchor.suffix) ? anchor.suffix : "", CONTEXT);
      const range = loc && rawRange(loc.ns, loc.ne, idx);
      if (range) wrapRanges([{ ...range, key: "", attrs: { "data-pb-draft": "" } }], idx, new Set());
    });
    if (!anchor) return;
    const sel = document.getSelection();
    if (sel) sel.removeAllRanges();
    announceDraftRect();
  }

  function emphasise(elements) {
    for (const el of elements) {
      el.classList.remove("pb-emph");
      void el.offsetWidth;
      el.classList.add("pb-emph");
      setTimeout(() => el.classList.remove("pb-emph"), 1200);
    }
  }

  const smooth = () => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");

  // ---- jump ----
  // A newer jump cancels an older one that is still waiting for the document to settle.
  let jumpSeq = 0;
  const nextFrame = () => new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
    setTimeout(resolve, 50);
  });

  // Resolves once the document has been quiet for SETTLE_QUIET_MS, or after SETTLE_MAX_MS.
  // Resolves false when a newer jump took over.
  function settle(seq) {
    const started = performance.now();
    return new Promise((resolve) => {
      const check = () => {
        if (seq !== jumpSeq) return resolve(false);
        const now = performance.now();
        if (now - Math.max(lastMutationAt, started) >= SETTLE_QUIET_MS || now - started >= SETTLE_MAX_MS) return resolve(true);
        setTimeout(check, 20);
      };
      setTimeout(check, 20);
    });
  }

  function tabFor(panel) {
    if (panel.id) {
      const tab = document.querySelector('[role="tab"][aria-controls~="' + CSS.escape(panel.id) + '"]');
      if (tab) return tab;
    }
    for (const id of (panel.getAttribute("aria-labelledby") || "").split(" ")) {
      const label = id ? document.getElementById(id) : null;
      if (label && label.getAttribute("role") === "tab") return label;
    }
    return null;
  }

  // Opens closed <details> ancestors and selects the tab of a hidden tab panel. Returns whether
  // anything changed.
  function reveal(mark) {
    let changed = false;
    for (let el = mark.parentElement; el; el = el.parentElement) {
      if (el.tagName === "DETAILS" && !el.open) {
        el.open = true;
        changed = true;
      }
      if (el.getAttribute("role") === "tabpanel" && (el.hidden || el.getClientRects().length === 0)) {
        const tab = tabFor(el);
        if (tab) {
          tab.click();
          changed = true;
        }
      }
    }
    return changed;
  }

  async function jump(id, hash) {
    const seq = ++jumpSeq;
    budget.reset();
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
    if (hash && location.hash !== hash) {
      lastMutationAt = performance.now();
      // replace fires hashchange without adding a Back entry to the reader's history.
      location.replace(hash);
      if (!(await settle(seq))) return;
      cancelScheduledReconcile();
      reconcile(false);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const marks = marksOf(id);
      if (marks.length === 0 || marks.some((mark) => !isHidden(mark)) || !reveal(marks[0])) break;
      await nextFrame();
      if (!(await settle(seq))) return;
      cancelScheduledReconcile();
      reconcile(false);
    }
    if (seq !== jumpSeq) return;
    const marks = marksOf(id);
    const shown = marks.find((mark) => !isHidden(mark));
    if (shown) {
      shown.scrollIntoView({ block: "center", behavior: smooth() });
      emphasise(marks);
    }
    post({ type: "pb:jump-result", id, ok: !!shown });
  }

  function jumpDecision(id) {
    const section = decisionSection(id);
    if (!section) return;
    section.scrollIntoView({ block: "center", behavior: smooth() });
    emphasise([section]);
  }

  // ---- decisions ----
  function decisionSections() {
    const body = root();
    return body ? [...body.querySelectorAll("[data-pb-decision]")] : [];
  }

  function decisionSection(id) {
    return decisionSections().find((section) => section.dataset.pbDecision === id) || null;
  }

  function controlType(el) {
    if (el.tagName === "SELECT") return "select";
    if (el.tagName === "TEXTAREA") return "textarea";
    const type = (el.type || "text").toLowerCase();
    if (type === "radio" || type === "checkbox" || type === "range") return type;
    if (["hidden", "submit", "button", "reset", "image", "file", "password"].includes(type)) return null;
    return "text";
  }

  function labelFor(el) {
    const label = el.closest("label") || (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]'));
    if (!label) return el.value;
    const clone = label.cloneNode(true);
    clone.querySelectorAll("input,select,textarea,small").forEach((n) => n.remove());
    return clone.textContent.replace(/\\s+/g, " ").trim() || el.value;
  }

  function decisionGroups(section, id) {
    const groups = new Map();
    for (const el of section.querySelectorAll(CONTROL_SELECTOR)) {
      const name = el.name;
      if (!name || (name !== id && !name.startsWith(id + ":"))) continue;
      const type = controlType(el);
      if (!type) continue;
      if (!groups.has(name)) groups.set(name, { name, type, elements: [] });
      groups.get(name).elements.push(el);
    }
    return [...groups.values()];
  }

  // The authored default is what the control shows before any interaction, including implicit
  // HTML defaults (first option, range midpoint, sanitized input values). Resetting a clone of
  // the real control inside a detached form keeps every attribute that shapes those defaults.
  function authoredElements(els) {
    const form = document.createElement("form");
    const clones = els.map((el) => form.appendChild(el.cloneNode(true)));
    form.reset();
    return clones;
  }

  function readValue(group, authored) {
    const els = authored ? authoredElements(group.elements) : group.elements;
    switch (group.type) {
      case "radio": {
        // Several authored checked radios leave the last one checked, as the parser does.
        const on = authored ? els.filter((e) => e.checked).pop() : els.find((e) => e.checked);
        return on ? on.value : null;
      }
      case "checkbox":
        return els.filter((e) => e.checked).map((e) => e.value);
      case "select": {
        const select = els[0];
        const picked = [...select.options].filter((o) => o.selected).map((o) => o.value);
        return select.multiple ? picked : picked.length ? picked[0] : null;
      }
      default:
        return els[0].value;
    }
  }

  function optionsOf(group) {
    if (group.type === "radio" || group.type === "checkbox") return group.elements.map((e) => ({ value: e.value, label: labelFor(e) }));
    if (group.type === "select") return [...group.elements[0].options].map((o) => ({ value: o.value, label: o.textContent.trim() }));
    return null;
  }

  function writeValue(group, value) {
    const els = group.elements;
    const offered = (v) => optionsOf(group).some((o) => o.value === v);
    switch (group.type) {
      case "radio":
        // A saved "none" must clear an option the current version checks by default.
        if (value === null || value === undefined) {
          els.forEach((e) => (e.checked = false));
          return true;
        }
        if (!offered(value)) return false;
        els.forEach((e) => (e.checked = e.value === value));
        return true;
      case "checkbox": {
        const wanted = Array.isArray(value) ? value : [];
        if (!wanted.every(offered)) return false;
        els.forEach((e) => (e.checked = wanted.includes(e.value)));
        return true;
      }
      case "select": {
        const wanted = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
        if (!wanted.every(offered)) return false;
        [...els[0].options].forEach((o) => (o.selected = wanted.includes(o.value)));
        // Deselecting every option of a single select reselects the first; -1 keeps it empty.
        if (wanted.length === 0) els[0].selectedIndex = -1;
        return true;
      }
      default:
        if (typeof value !== "string") return true;
        // Restoring saved answers must not overwrite what the reader is typing right now.
        if (els[0] === document.activeElement) return true;
        els[0].value = value;
        return !(group.type === "range" && els[0].value !== value);
    }
  }

  function questionOf(section, id) {
    const heading = section.querySelector("h1,h2,h3,h4,h5,h6,legend");
    if (!heading) return id;
    const clone = heading.cloneNode(true);
    clone.querySelectorAll("code").forEach((c) => c.remove());
    return clone.textContent.replace(/\\s+/g, " ").trim() || id;
  }

  function describeDecisions(notOffered) {
    const idx = textIndex();
    const decisions = decisionSections().map((section) => {
      const id = section.dataset.pbDecision;
      const groups = decisionGroups(section, id);
      const firstText = idx.nodes.find((entry) => section.contains(entry.node));
      const controls = groups.map((group) => {
        const control = { name: group.name, type: group.type, default: readValue(group, true) };
        const options = optionsOf(group);
        if (options) control.options = options;
        return control;
      });
      const values = {};
      for (const group of groups) values[group.name] = readValue(group, false);
      return {
        id,
        question: questionOf(section, id),
        start: firstText ? normAt(firstText.start, idx) : 0,
        controls,
        values,
        notOffered: notOffered.get(id) || [],
      };
    });
    post({ type: "pb:decisions", decisions });
  }

  function applyDecisionValues(values) {
    const notOffered = new Map();
    for (const [id, byName] of Object.entries(values && typeof values === "object" ? values : {})) {
      const section = decisionSection(id);
      if (!section || !byName || typeof byName !== "object") continue;
      for (const group of decisionGroups(section, id)) {
        if (!(group.name in byName)) continue;
        if (!writeValue(group, byName[group.name])) {
          if (!notOffered.has(id)) notOffered.set(id, []);
          notOffered.get(id).push(group.name);
        }
      }
    }
    describeDecisions(notOffered);
  }

  function reportDecisionInput(event) {
    const el = event.target;
    if (!(el instanceof Element) || !el.matches(CONTROL_SELECTOR)) return;
    const section = el.closest("[data-pb-decision]");
    if (!section) return;
    const id = section.dataset.pbDecision;
    const type = controlType(el);
    if (!type || (event.type === "click" && (type === "text" || type === "textarea"))) return;
    const values = {};
    for (const group of decisionGroups(section, id)) values[group.name] = readValue(group, false);
    post({ type: "pb:decision-input", id, name: el.name, values });
  }

  // ---- events ----
  let selectionTimer = 0;
  function announceSelection() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      post({ type: "pb:selection", ...(currentSelection() || { anchor: null, rect: null, end: null, start: null }) });
    }, DEBOUNCE_MS);
    if (deferred && !selectingText()) scheduleReconcile();
  }

  let scrollFrame = 0;
  function announceOnScroll() {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = requestAnimationFrame(() => {
      const current = currentSelection();
      if (current) post({ type: "pb:selection", ...current });
      announceActiveRect();
      announceDraftRect();
    });
  }

  // DOM tab order would walk through the artifact's own form controls first and clear the
  // selection on the way, so Tab with text selected hands focus straight to the viewer.
  function handOffTab(event) {
    if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const active = document.activeElement;
    if (active instanceof Element && active.matches(EDITABLE)) return;
    const current = currentSelection();
    if (!current) return;
    event.preventDefault();
    post({ type: "pb:tab", ...current });
  }

  // Nested marks belong to overlapping comments; ids lists them innermost first.
  function highlightClick(event) {
    const mark = event.target instanceof Element ? event.target.closest(MARK) : null;
    if (!mark) {
      post({ type: "pb:highlight-click", id: null, ids: [], rect: null, end: null });
      return;
    }
    if (mark.closest("label")) event.preventDefault();
    const ids = [];
    for (let el = mark; el; el = el.parentElement && el.parentElement.closest(MARK)) {
      if (!ids.includes(el.dataset.pbId)) ids.push(el.dataset.pbId);
    }
    const box = marksRect(marksOf(ids[0])) || { rect: pickRect(mark.getBoundingClientRect()), end: null };
    post({ type: "pb:highlight-click", id: ids[0], ids, ...box });
  }

  function start() {
    const style = document.createElement("style");
    style.setAttribute("data-pagebin", "review");
    style.textContent = REVIEW_FRAME_CSS;
    (document.head || document.documentElement).appendChild(style);

    document.addEventListener("selectionchange", announceSelection);
    // Capture also hears scrolls of nested containers, which do not bubble.
    window.addEventListener("scroll", announceOnScroll, { passive: true, capture: true });
    window.addEventListener("resize", announceOnScroll);
    document.addEventListener("keydown", handOffTab, true);
    document.addEventListener("click", highlightClick);
    // A reader acting on the page lifts any backoff the observer is in.
    for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, () => budget.reset(), { capture: true, passive: true });
    window.addEventListener("hashchange", () => {
      lastMutationAt = performance.now();
      budget.reset();
      scheduleReconcile();
    });
    if (!SHARED) for (const type of ["input", "change", "click"]) document.addEventListener(type, reportDecisionInput);
    observe();

    window.addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      if (VIEWER_ORIGIN !== "*" && event.origin !== VIEWER_ORIGIN) return;
      const msg = event.data;
      if (!msg || typeof msg.type !== "string") return;
      switch (msg.type) {
        case "pb:ping":
          post({ type: "pb:ready", path: location.pathname });
          break;
        case "pb:highlights":
          applyHighlights(msg.items);
          break;
        case "pb:draft":
          applyDraft(msg.anchor || null);
          break;
        case "pb:jump": {
          if (!isString(msg.id)) break;
          // Only a fragment may be followed: the hash comes from another reader's comment.
          const hash = isString(msg.hash) && msg.hash.startsWith("#") && msg.hash.length <= HASH_LIMIT ? msg.hash : "";
          jump(msg.id, hash);
          break;
        }
        case "pb:jump-decision":
          if (!SHARED) jumpDecision(msg.id);
          break;
        case "pb:active":
          activeId = typeof msg.id === "string" ? msg.id : null;
          applyActive();
          break;
        case "pb:decisions-apply":
          if (!SHARED) applyDecisionValues(msg.values);
          break;
        case "pb:clear-selection": {
          const sel = document.getSelection();
          if (sel) sel.removeAllRanges();
          break;
        }
      }
    });

    post({ type: "pb:ready", path: location.pathname });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
`;

// Highlights stay neutral for every author: amber while open, green dotted once addressed,
// dashed while a comment is being written. Nested marks deepen where comments overlap.
const REVIEW_FRAME_CSS = [
  "mark[data-pb-id],mark[data-pb-draft]{color:inherit;padding:.06em 0;border-radius:2px;box-decoration-break:clone;-webkit-box-decoration-break:clone;transition:background .2s}",
  "mark[data-pb-id] mark[data-pb-id]{padding:0}",
  "mark[data-pb-id]{--pb-mark:rgba(214,152,70,.12);--pb-mark-deep:rgba(214,152,70,.55);background:var(--pb-mark);border-bottom:1.5px solid rgba(190,124,52,.42);cursor:pointer}",
  "mark[data-pb-id]:hover{background:rgba(214,152,70,.26)}",
  "mark[data-pb-id][data-pb-active]{--pb-mark:rgba(214,152,70,.36);background:var(--pb-mark);border-bottom-color:rgba(190,110,40,.9)}",
  'mark[data-pb-state="addressed"]{--pb-mark:rgba(111,149,86,.07);--pb-mark-deep:rgba(111,149,86,.4);border-bottom:1.5px dotted rgba(111,149,86,.6)}',
  'mark[data-pb-state="addressed"]:hover{background:rgba(111,149,86,.2)}',
  'mark[data-pb-state="addressed"][data-pb-active]{--pb-mark:rgba(111,149,86,.24);background:var(--pb-mark);border-bottom-color:rgba(111,149,86,.9)}',
  "mark[data-pb-draft]{background:rgba(214,152,70,.18);border-bottom:1.5px dashed rgba(138,84,38,.6)}",
  "mark.pb-emph{animation:pbEmph 1.1s ease-out}",
  "@keyframes pbEmph{0%,30%{background:var(--pb-mark-deep)}100%{background:var(--pb-mark)}}",
  "[data-pb-decision].pb-emph{animation:pbSectionEmph 1.1s ease-out}",
  "@keyframes pbSectionEmph{0%,30%{background-color:rgba(214,152,70,.22)}100%{background-color:transparent}}",
  "@media (prefers-reduced-motion:reduce){mark.pb-emph,[data-pb-decision].pb-emph{animation:none}}",
].join("");

// viewerOrigin is the exact origin of the viewer page, or "*" when the frame is served on the
// viewer's host with an opaque origin; there `frame-ancestors 'self'` already pins the parent.
export function frameScriptTag(
  viewerOrigin: string,
  review = true,
  mode: ReviewMode = "owner",
): string {
  if (!review) {
    return `<script data-pagebin="frame">(() => {\n${EXTERNAL_LINK_SCRIPT_BODY}})();</script>`;
  }

  const constants = [
    `const VIEWER_ORIGIN = ${scriptLiteral(viewerOrigin)};`,
    `const REVIEW_MODE = ${scriptLiteral(mode)};`,
    `const QUOTE_LIMIT = ${REVIEW_LIMITS.quote};`,
    `const HASH_LIMIT = ${REVIEW_LIMITS.anchorHash};`,
    `const REVIEW_FRAME_CSS = ${scriptLiteral(REVIEW_FRAME_CSS)};`,
  ].join("\n  ");

  const helpers = embeddedFunctions([
    ["locateQuote", locateQuote],
    ["contextIsStrong", contextIsStrong],
    ["anchorStateFor", anchorStateFor],
    ["createReapplyBudget", createReapplyBudget],
  ]);

  return `<script data-pagebin="frame">(() => {\n  ${constants}\n${helpers}\n${EXTERNAL_LINK_SCRIPT_BODY}${REVIEW_FRAME_SCRIPT_BODY}})();</script>`;
}

// Emits a self-contained function's source as a const declaration. Wrangler bundles with
// keepNames, which wraps inner functions in a module-level __name helper the copy cannot see.
export function embeddedFunction(name: string, fn: { toString(): string }): string {
  const source = fn.toString();
  const keepNames = source.includes("__name(") ? "const __name = (target) => target;\n" : "";

  return `${keepNames}const ${name} = ${source};`;
}

// Joins several embedded functions, keeping only the first __name shim declaration.
export function embeddedFunctions(entries: [string, { toString(): string }][]): string {
  const lines = entries
    .map(([name, fn]) => embeddedFunction(name, fn))
    .join("\n")
    .split("\n");

  return lines
    .filter((line, index) => !line.startsWith("const __name =") || lines.indexOf(line) === index)
    .join("\n");
}

function scriptLiteral(value: string): string {
  return escapeScriptText(JSON.stringify(value));
}

// JSON placed inside a <script> element must not be able to close it or break a JS string.
export function escapeScriptText(json: string): string {
  return json.replaceAll("<", "\\u003c").replaceAll(" ", "\\u2028").replaceAll(" ", "\\u2029");
}
