import {
  type PdfCitationsViewerConfig,
  PDF_CITATIONS_CSS,
  pdfCitationsButtonHtml,
  pdfCitationsStageHtml,
} from "./citations-ui";
import { harnessBrand } from "./icons";
import { escapeScriptText } from "./review-frame";
import {
  type ReviewViewerConfig,
  REVIEW_CSS,
  reviewCountButtonHtml,
  reviewStageHtml,
} from "./review-ui";

export interface ViewerVersionEntry {
  version: number;
  createdAt: string;
  current: boolean;
}

export interface DocumentViewerOptions {
  id: string;
  token: string;
  title: string;
  filename: string;
  agent?: string | undefined;
  version: number;
  versions: ViewerVersionEntry[];
  pinnedVersion: number | null;
  revision: number;
  isLive: boolean;
  allowLive?: boolean;
  isOwner: boolean;
  ownerOnly?: boolean;
  // Set when the frame loads through a signed grant; the viewer reloads before it lapses.
  grantExpiresAt?: number | null;
  review: ReviewViewerConfig | null;
  pdfCitations?: PdfCitationsViewerConfig | null;
  contentHtml: string;
  isFileFallback?: boolean;
}

export interface MediaViewerOptions {
  id: string;
  token: string;
  title: string;
  filename: string;
  kind: "image" | "video" | "audio";
  contentType: string;
  size: number;
  revision: number;
  ownerOnly?: boolean;
  rawPath: string;
  downloadPath: string;
}

interface ViewerAccessState {
  ownerOnly: boolean;
  grantExpiresAt: number | null;
}

// Reload this long before a frame grant expires, so delayed asset loads still carry a valid grant.
const GRANT_RELOAD_MARGIN_MS = 120_000;

// The viewer gets a duration rather than the server's expiry timestamp and measures it from page
// load, so a client clock that is ahead or behind the server never reloads early or late.
function grantReloadAfterMs(grantExpiresAt: number | null): number | null {
  if (grantExpiresAt === null) return null;

  return Math.max(0, grantExpiresAt - Date.now() - GRANT_RELOAD_MARGIN_MS);
}

const VIEWER_VIEWPORT = "width=device-width, initial-scale=1, interactive-widget=resizes-content";

const FAVICON_LINK = '<link rel="icon" type="image/svg+xml" href="/favicon.svg">';

const LIVE_TITLE = "Live watch active — updates automatically as the file changes";

const VIEWER_CSS = `
:root{color-scheme:dark;--pb-panel:#09090b;--pb-chip:#16161d;--pb-text:#fafafa;--pb-muted:#a1a1aa;--pb-faint:#82828f;--pb-line:#1e1e24;--pb-accent:#60a5fa;--pb-green:#22c55e}
html,body{height:100%;height:100dvh;margin:0;overflow:hidden;background:#000000;color:var(--pb-text);font:13px/1.4 ui-sans-serif,system-ui,sans-serif}
:focus-visible{outline:2px solid var(--pb-accent);outline-offset:2px}
.pb-copy,.pb-media-download{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;border:0;border-radius:5px;padding:5px;background:none;color:var(--pb-muted);cursor:pointer}
.pb-copy:hover,.pb-media-download:hover{color:var(--pb-text);background:var(--pb-chip)}
.pb-copy.ok{color:var(--pb-green)}
.pb-copy svg,.pb-media-download svg,.pb-file-download svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.pb-copy .pb-copy-check,.pb-copy.ok .pb-copy-link{display:none}
.pb-copy.ok .pb-copy-check{display:block}
.pb-clipboard{position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none}
`;

