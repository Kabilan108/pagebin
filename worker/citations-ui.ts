import { CITATION_LIMITS } from "../shared/citations";
import { escapeScriptText } from "./review-frame";

export interface PdfCitationsViewerConfig {
  id: string;
  token: string;
  version: number;
  basePath: string;
  apiPath: string;
}

const QUOTE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/></svg>`;

const CLOSE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;

const JUMP_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>`;

const COPY_LINK_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;

const CHEVRON_DOWN_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

export const PDF_CITATIONS_CSS = `
:root{--pb-cite:#f59e0b;--pb-cite-soft:rgba(245,158,11,.14);--pb-cite-line:rgba(245,158,11,.4);--pb-card:#111116;--pb-hover:#1b1b24;--pb-line-strong:#2c2c38;--pb-mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.pb-cite-toggle{border:none;background:none;color:var(--pb-muted);cursor:pointer;height:26px;padding:0 7px;border-radius:5px;display:inline-flex;align-items:center;gap:5px;flex-shrink:0;font:inherit;font-size:11.5px}
.pb-cite-toggle:hover,.pb-cite-toggle[aria-pressed="true"]{color:var(--pb-text);background:var(--pb-hover)}
.pb-cite-toggle.has-items{color:var(--pb-cite)}
.pb-cite-toggle.has-items:hover,.pb-cite-toggle.has-items[aria-pressed="true"]{background:var(--pb-cite-soft)}
.pb-cite-toggle svg{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.pb-cite-toggle .n{font:600 11px var(--pb-mono);font-variant-numeric:tabular-nums}
.pb-cite-stage [hidden],.pb-cite-toggle [hidden]{display:none!important}
.pb-cite-stage{display:flex;height:100%;position:relative;background:#000}
.pb-cite-main{flex:1;min-width:0;display:flex;flex-direction:column;height:100%;position:relative}
.pb-cite-main iframe{flex:1;min-height:0;width:100%;border:0;background:#000}
.pb-cite-banner{position:absolute;left:calc(16px + env(safe-area-inset-left));bottom:calc(16px + env(safe-area-inset-bottom));z-index:20;width:min(400px,calc(100% - 32px));max-height:min(42vh,320px);box-sizing:border-box;background:rgba(11,11,16,.92);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.12);border-radius:10px;box-shadow:0 14px 36px rgba(0,0,0,.68),0 1px 0 rgba(255,255,255,.05) inset;padding:10px 12px;display:flex;flex-direction:column;gap:7px;overflow:hidden;animation:pbCiteFloatIn .18s ease-out}
@keyframes pbCiteFloatIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.pb-cite-banner{animation:none}}
.pb-cite-banner[hidden]{display:none!important}
.pb-cite-banner.collapsed{width:auto;max-width:min(340px,calc(100% - 32px));padding:7px 8px 7px 10px;gap:0}
.pb-cite-banner.collapsed .pb-cite-status,.pb-cite-banner.collapsed .pb-cite-quote-wrap,.pb-cite-banner.collapsed .pb-cite-note{display:none!important}
.pb-cite-banner-top{display:flex;align-items:center;gap:7px;min-width:0}
.pb-cite-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:4px;font:600 11px/1.3 var(--pb-mono);font-variant-numeric:tabular-nums;color:var(--pb-cite);background:var(--pb-cite-soft);white-space:nowrap;flex-shrink:0}
.pb-cite-badge.warn{color:#fb923c;background:rgba(251,146,60,.14)}
.pb-cite-status{font-size:11px;color:var(--pb-muted);line-height:1.35}
.pb-cite-label{flex:1;min-width:0;font-size:12.5px;font-weight:600;color:var(--pb-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-cite-banner-actions{margin-left:auto;display:flex;align-items:center;gap:2px;flex-shrink:0}
.pb-cite-act{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 7px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--pb-muted);font:500 11.5px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer}
.pb-cite-act:hover{color:var(--pb-text);background:rgba(255,255,255,.08)}
.pb-cite-act.icon{padding:0;width:24px}
.pb-cite-act.ok{color:var(--pb-green)}
.pb-cite-act svg{width:13.5px;height:13.5px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;transition:transform .15s ease}
.pb-cite-banner.collapsed #pb-cite-collapse svg{transform:rotate(180deg)}
.pb-cite-quote-wrap{display:flex;align-items:flex-start;gap:8px}
.pb-cite-quote{margin:0;flex:1;min-width:0;padding:1px 0 1px 10px;border-left:2px solid var(--pb-cite);color:#e4e4e7;font-size:12.5px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pb-cite-quote.expanded{display:block;-webkit-line-clamp:unset;max-height:22vh;overflow:auto}
.pb-cite-quote::before{content:'\\201C'}.pb-cite-quote::after{content:'\\201D'}
.pb-cite-more{border:0;background:none;color:var(--pb-accent);font:500 11.5px/1.4 ui-sans-serif,system-ui,sans-serif;cursor:pointer;padding:2px 4px;flex-shrink:0}
.pb-cite-more:hover{text-decoration:underline}
.pb-cite-more[hidden]{display:none!important}
.pb-cite-note{margin:0;color:var(--pb-muted);font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.pb-cite-note[hidden]{display:none!important}
.pb-cite-panel{width:332px;flex-shrink:0;display:flex;flex-direction:column;background:var(--pb-panel);border-left:1px solid var(--pb-line);min-height:0;z-index:15}
.pb-cite-panel[hidden]{display:none!important}
.pb-cite-panel-head{display:flex;align-items:center;gap:8px;padding:10px 10px 10px 14px;border-bottom:1px solid var(--pb-line);flex-shrink:0}
.pb-cite-panel-head h2{flex:1;min-width:0;margin:0;font-size:13px;font-weight:600;color:var(--pb-text)}
.pb-cite-panel-count{font:600 11px var(--pb-mono);color:var(--pb-muted)}
.pb-cite-list{flex:1;min-height:0;overflow-y:auto;padding:10px 12px 16px;display:flex;flex-direction:column;gap:8px}
.pb-cite-empty{margin:auto;padding:24px 16px;text-align:center;color:var(--pb-muted);font-size:12.5px;line-height:1.55;max-width:28ch}
.pb-cite-empty strong{display:block;color:var(--pb-text);margin-bottom:6px;font-weight:600}
.pb-cite-empty code{font:11.5px var(--pb-mono);color:#e4e4e7;background:var(--pb-chip);padding:1px 5px;border-radius:4px}
.pb-cite-card{border:1px solid var(--pb-line);border-radius:8px;background:var(--pb-card);padding:10px 11px;display:flex;flex-direction:column;gap:6px;cursor:pointer;text-align:left;color:inherit;font:inherit;transition:border-color .12s,background .12s}
.pb-cite-card:hover{border-color:var(--pb-line-strong);background:#14141b}
.pb-cite-card.active{border-color:var(--pb-cite-line);background:#171510}
.pb-cite-card-top{display:flex;align-items:center;gap:6px;min-width:0}
.pb-cite-card-label{flex:1;min-width:0;font-size:12px;font-weight:600;color:var(--pb-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-cite-card-copy{margin-left:auto;border:0;background:none;color:var(--pb-muted);width:24px;height:24px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0}
.pb-cite-card-copy:hover{background:var(--pb-hover);color:var(--pb-text)}
.pb-cite-card-copy.ok{color:var(--pb-green)}
.pb-cite-card-copy svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.pb-cite-card-quote{margin:0;padding:1px 0 1px 9px;border-left:2px solid var(--pb-cite);color:#d4d4d8;font-size:12px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pb-cite-card-quote::before{content:'\\201C'}.pb-cite-card-quote::after{content:'\\201D'}
.pb-cite-card-note{margin:0;color:var(--pb-muted);font-size:11.5px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pb-cite-pill{position:fixed;z-index:40;transform:translate(-50%,calc(-100% - 10px));display:inline-flex;align-items:center;gap:6px;padding:6px 11px 6px 9px;border:none;border-radius:999px;background:var(--pb-text);color:var(--pb-panel);font:500 12px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.35)}
.pb-cite-pill[hidden]{display:none!important}
.pb-cite-pill.below{transform:translate(-50%,12px)}
.pb-cite-pill:hover{background:var(--pb-cite);color:#09090b}
.pb-cite-pill svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.pb-cite-toast{position:fixed;z-index:50;left:50%;bottom:20px;transform:translateX(-50%);max-width:calc(100% - 24px);box-sizing:border-box;padding:8px 14px;border:1px solid var(--pb-line-strong);border-radius:999px;background:#121216;color:var(--pb-text);font-size:12.5px;pointer-events:none;box-shadow:0 10px 28px rgba(0,0,0,.55)}
.pb-cite-toast:empty{opacity:0}
@media(max-width:720px){
  .pb-cite-panel{position:fixed;inset:var(--pb-bar-height) 0 0 auto;width:min(332px,92vw);box-shadow:-12px 0 36px rgba(0,0,0,.7)}
}
@media(max-width:600px){
  .pb-cite-banner{left:calc(10px + env(safe-area-inset-left));right:calc(10px + env(safe-area-inset-right));bottom:calc(10px + env(safe-area-inset-bottom));width:auto}
  .pb-cite-banner.collapsed{right:auto;max-width:calc(100% - 20px)}
}
`;