const DOCUMENT_CSS = `
:root{--pb-bar-height:38px}
body{box-sizing:border-box;padding-top:var(--pb-bar-height)}
.pagebin-bar{position:fixed;inset:0 0 auto;height:var(--pb-bar-height);box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:0 10px 0 12px;border-bottom:1px solid #18181f;background:#000000;z-index:30}
.pb-identity{flex:1;min-width:0;display:flex;align-items:center;gap:8px}
.pb-doc-title,.pb-agent-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-doc-title{font-weight:500;letter-spacing:-.01em}
.pb-agent{display:inline-flex;flex-shrink:0}
.pb-agent img{display:block;width:15px;height:15px;object-fit:contain}
.pb-agent-name{max-width:32vw;color:var(--pb-muted);font-size:11.5px}
.pb-live{width:7px;height:7px;border-radius:50%;background:#22c55e;flex-shrink:0;cursor:help;animation:pb-live-breathe 2.4s ease-in-out infinite}
@keyframes pb-live-breathe{0%,100%{opacity:1}50%{opacity:.35}}
@media(prefers-reduced-motion:reduce){.pb-live{animation:none}}
.pb-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
#pagebin-copy{width:26px;height:26px;box-sizing:border-box}
.pb-dd{position:relative}
.pb-dd summary{display:flex;align-items:center;gap:5px;height:26px;padding:0 8px;border-radius:5px;color:var(--pb-muted);font-size:12px;list-style:none;cursor:pointer;white-space:nowrap}
.pb-dd summary::-webkit-details-marker{display:none}
.pb-dd summary:hover,.pb-dd[open] summary{background:var(--pb-chip);color:var(--pb-text)}
.pb-dd summary.pb-pinned{background:rgba(245,158,11,.14);color:#fbbf24}
.pb-dd summary svg{width:12px;height:12px;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;opacity:.65}
.pb-head-version{color:var(--pb-faint);font-size:11.5px}
.pb-head-version,.pb-version-number{font-family:ui-monospace,monospace;font-variant-numeric:tabular-nums;white-space:nowrap}
.pb-version-menu{position:absolute;top:calc(100% + 6px);right:0;width:188px;max-height:60dvh;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;padding:4px;border:1px solid #2c2c38;border-radius:7px;background:var(--pb-chip);box-shadow:0 14px 36px rgba(0,0,0,.78)}
.pb-version-row{display:flex;align-items:center;gap:4px;padding:0 5px 0 0;border-radius:5px}
.pb-version-row:hover,.pb-version-row:focus-within{background:#1b1b24}
.pb-version-row:has([aria-current]){background:#20202a}
.pb-version-row a{display:flex;align-items:center;gap:5px;flex:1;min-width:0;padding:5px;border-radius:5px;color:var(--pb-text);font-size:11.5px;text-decoration:none}
.pb-version-row a:focus-visible{outline-offset:-2px}
.pb-version-latest{color:var(--pb-accent);font-size:11px;font-weight:500}
.pb-version-age{min-width:0;margin-left:auto;overflow:hidden;text-overflow:ellipsis;color:var(--pb-faint);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.pb-restore{flex-shrink:0;padding:1px 5px;border:1px solid #2c2c38;border-radius:4px;background:var(--pb-panel);color:var(--pb-muted);font:inherit;font-size:11px;cursor:pointer}
.pb-restore:hover,.pb-restore:focus-visible{border-color:var(--pb-accent);color:var(--pb-text)}
.pb-restore:disabled{opacity:.55;cursor:wait}
@media(max-width:480px),(pointer:coarse){
  .pb-version-menu{position:fixed;inset:var(--pb-bar-height) 10px auto auto;width:min(188px,calc(100vw - 20px))}
  .pb-version-row a,.pb-restore{box-sizing:border-box;min-height:36px}
}
.pb-viewer-stage{height:100%;background:#000000}
.pb-viewer-stage iframe{display:block;width:100%;height:100%;border:0;background:#000000}
.pb-viewer-toast{position:fixed;z-index:50;left:50%;bottom:20px;transform:translateX(-50%);max-width:calc(100% - 24px);box-sizing:border-box;padding:8px 14px;border:1px solid #2c2c38;border-radius:999px;background:#121216;color:var(--pb-text);pointer-events:none}
.pb-viewer-toast:empty{opacity:0}
`;

const FILE_CSS = `
.pb-viewer-stage{overflow:auto}
.pb-file{display:grid;min-height:100%;box-sizing:border-box;padding:20px;place-items:center}
.pb-file-card{width:min(420px,100%);box-sizing:border-box;padding:24px;border:1px solid #1e1e24;border-radius:10px;background:#09090b;text-align:center}
.pb-file-card h1{margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere}
.pb-file-card p{margin:6px 0 18px;color:var(--pb-muted);font-variant-numeric:tabular-nums}
.pb-file-download{display:inline-flex;align-items:center;gap:7px;padding:7px 10px;border:1px solid #2c2c38;border-radius:6px;background:var(--pb-chip);color:var(--pb-text);font-weight:500;text-decoration:none}
.pb-file-download:hover{border-color:var(--pb-accent)}
`;

const MEDIA_CSS = `
:root{--pb-glass:rgba(12,12,16,.84);--pb-glass-line:rgba(255,255,255,.12)}
.media-view{display:flex;align-items:center;justify-content:center;width:100vw;height:100vh;height:100dvh;background:#000000}
.media-view>img,.media-view>video{display:block;max-width:100%;max-height:100%;object-fit:contain}
.media-view>video{width:min(1120px,100%)}
.pb-audio-card{width:min(420px,calc(100% - 32px));box-sizing:border-box;padding:16px;border:1px solid var(--pb-line);border-radius:8px;background:var(--pb-panel)}
.pb-audio-card audio{display:block;width:100%}
.pb-media-tools{position:fixed;inset:calc(14px + env(safe-area-inset-top)) calc(14px + env(safe-area-inset-right)) auto calc(14px + env(safe-area-inset-left));display:flex;align-items:center;justify-content:space-between;gap:8px;pointer-events:none}
.pb-media-details,.pb-media-tools .pb-copy,.pb-media-download{height:32px;box-sizing:border-box;border:1px solid var(--pb-glass-line);border-radius:7px;background:var(--pb-glass);backdrop-filter:blur(10px);pointer-events:auto}
.pb-media-details{display:flex;align-items:center;gap:8px;min-width:0;max-width:460px;padding:0 10px;font-size:12.5px}
.pb-media-filename{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-media-size{flex-shrink:0;color:var(--pb-muted);font-size:11.5px;font-variant-numeric:tabular-nums}
.pb-media-actions{display:flex;gap:6px;flex-shrink:0}
.pb-media-tools .pb-copy,.pb-media-download{width:32px}
.pb-media-tools .pb-copy:hover,.pb-media-download:hover{border-color:rgba(255,255,255,.28);background:var(--pb-glass);color:var(--pb-text)}
.pb-media-tools .pb-copy.ok{color:var(--pb-green);border-color:rgba(34,197,94,.4)}
`;

const LINK_ICON = `<svg class="pb-copy-link" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;

const CHECK_ICON = `<svg class="pb-copy-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>`;

const DOWNLOAD_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>`;

const CHEVRON_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function viewerPath(id: string, token: string): string {
  return `/p/${encodeURIComponent(id)}/${encodeURIComponent(token)}`;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;

  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;

  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;

  return `${(size / 1024 ** 3).toFixed(1)} GB`;
}

function copyButtonHtml(): string {
  return `<button class="pb-copy" id="pagebin-copy" type="button" title="Copy link" aria-label="Copy link">${LINK_ICON}${CHECK_ICON}</button>`;
}

function agentHtml(agent: string | undefined): string {
  const brand = harnessBrand(agent);

  if (!brand) return "";

  const label = escapeHtml(brand.label);

  if (brand.iconPath) {
    return `<span class="pb-agent" title="Published by ${label}"><img src="${escapeHtml(brand.iconPath)}" alt="${label}"></span>`;
  }

  return `<span class="pb-agent-name" title="Publishing agent">${label}</span>`;
}

function versionMenuHtml(options: DocumentViewerOptions, basePath: string): string {
  const viewed = options.pinnedVersion ?? options.version;
  const pinned = options.pinnedVersion !== null;
  const number = `v<span id="pagebin-vnum">${escapeHtml(String(viewed))}</span>`;

  const label = pinned
    ? `<span>${number}</span>`
    : `Latest <span class="pb-head-version">${number}</span>`;

  const rows = [...options.versions]
    .sort((a, b) => b.version - a.version)
    .map((entry) => {
      const version = escapeHtml(String(entry.version));
      const href = entry.current ? basePath : `${basePath}/v/${entry.version}`;
      const selected = pinned ? !entry.current && entry.version === viewed : entry.current;
      const latest = entry.current ? '<span class="pb-version-latest">Latest</span>' : "";

      const restore =
        options.isOwner && !entry.current
          ? `<button class="pb-restore" type="button" data-version="${version}" aria-label="Restore v${version} as Latest">Restore</button>`
          : "";

      return `<div class="pb-version-row"><a href="${escapeHtml(href)}"${selected ? ' aria-current="page"' : ""}><span class="pb-version-number">v${version}</span>${latest}<time class="pb-version-age" title="${escapeHtml(entry.createdAt)}" datetime="${escapeHtml(entry.createdAt)}">${escapeHtml(entry.createdAt.slice(0, 10))}</time></a>${restore}</div>`;
    })
    .join("");

  return `<details class="pb-dd" id="pagebin-dd"><summary${pinned ? ' class="pb-pinned"' : ""}>${label}${CHEVRON_ICON}</summary><div class="pb-version-menu">${rows}</div></details>`;
}

function copyScript(path: string | null, includeLocationSuffix = false): string {
  const suffix = includeLocationSuffix ? " + location.search + location.hash" : "";

  return `