export function pdfCitationsButtonHtml(): string {
  return `<button class="pb-cite-toggle" id="pb-cite-toggle" type="button" aria-pressed="false" title="Citations">${QUOTE_ICON}<span>Citations</span><span class="n" id="pb-cite-count" hidden>0</span></button>`;
}

export function pdfCitationsStageHtml(
  contentHtml: string,
  config: PdfCitationsViewerConfig,
): string {
  const configJson = escapeScriptText(JSON.stringify(config));

  return `<div class="pb-cite-stage">
<div class="pb-cite-main">
${contentHtml}
<section class="pb-cite-banner" id="pb-cite-banner" aria-label="Active citation" hidden>
<div class="pb-cite-banner-top">
<span class="pb-cite-badge" id="pb-cite-badge">Citation</span>
<span class="pb-cite-label" id="pb-cite-label" hidden></span>
<div class="pb-cite-banner-actions">
<button class="pb-cite-act icon" id="pb-cite-jump" type="button" title="Jump to excerpt" aria-label="Jump to excerpt">${JUMP_ICON}</button>
<button class="pb-cite-act icon" id="pb-cite-copy" type="button" title="Copy citation link" aria-label="Copy citation link">${COPY_LINK_ICON}</button>
<button class="pb-cite-act icon" id="pb-cite-collapse" type="button" title="Minimize citation" aria-label="Minimize citation" aria-expanded="true">${CHEVRON_DOWN_ICON}</button>
<button class="pb-cite-act icon" id="pb-cite-dismiss" type="button" title="Dismiss citation" aria-label="Dismiss citation">${CLOSE_ICON}</button>
</div>
</div>
<div class="pb-cite-status" id="pb-cite-status" hidden></div>
<div class="pb-cite-quote-wrap" id="pb-cite-quote-wrap" hidden>
<blockquote class="pb-cite-quote" id="pb-cite-quote"></blockquote>
<button class="pb-cite-more" id="pb-cite-more" type="button" hidden>More</button>
</div>
<p class="pb-cite-note" id="pb-cite-note" hidden></p>
</section>
</div>
<aside class="pb-cite-panel" id="pb-cite-panel" aria-label="Document citations" hidden>
<div class="pb-cite-panel-head">
<h2>Citations</h2>
<span class="pb-cite-panel-count" id="pb-cite-panel-count">0</span>
<button class="pb-cite-act icon" id="pb-cite-panel-close" type="button" title="Close citations" aria-label="Close citations">${CLOSE_ICON}</button>
</div>
<div class="pb-cite-list" id="pb-cite-list"></div>
</aside>
</div>
<button class="pb-cite-pill" id="pb-cite-pill" type="button" hidden>${COPY_LINK_ICON}<span>Copy citation link</span></button>
<div class="pb-cite-toast" id="pb-cite-toast" role="status"></div>
<script>
(() => {
const CFG = ${configJson};
const LIMITS = ${escapeScriptText(JSON.stringify(CITATION_LIMITS))};
const frame = document.getElementById("pagebin-frame");
const toggleBtn = document.getElementById("pb-cite-toggle");
const countEl = document.getElementById("pb-cite-count");
const panel = document.getElementById("pb-cite-panel");
const panelClose = document.getElementById("pb-cite-panel-close");
const panelCount = document.getElementById("pb-cite-panel-count");
const listEl = document.getElementById("pb-cite-list");
const banner = document.getElementById("pb-cite-banner");
const badgeEl = document.getElementById("pb-cite-badge");
const labelEl = document.getElementById("pb-cite-label");
const statusEl = document.getElementById("pb-cite-status");
const quoteWrap = document.getElementById("pb-cite-quote-wrap");
const quoteEl = document.getElementById("pb-cite-quote");
const moreBtn = document.getElementById("pb-cite-more");
const noteEl = document.getElementById("pb-cite-note");
const jumpBtn = document.getElementById("pb-cite-jump");
const copyBtn = document.getElementById("pb-cite-copy");
const collapseBtn = document.getElementById("pb-cite-collapse");
const dismissBtn = document.getElementById("pb-cite-dismiss");
const pillBtn = document.getElementById("pb-cite-pill");
const toastEl = document.getElementById("pb-cite-toast");

let citations = [];
let citationsLoaded = false;
let pdfReady = false;
let activeTarget = null; // { kind: "id" | "inline", id?, citation }
let activeSelection = null;
let toastTimer = null;
let copyBtnTimer = null;
let pingTimer = null;

function showToast(message) {
  toastEl.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.textContent = ""; }, 2200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.readOnly = true;
    area.className = "pb-clipboard";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    area.remove();
    return ok;
  }
}

function formatPages(page, endPage) {
  if (typeof page !== "number") return "";
  return typeof endPage === "number" && endPage > page ? "pp. " + page + "\\u2013" + endPage : "p. " + page;
}

function parseRectSpec(spec, defaultPage) {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  let page = defaultPage;
  let coords = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon !== -1) {
    const left = trimmed.slice(0, colon).trim();
    if (!/^\\d+$/.test(left)) return null;
    page = Number(left);
    coords = trimmed.slice(colon + 1).trim();
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > LIMITS.maxPage) return null;
  const parts = coords.split(",").map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => !p)) return null;
  const [x, y, w, h] = parts.map(Number);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  if (x < 0 || x >= 1 || y < 0 || y >= 1 || w <= 0 || h <= 0 || x + w > 1.001 || y + h > 1.001) return null;
  return { page, x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

function parseUrlTarget() {
  const query = new URLSearchParams(location.search);
  const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
  const cleanHash = rawHash.startsWith("?") ? rawHash.slice(1) : rawHash;
  const hash = cleanHash.includes("=") ? new URLSearchParams(cleanHash) : new URLSearchParams();
  const citeId = (query.get("cite") || hash.get("cite") || "").trim();
  if (citeId && /^[A-Za-z0-9_-]{1,64}$/.test(citeId)) {
    return { kind: "id", id: citeId };
  }
  const pick = (k) => query.get(k) ?? hash.get(k);
  const parsePage = (v) => {
    if (!v || !/^\\d+$/.test(v.trim())) return undefined;
    const n = Number(v.trim());
    return n >= 1 && n <= LIMITS.maxPage ? n : undefined;
  };
  const page = parsePage(pick("page"));
  const rawEnd = parsePage(pick("endPage"));
  const endPage = page !== undefined && rawEnd !== undefined && rawEnd > page ? rawEnd : undefined;
  const trimLimit = (v, max) => {
    if (!v) return undefined;
    const t = v.trim();
    return t ? t.slice(0, max) : undefined;
  };
  const quote = trimLimit(pick("quote"), LIMITS.quote);
  const prefix = trimLimit(pick("prefix"), LIMITS.context);
  const suffix = trimLimit(pick("suffix"), LIMITS.context);
  const label = trimLimit(pick("label"), LIMITS.label);
  const note = trimLimit(pick("note"), LIMITS.note);
  const rectSpecs = [...query.getAll("rect"), ...hash.getAll("rect")];
  const rects = [];
  for (const rawSpec of rectSpecs) {
    for (const piece of rawSpec.split(";")) {
      if (rects.length >= LIMITS.rects) break;
      const parsed = parseRectSpec(piece, page);
      if (parsed) rects.push(parsed);
    }
  }
  const effectivePage = page ?? (rects[0] ? rects[0].page : undefined);
  if (effectivePage === undefined && !quote && rects.length === 0) return null;
  return {
    kind: "inline",
    citation: {
      page: effectivePage,
      endPage,
      quote,
      prefix,
      suffix,
      rects: rects.length > 0 ? rects : undefined,
      label,
      note,
    },
  };
}

function storedCitationUrl(id) {
  const url = new URL(location.origin + CFG.basePath);
  url.searchParams.set("cite", id);
  return url.toString();
}

function statelessCitationUrl(cite) {
  const url = new URL(location.origin + CFG.basePath);
  const params = new URLSearchParams();
  if (typeof cite.page === "number") params.set("page", String(cite.page));
  if (typeof cite.endPage === "number" && typeof cite.page === "number" && cite.endPage > cite.page) {
    params.set("endPage", String(cite.endPage));
  }
  if (cite.quote) params.set("quote", cite.quote);
  if (cite.prefix) params.set("prefix", cite.prefix);
  if (cite.suffix) params.set("suffix", cite.suffix);
  if (Array.isArray(cite.rects)) {
    for (const r of cite.rects) {
      params.append("rect", r.page + ":" + r.x + "," + r.y + "," + r.w + "," + r.h);
    }
  }
  if (cite.label) params.set("label", cite.label);
  if (cite.note) params.set("note", cite.note);
  url.hash = params.toString();
  return url.toString();
}

function activeCitationUrl() {
  if (!activeTarget) return location.origin + CFG.basePath;
  if (activeTarget.kind === "id" && activeTarget.id) return storedCitationUrl(activeTarget.id);
  return statelessCitationUrl(activeTarget.citation);
}

function sendToFrame(message) {
  if (frame && frame.contentWindow) {
    frame.contentWindow.postMessage(message, location.origin);
  }
}

function renderBanner(citation, resolution, missingId) {
  if (!citation && !missingId) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  quoteEl.classList.remove("expanded");
  moreBtn.textContent = "More";
  if (missingId) {
    badgeEl.textContent = "Citation missing";
    badgeEl.className = "pb-cite-badge warn";
    labelEl.hidden = true;
    statusEl.textContent = "Citation " + missingId + " was deleted or does not exist.";
    statusEl.hidden = false;
    quoteWrap.hidden = true;
    noteEl.hidden = true;
    jumpBtn.hidden = true;
    copyBtn.hidden = true;
    return;
  }
  jumpBtn.hidden = false;
  copyBtn.hidden = false;
  const pageText = resolution
    ? formatPages(resolution.matchedPage, resolution.matchedEndPage)
    : formatPages(citation.page, citation.endPage);
  badgeEl.textContent = pageText || "Citation";
  const warn = resolution && (resolution.status === "not-found" || resolution.status === "scanned");
  badgeEl.className = warn ? "pb-cite-badge warn" : "pb-cite-badge";
  if (citation.label) {
    labelEl.textContent = citation.label;
    labelEl.title = citation.label;
    labelEl.hidden = false;
  } else {
    labelEl.textContent = "";
    labelEl.hidden = true;
  }
  let statusText = "";
  if (!resolution) {
    statusText = "Locating excerpt\\u2026";
  } else if (resolution.relocated && typeof resolution.citedPage === "number") {
    statusText = "matched from cited p. " + resolution.citedPage;
  } else if (resolution.status === "region") {
    statusText = "highlighted region";
  } else if (resolution.status === "scanned") {
    statusText = "scanned page (no text layer)";
  } else if (resolution.status === "not-found") {
    statusText = "exact quote not found on page";
  }
  if (statusText) {
    statusEl.textContent = statusText;
    statusEl.hidden = false;
  } else {
    statusEl.textContent = "";
    statusEl.hidden = true;
  }
  if (citation.quote) {
    quoteEl.textContent = citation.quote;
    quoteWrap.hidden = false;
    requestAnimationFrame(() => {
      const clipped = quoteEl.scrollHeight > quoteEl.clientHeight + 2;
      moreBtn.hidden = !clipped;
    });
  } else {
    quoteEl.textContent = "";
    quoteWrap.hidden = true;
    moreBtn.hidden = true;
  }
  if (citation.note) {
    noteEl.textContent = citation.note;
    noteEl.hidden = false;
  } else {
    noteEl.textContent = "";
    noteEl.hidden = true;
  }
}

function renderPanel() {
  const sorted = [...citations].sort((a, b) => {
    const pa = typeof a.page === "number" ? a.page : Number.MAX_SAFE_INTEGER;
    const pb = typeof b.page === "number" ? b.page : Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });
  const count = sorted.length;
  countEl.textContent = String(count);
  countEl.hidden = count === 0;
  toggleBtn.classList.toggle("has-items", count > 0 || activeTarget !== null);
  panelCount.textContent = String(count);
  listEl.textContent = "";
  if (count === 0) {
    const empty = document.createElement("div");
    empty.className = "pb-cite-empty";
    empty.innerHTML = "<strong>No saved citations yet</strong>Select text in the PDF to copy a citation link, or create saved citations with <code>pagebin cite</code>.";
    listEl.appendChild(empty);
    return;
  }
  const activeId = activeTarget && activeTarget.kind === "id" ? activeTarget.id : null;
  for (const item of sorted) {
    const card = document.createElement("div");
    card.className = "pb-cite-card" + (activeId === item.id ? " active" : "");
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    const top = document.createElement("div");
    top.className = "pb-cite-card-top";
    const badge = document.createElement("span");
    badge.className = "pb-cite-badge";
    badge.textContent = formatPages(item.page, item.endPage) || "Excerpt";
    top.appendChild(badge);
    if (item.label) {
      const lbl = document.createElement("span");
      lbl.className = "pb-cite-card-label";
      lbl.textContent = item.label;
      lbl.title = item.label;
      top.appendChild(lbl);
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "pb-cite-card-copy";
    copy.title = "Copy citation link";
    copy.setAttribute("aria-label", "Copy citation link");
    copy.innerHTML = ${escapeScriptText(JSON.stringify(COPY_LINK_ICON))};
    copy.addEventListener("click", async (event) => {
      event.stopPropagation();
      const ok = await copyText(storedCitationUrl(item.id));
      if (ok) {
        copy.classList.add("ok");
        showToast("Citation link copied");
        setTimeout(() => copy.classList.remove("ok"), 1200);
      }
    });
    top.appendChild(copy);
    card.appendChild(top);
    if (item.quote) {
      const q = document.createElement("blockquote");
      q.className = "pb-cite-card-quote";
      q.textContent = item.quote;
      card.appendChild(q);
    }
    if (item.note) {
      const n = document.createElement("p");
      n.className = "pb-cite-card-note";
      n.textContent = item.note;
      card.appendChild(n);
    }
    const open = () => {
      activateStoredCitation(item, true);
    };
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
    listEl.appendChild(card);
  }
}

function activateStoredCitation(citation, updateHistory) {
  setBannerCollapsed(false);
  activeTarget = { kind: "id", id: citation.id, citation };
  if (updateHistory) {
    history.replaceState(null, "", CFG.basePath + "?cite=" + encodeURIComponent(citation.id));
  }
  renderBanner(citation, null, null);
  renderPanel();
  if (pdfReady) {
    sendToFrame({ type: "pb-pdf:activate", citation, smooth: updateHistory });
  }
}

function activateInlineCitation(citation) {
  setBannerCollapsed(false);
  activeTarget = { kind: "inline", citation };
  renderBanner(citation, null, null);
  renderPanel();
  if (pdfReady) {
    sendToFrame({ type: "pb-pdf:activate", citation, smooth: false });
  }
}

function applyUrlTarget() {
  const target = parseUrlTarget();
  if (!target) {
    activeTarget = null;
    renderBanner(null, null, null);
    renderPanel();
    if (pdfReady) sendToFrame({ type: "pb-pdf:clear" });
    return;
  }
  if (target.kind === "inline") {
    activateInlineCitation(target.citation);
    return;
  }
  const found = citations.find((entry) => entry.id === target.id);
  if (found) {
    activateStoredCitation(found, false);
  } else if (citationsLoaded) {
    activeTarget = null;
    renderBanner(null, null, target.id);
    renderPanel();
    if (pdfReady) sendToFrame({ type: "pb-pdf:clear" });
  } else {
    activeTarget = { kind: "id", id: target.id, citation: { id: target.id } };
    renderBanner({ label: "Loading citation\\u2026" }, null, null);
  }
}

function setPanelOpen(open) {
  panel.hidden = !open;
  toggleBtn.setAttribute("aria-pressed", open ? "true" : "false");
}

toggleBtn.addEventListener("click", () => setPanelOpen(panel.hidden));
panelClose.addEventListener("click", () => setPanelOpen(false));

jumpBtn.addEventListener("click", () => {
  if (pdfReady && activeTarget) sendToFrame({ type: "pb-pdf:jump" });
});

copyBtn.addEventListener("click", async () => {
  const ok = await copyText(activeCitationUrl());
  if (!ok) {
    prompt("Copy citation link:", activeCitationUrl());
    return;
  }
  copyBtn.classList.add("ok");
  showToast("Citation link copied");
  clearTimeout(copyBtnTimer);
  copyBtnTimer = setTimeout(() => copyBtn.classList.remove("ok"), 1200);
});

function setBannerCollapsed(collapsed) {
  banner.classList.toggle("collapsed", collapsed);
  collapseBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  collapseBtn.title = collapsed ? "Expand citation" : "Minimize citation";
  collapseBtn.setAttribute("aria-label", collapsed ? "Expand citation" : "Minimize citation");
}

collapseBtn.addEventListener("click", () => {
  setBannerCollapsed(!banner.classList.contains("collapsed"));
});

dismissBtn.addEventListener("click", () => {
  setBannerCollapsed(false);
  activeTarget = null;
  renderBanner(null, null, null);
  renderPanel();
  history.replaceState(null, "", CFG.basePath);
  if (pdfReady) sendToFrame({ type: "pb-pdf:clear" });
});

moreBtn.addEventListener("click", () => {
  const expanded = quoteEl.classList.toggle("expanded");
  moreBtn.textContent = expanded ? "Less" : "More";
});

function positionPill(selection) {
  if (!selection || !frame) {
    pillBtn.hidden = true;
    return;
  }
  const frameRect = frame.getBoundingClientRect();
  const centerX = frameRect.left + selection.rect.left + selection.rect.width / 2;
  const clampedX = Math.min(window.innerWidth - 96, Math.max(96, centerX));
  const aboveY = frameRect.top + selection.rect.top;
  const below = aboveY < 72;
  pillBtn.classList.toggle("below", below);
  pillBtn.style.left = clampedX + "px";
  pillBtn.style.top = (below ? frameRect.top + selection.rect.bottom : aboveY) + "px";
  pillBtn.hidden = false;
}

pillBtn.addEventListener("click", async () => {
  if (!activeSelection) return;
  const url = statelessCitationUrl({
    page: activeSelection.page,
    quote: activeSelection.quote,
    prefix: activeSelection.prefix,
    suffix: activeSelection.suffix,
  });
  const ok = await copyText(url);
  pillBtn.hidden = true;
  activeSelection = null;
  sendToFrame({ type: "pb-pdf:clear-selection" });
  if (ok) showToast("Citation link copied");
  else prompt("Copy citation link:", url);
});

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== frame?.contentWindow) return;
  const data = event.data;
  if (!data || typeof data.type !== "string") return;
  if (data.type === "pb-pdf:ready") {
    pdfReady = true;
    clearInterval(pingTimer);
    if (activeTarget && activeTarget.citation && (activeTarget.kind === "inline" || citationsLoaded)) {
      sendToFrame({ type: "pb-pdf:activate", citation: activeTarget.citation, smooth: false });
    }
  } else if (data.type === "pb-pdf:resolved") {
    if (activeTarget && activeTarget.citation) {
      renderBanner(activeTarget.citation, data, null);
    }
  } else if (data.type === "pb-pdf:selection") {
    activeSelection = data.selection;
    positionPill(activeSelection);
  }
});

window.addEventListener("hashchange", applyUrlTarget);
window.addEventListener("popstate", applyUrlTarget);

async function loadCitations() {
  try {
    const response = await fetch(CFG.apiPath, { cache: "no-store" });
    if (response.ok) {
      const payload = await response.json();
      if (Array.isArray(payload.citations)) {
        citations = payload.citations;
      }
    }
  } catch {} finally {
    citationsLoaded = true;
    renderPanel();
    applyUrlTarget();
  }
}

applyUrlTarget();
loadCitations();

frame?.addEventListener("load", () => {
  sendToFrame({ type: "pb-pdf:ping" });
});
pingTimer = setInterval(() => {
  if (pdfReady) {
    clearInterval(pingTimer);
    return;
  }
  sendToFrame({ type: "pb-pdf:ping" });
}, 250);
})();
</script>`;
}