const pagebinCopyPath = ${path === null ? "location.pathname" : escapeScriptText(JSON.stringify(path))};
const pagebinCopyButton = document.getElementById("pagebin-copy");
let pagebinCopyTimer;
pagebinCopyButton.addEventListener("click", async () => {
  const url = location.origin + pagebinCopyPath${suffix};
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch {
    const area = document.createElement("textarea");
    area.value = url;
    area.readOnly = true;
    area.className = "pb-clipboard";
    document.body.appendChild(area);
    area.select();
    try { copied = document.execCommand("copy"); } catch {}
    area.remove();
    pagebinCopyButton.focus({ preventScroll: true });
  }
  if (!copied) {
    prompt("Copy this link:", url);
    return;
  }
  pagebinCopyButton.classList.add("ok");
  clearTimeout(pagebinCopyTimer);
  pagebinCopyTimer = setTimeout(() => pagebinCopyButton.classList.remove("ok"), 1200);
});
`;
}

function versionMenuScript(options: DocumentViewerOptions, basePath: string): string {
  const rollbackPath = `/api/artifacts/${encodeURIComponent(options.id)}/rollback/${encodeURIComponent(options.token)}`;

  const restore =
    options.isOwner && options.versions.some((entry) => !entry.current)
      ? `
const pagebinRestoreButtons = pagebinDd.querySelectorAll(".pb-restore");
const pagebinToast = document.getElementById("pagebin-viewer-toast");
let pagebinToastTimer;
for (const button of pagebinRestoreButtons) {
  button.addEventListener("click", async () => {
    for (const control of pagebinRestoreButtons) control.disabled = true;
    const version = Number(button.dataset.version);
    try {
      const response = await fetch(${escapeScriptText(JSON.stringify(rollbackPath))}, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-PageBin-Dashboard": "1" },
        body: JSON.stringify({ version }),
      });
      if (!response.ok) throw new Error("Restore failed");
      location.assign(${escapeScriptText(JSON.stringify(basePath))});
    } catch {
      for (const control of pagebinRestoreButtons) control.disabled = false;
      pagebinToast.textContent = "Unable to restore v" + version + ".";
      clearTimeout(pagebinToastTimer);
      pagebinToastTimer = setTimeout(() => { pagebinToast.textContent = ""; }, 3500);
    }
  });
}
`
      : "";

  return `
const pagebinDd = document.getElementById("pagebin-dd");
document.addEventListener("click", (event) => {
  if (pagebinDd.open && !pagebinDd.contains(event.target)) pagebinDd.open = false;
});
pagebinDd.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && pagebinDd.open) {
    pagebinDd.open = false;
    pagebinDd.querySelector("summary").focus();
  }
});
const pagebinRelativeTime = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });
const pagebinAgeUnits = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
for (const time of pagebinDd.querySelectorAll("time")) {
  const age = (Date.parse(time.dateTime) - Date.now()) / 1000;
  if (!Number.isFinite(age)) continue;
  const [unit, seconds] = pagebinAgeUnits.find(([, seconds]) => Math.abs(age) >= seconds) ?? ["second", 1];
  time.textContent = pagebinRelativeTime.format(Math.trunc(age / seconds), unit);
}
${restore}`;
}

function revisionPollScript(
  id: string,
  token: string,
  revision: number,
  allowLiveDot: boolean,
  access: ViewerAccessState,
): string {
  const versionPath = `/api/artifacts/${encodeURIComponent(id)}/version/${encodeURIComponent(token)}`;

  const updateLiveDot = allowLiveDot
    ? `
      if (Object.hasOwn(payload, "watchLeaseUntil")) {
        const dot = document.getElementById("pagebin-live");
        const live = new Date(payload.watchLeaseUntil).getTime() > Date.now();
        if (live && !dot) {
          const indicator = document.createElement("span");
          indicator.id = "pagebin-live";
          indicator.className = "pb-live";
          indicator.title = ${escapeScriptText(JSON.stringify(LIVE_TITLE))};
          document.querySelector(".pb-identity").prepend(indicator);
        } else if (!live && dot) {
          dot.remove();
        }
      }`
    : "";

  return `
const pagebinMinDelayMs = 2000;
const pagebinMaxDelayMs = 60000;
const pagebinVersion = ${escapeScriptText(JSON.stringify(revision))};
const pagebinOwnerOnly = ${escapeScriptText(JSON.stringify(access.ownerOnly))};
const pagebinGrantReloadAfterMs = ${escapeScriptText(JSON.stringify(grantReloadAfterMs(access.grantExpiresAt)))};
const pagebinLoadedAt = Date.now();
let pagebinDelayMs = pagebinMinDelayMs;
let pagebinTimer;
let pagebinPolling = false;
function pagebinGrantStale() {
  return pagebinGrantReloadAfterMs !== null && Date.now() - pagebinLoadedAt >= pagebinGrantReloadAfterMs;
}
if (pagebinGrantReloadAfterMs !== null) {
  setTimeout(() => {
    if (!document.hidden) location.reload();
  }, pagebinGrantReloadAfterMs);
}
function pagebinSchedule() {
  clearTimeout(pagebinTimer);
  if (!document.hidden) {
    pagebinTimer = setTimeout(pagebinPoll, pagebinDelayMs);
  }
}
async function pagebinPoll() {
  if (pagebinPolling || document.hidden) return;
  if (pagebinGrantStale()) {
    location.reload();
    return;
  }
  pagebinPolling = true;
  try {
    const response = await fetch(${escapeScriptText(JSON.stringify(versionPath))}, { cache: "no-store" });
    if (response.status === 401 || response.status === 404) {
      location.reload();
      return;
    }
    if (response.ok) {
      const payload = await response.json();
      if (Number.isFinite(payload.revision) && payload.revision !== pagebinVersion) {
        location.reload();
        return;
      }
      if (typeof payload.ownerOnly === "boolean" && payload.ownerOnly !== pagebinOwnerOnly) {
        location.reload();
        return;
      }${updateLiveDot}
    }
  } catch {} finally {
    pagebinPolling = false;
  }
  pagebinDelayMs = Math.min(pagebinDelayMs * 1.5, pagebinMaxDelayMs);
  pagebinSchedule();
}
document.addEventListener("visibilitychange", () => {
  clearTimeout(pagebinTimer);
  if (!document.hidden) {
    pagebinDelayMs = pagebinMinDelayMs;
    pagebinPoll();
  }
});
pagebinSchedule();
`;
}

function viewerRevisionPollScript(options: DocumentViewerOptions): string {
  return revisionPollScript(
    options.id,
    options.token,
    options.revision,
    options.pinnedVersion === null && options.allowLive !== false,
    { ownerOnly: options.ownerOnly ?? false, grantExpiresAt: options.grantExpiresAt ?? null },
  );
}

export function renderDocumentViewerHtml(options: DocumentViewerOptions): string {
  const basePath = viewerPath(options.id, options.token);

  const copyPath =
    options.pinnedVersion === null ? basePath : `${basePath}/v/${options.pinnedVersion}`;

  const title = options.title || options.filename;
  const titleTooltip = title === options.filename ? title : options.filename;

  const pageTitle =
    options.pinnedVersion === null ? title : `${title} · Version ${options.pinnedVersion}`;

  const liveDot =
    options.isLive && options.pinnedVersion === null && options.allowLive !== false
      ? `<span id="pagebin-live" class="pb-live" title="${escapeHtml(LIVE_TITLE)}"></span>`
      : "";

  const { review, pdfCitations, contentHtml } = options;

  const stageHtml = review
    ? reviewStageHtml(contentHtml, review)
    : pdfCitations
      ? pdfCitationsStageHtml(contentHtml, pdfCitations)
      : contentHtml;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="${VIEWER_VIEWPORT}">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>${escapeHtml(pageTitle)}</title>
${FAVICON_LINK}
<style>${review ? REVIEW_CSS : ""}${VIEWER_CSS}${DOCUMENT_CSS}${pdfCitations ? PDF_CITATIONS_CSS : ""}${options.isFileFallback ? FILE_CSS : ""}</style>
</head>
<body>
<header class="pagebin-bar">
<div class="pb-identity">${liveDot}<span class="pb-doc-title" title="${escapeHtml(titleTooltip)}">${escapeHtml(title)}</span>${agentHtml(options.agent)}</div>
<div class="pb-actions">${versionMenuHtml(options, basePath)}${review ? reviewCountButtonHtml() : ""}${pdfCitations ? pdfCitationsButtonHtml() : ""}${copyButtonHtml()}</div>
</header>
<main class="pb-viewer-stage">${stageHtml}</main>
${options.isOwner ? '<div class="pb-viewer-toast" id="pagebin-viewer-toast" role="status"></div>' : ""}
<script>
(() => {
${copyScript(copyPath, Boolean(pdfCitations))}${versionMenuScript(options, basePath)}${viewerRevisionPollScript(options)}
})();
</script>
</body>
</html>`;
}

export function renderMediaViewerHtml(options: MediaViewerOptions): string {
  const title = escapeHtml(options.title || options.filename);
  const filename = escapeHtml(options.filename);
  const raw = escapeHtml(options.rawPath);
  const download = escapeHtml(options.downloadPath);
  let media: string;

  switch (options.kind) {
    case "image":
      media = `<img src="${raw}" alt="${title}">`;
      break;
    case "video":
      media = `<video controls playsinline preload="metadata" src="${raw}" aria-label="${title}"></video>`;
      break;
    case "audio":
      media = `<div class="pb-audio-card"><audio controls preload="metadata" src="${raw}" aria-label="${title}"></audio></div>`;
      break;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="${VIEWER_VIEWPORT}">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>${title}</title>
${FAVICON_LINK}
<style>${VIEWER_CSS}${MEDIA_CSS}</style>
</head>
<body>
<main class="media-view">${media}</main>
<div class="pb-media-tools">
<div class="pb-media-details"><span class="pb-media-filename" title="${filename}">${filename}</span><span class="pb-media-size">${formatBytes(options.size)}</span></div>
<div class="pb-media-actions">${copyButtonHtml()}<a class="pb-media-download" href="${download}" download type="${escapeHtml(options.contentType)}" title="Download original" aria-label="Download original">${DOWNLOAD_ICON}</a></div>
</div>
<script>
(() => {
  ${copyScript(null)}${revisionPollScript(options.id, options.token, options.revision, false, {
    ownerOnly: options.ownerOnly ?? false,
    grantExpiresAt: null,
  })}
})();
</script>
</body>
</html>`;
}

interface FileDownloadOptions {
  filename: string;
  title: string;
  contentType: string;
  size: number;
  downloadPath: string;
}

export function renderFileDownloadContent(options: FileDownloadOptions): string {
  const filename = escapeHtml(options.filename);
  const title = escapeHtml(options.title || options.filename);

  return `<div class="pb-file"><div class="pb-file-card"><h1 title="${title}">${filename}</h1><p>${formatBytes(options.size)}</p><a class="pb-file-download" href="${escapeHtml(options.downloadPath)}" download type="${escapeHtml(options.contentType)}">${DOWNLOAD_ICON}Download original</a></div></div>`;
}
