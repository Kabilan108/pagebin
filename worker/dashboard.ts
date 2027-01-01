import { TAG_LIMITS, TAG_PATTERN } from "../shared/tags";
import {
  countTags,
  dashboardTypeFilters,
  dashboardViews,
  matchesAllTags,
  resolveTypeFilter,
  suggestTags,
  tagEditDelta,
} from "./dashboard-views";
import { harnessBrand } from "./icons";
import { embeddedFunctions } from "./review-frame";

const harnesses = [
  { match: "claude" },
  { match: "codex" },
  { match: "antigravity" },
  { match: "grok" },
  { match: "amp", exact: true },
  { match: "ampcode" },
  { match: "opencode" },
].map((rule) => ({ ...rule, ...harnessBrand(rule.match) }));

const viewHelpers = embeddedFunctions([
  ["dashboardViews", dashboardViews],
  ["dashboardTypeFilters", dashboardTypeFilters],
  ["resolveTypeFilter", resolveTypeFilter],
  ["matchesAllTags", matchesAllTags],
  ["countTags", countTags],
  ["suggestTags", suggestTags],
  ["tagEditDelta", tagEditDelta],
]);

const tagRules = {
  pattern: TAG_PATTERN.source,
  maxLength: TAG_LIMITS.maxLength,
  maxTags: TAG_LIMITS.maxTags,
};

export function dashboardHtml(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PageBin artifacts</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
  :root {
    color-scheme: dark;
    --bg: #000000;
    --surface: #09090b;
    --elevated: #121216;
    --hover: #17171d;
    --line: #1e1e24;
    --line-strong: #2c2c36;
    --text: #fafafa;
    --text-2: #a1a1aa;
    --text-3: #6b6b76;
    --accent: #60a5fa;
    --accent-soft: rgba(96, 165, 250, 0.14);
    --live: #22c55e;
    --amber: #f59e0b;
    --danger: #f87171;
    --danger-soft: rgba(248, 113, 113, 0.12);
    --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
    --rail-w: 244px;
    --topbar-h: 56px;
  }

  * { box-sizing: border-box; }

  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.5 var(--sans);
    -webkit-font-smoothing: antialiased;
    min-height: 100dvh;
  }

  button, input, select {
    font: inherit;
    color: inherit;
  }

  button {
    background: none;
    border: 0;
    padding: 0;
    cursor: pointer;
  }

  a {
    color: inherit;
    text-decoration: none;
  }

  :focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  [hidden] { display: none !important; }

  /* App shell */
  .shell {
    display: flex;
    min-height: 100dvh;
  }

  /* Sidebar */
  .rail {
    position: fixed;
    inset: 0 auto 0 0;
    width: var(--rail-w);
    background: var(--surface);
    border-right: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    z-index: 40;
    overflow: hidden;
  }

  .rail-head {
    height: var(--topbar-h);
    padding: 0 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--line);
    flex-shrink: 0;
  }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
    padding: 4px 2px;
    border-radius: 5px;
  }

  .brand:hover { color: #ffffff; }

  .brand-mark {
    width: 20px;
    height: 20px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    flex-shrink: 0;
  }

  .brand-mark img {
    width: 20px;
    height: 20px;
    display: block;
  }

  .rail-close {
    display: none;
    width: 28px;
    height: 28px;
    border-radius: 6px;
    align-items: center;
    justify-content: center;
    color: var(--text-2);
  }
  .rail-close:hover { background: var(--hover); color: var(--text); }
  .rail-close svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.8; }

  .rail-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 12px 10px 16px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    scrollbar-width: thin;
    scrollbar-color: var(--line-strong) transparent;
  }

  .rail-section {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .rail-heading {
    padding: 0 8px 6px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-3);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .rail-clear {
    font-size: 11px;
    color: var(--accent);
    padding: 1px 4px;
    border-radius: 4px;
  }
  .rail-clear:hover { background: var(--accent-soft); }

  .nav-item {
    width: 100%;
    height: 31px;
    padding: 0 8px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--text-2);
    text-align: left;
    transition: background-color 110ms ease, color 110ms ease;
  }

  .nav-item:hover {
    background: var(--elevated);
    color: var(--text);
  }

  .nav-item.active {
    background: var(--hover);
    color: var(--text);
    font-weight: 500;
  }

  .nav-item svg {
    width: 14px;
    height: 14px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex-shrink: 0;
    opacity: 0.75;
  }

  .nav-item.active svg {
    color: var(--accent);
    opacity: 1;
  }

  .nav-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nav-count {
    font-size: 11.5px;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .nav-item.active .nav-count {
    color: var(--text-2);
  }

  .proj-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--text-3);
    opacity: 0.7;
  }

  .nav-item.active .proj-dot {
    background: var(--accent);
    opacity: 1;
  }

  .proj-uncat .proj-dot {
    background: transparent;
    border: 1.25px solid var(--text-3);
  }

  .proj-filter-wrap {
    padding: 0 4px 6px;
  }

  .proj-filter {
    width: 100%;
    height: 27px;
    padding: 0 8px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 5px;
    font-size: 12px;
    color: var(--text);
  }
  .proj-filter::placeholder { color: var(--text-3); }
  .proj-filter:focus {
    outline: none;
    border-color: var(--line-strong);
  }

  .rail-foot {
    padding: 8px 10px 10px;
    border-top: 1px solid var(--line);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .rail-account-btn {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 8px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    gap: 9px;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-2);
    text-align: left;
    transition: background-color 110ms ease, color 110ms ease;
  }

  .rail-account-btn:hover {
    background: var(--elevated);
    color: var(--text);
  }

  .rail-account-avatar {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 1px solid var(--line-strong);
    background: var(--elevated);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--text-2);
    transition: border-color 110ms ease, color 110ms ease;
  }

  .rail-account-btn:hover .rail-account-avatar {
    border-color: var(--text-3);
    color: var(--text);
  }

  .rail-account-avatar svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.85;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .rail-account-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rail-logout-btn {
    width: 32px;
    height: 32px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-3);
    flex-shrink: 0;
    transition: background-color 110ms ease, color 110ms ease;
  }

  .rail-logout-btn:hover {
    background: var(--elevated);
    color: var(--text);
  }

  .rail-logout-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .rail-logout-btn svg {
    width: 15px;
    height: 15px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* Main area */
  .main {
    margin-left: var(--rail-w);
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
  }

  /* Clean top bar — search only */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 30;
    min-height: var(--topbar-h);
    background: rgba(0, 0, 0, 0.9);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--line);
    padding: 8px 24px;
    display: flex;
    align-items: center;
  }

  .search-wrap {
    position: relative;
    width: 100%;
    max-width: 780px;
  }

  /* Outer focus container ONLY — inner input has zero focus outline */
  .search-box {
    min-height: 36px;
    padding: 4px 10px;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 7px;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    transition: border-color 120ms ease, background-color 120ms ease;
    cursor: text;
  }

  .search-box:hover {
    border-color: var(--line-strong);
  }

  .search-box:focus-within {
    border-color: var(--accent);
    background: #0c0c0f;
  }

  .search-ico {
    width: 14px;
    height: 14px;
    stroke: var(--text-3);
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex-shrink: 0;
    margin-right: 2px;
  }

  .search-box:focus-within .search-ico {
    stroke: var(--accent);
  }

  .token-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    max-width: 100%;
    min-width: 0;
    padding: 0 5px 0 7px;
    border-radius: 4px;
    background: var(--elevated);
    border: 1px solid var(--line-strong);
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }

  .token-key {
    color: var(--accent);
    font-family: var(--mono);
    font-size: 11.5px;
    flex-shrink: 0;
  }

  .token-val {
    color: var(--text);
    font-family: var(--mono);
    font-size: 11.5px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .token-rm {
    width: 15px;
    height: 15px;
    border-radius: 3px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-3);
    flex-shrink: 0;
  }
  .token-rm:hover {
    color: var(--text);
    background: var(--hover);
  }
  .token-rm svg {
    width: 10px;
    height: 10px;
    stroke: currentColor;
    fill: none;
    stroke-width: 2.2;
  }

  /* Explicitly strip browser & global focus outline on inner input */
  #searchInput {
    flex: 1;
    min-width: 160px;
    height: 24px;
    background: transparent;
    border: none;
    outline: none !important;
    box-shadow: none !important;
    font-size: 13px;
    color: var(--text);
    padding: 0 2px;
  }

  #searchInput:focus,
  #searchInput:focus-visible {
    outline: none !important;
    box-shadow: none !important;
  }

  #searchInput::placeholder {
    color: var(--text-3);
  }

  .search-clear {
    height: 22px;
    padding: 0 6px;
    border-radius: 4px;
    font-size: 11.5px;
    color: var(--text-3);
    display: none;
  }
  .search-clear.visible { display: inline-flex; align-items: center; }
  .search-clear:hover { color: var(--text); background: var(--hover); }

  .kbd-hint {
    height: 20px;
    min-width: 20px;
    padding: 0 5px;
    border-radius: 4px;
    border: 1px solid var(--line-strong);
    background: var(--bg);
    color: var(--text-3);
    font-family: var(--mono);
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .search-box:focus-within .kbd-hint { display: none; }

  /* Autocomplete dropdown */
  .ac-menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    right: 0;
    background: var(--elevated);
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.72);
    padding: 4px;
    z-index: 60;
    max-height: 320px;
    overflow-y: auto;
    display: none;
  }
  .ac-menu.open { display: block; }

  .ac-head {
    padding: 5px 8px 4px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--text-3);
    border-bottom: 1px solid var(--line);
    margin-bottom: 3px;
  }

  .ac-row {
    width: 100%;
    padding: 6px 8px;
    border-radius: 5px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: var(--text-2);
    text-align: left;
  }

  .ac-row:hover,
  .ac-row.active {
    background: var(--hover);
    color: var(--text);
  }

  .ac-prefix {
    font-family: var(--mono);
    font-size: 12px;
    color: var(--accent);
    flex-shrink: 0;
  }

  .ac-val {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text);
  }

  .ac-desc {
    font-size: 11.5px;
    color: var(--text-3);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ac-count {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .ac-icon {
    width: 14px;
    height: 14px;
    object-fit: contain;
    flex-shrink: 0;
  }

  /* Content workspace */
  .content {
    flex: 1;
    padding: 18px 24px 72px;
    width: 100%;
  }

  .view-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }

  .view-title-group {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }

  .view-title {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
  }

  .view-count {
    font-size: 12.5px;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }

  .mobile-fab-dot {
    position: absolute;
    top: 9px;
    right: 9px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 2px var(--elevated);
  }

  /* Media All / Images / Videos switcher (Concept 2 style) */
  .media-tabs {
    display: inline-flex;
    align-items: center;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 7px;
    padding: 2px;
    gap: 2px;
  }

  .media-tab {
    height: 26px;
    padding: 0 10px;
    border-radius: 5px;
    font-size: 12.5px;
    color: var(--text-2);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background-color 110ms ease, color 110ms ease;
  }

  .media-tab:hover { color: var(--text); }

  .media-tab.active {
    background: var(--hover);
    color: var(--text);
    font-weight: 500;
  }

  .media-tab .n {
    font-size: 11px;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }
  .media-tab.active .n { color: var(--text-2); }

  /* Date bucket headers */
  .bucket-head {
    position: sticky;
    top: var(--topbar-h);
    z-index: 10;
    background: rgba(0, 0, 0, 0.92);
    backdrop-filter: blur(8px);
    padding: 14px 0 7px;
    border-bottom: 1px solid var(--line);
    font-size: 12px;
    font-weight: 500;
    color: var(--text-3);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .bucket-head:first-child { padding-top: 4px; }

  .bucket-count {
    font-variant-numeric: tabular-nums;
    font-size: 11.5px;
  }

  /* Document and file rows */
  .doc-row {
    border-bottom: 1px solid var(--line);
    padding: 10px 6px;
    transition: background-color 100ms ease;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 64px;
  }

  .doc-row:hover {
    background: var(--surface);
  }

  .row-layout {
    --row-icon-width: 18px;
    display: grid;
    grid-template-columns: var(--row-icon-width) minmax(0, 1fr) auto;
    grid-template-areas:
      "icon title controls"
      ". meta status";
    column-gap: 8px;
    row-gap: 2px;
    align-items: center;
  }

  .file-row .row-layout { --row-icon-width: 28px; }

  .row-icon {
    grid-area: icon;
    width: var(--row-icon-width);
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
  }

  .doc-icon { height: 18px; }

  .file-icon {
    height: var(--row-icon-width);
    border: 1px solid #1e1e26;
    border-radius: 6px;
    background: #0d0d11;
    color: var(--text-2);
    font: 600 9px/1 var(--mono);
  }

  .row-icon svg, .harness-mark svg {
    width: 14px;
    height: 14px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--live);
    flex-shrink: 0;
    cursor: help;
    animation: liveBreathe 2.2s ease-in-out infinite alternate;
  }

  .doc-icon:has(.harness-mark) .live-dot {
    position: absolute;
    top: -1px;
    right: -1px;
    width: 8px;
    height: 8px;
    border: 1.5px solid var(--bg);
  }

  @keyframes liveBreathe {
    from { background-color: var(--live); opacity: 1; }
    to { background-color: #15803d; opacity: 0.5; }
  }

  @media (prefers-reduced-motion: reduce) {
    .live-dot { animation: none; }
  }

  .row-title-line {
    grid-area: title;
    display: flex;
    align-items: baseline;
    min-width: 0;
    gap: 8px;
  }

  .row-format {
    color: var(--danger);
    border: 1px solid currentColor;
    border-radius: 4px;
    padding: 1px 4px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    line-height: 1.3;
    white-space: nowrap;
    align-self: center;
  }

  .row-tags {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }

  .tag-chip {
    font: inherit;
    font-size: 11.5px;
    line-height: 1;
    padding: 3px 7px;
    border: 1px solid var(--line-strong);
    border-radius: 999px;
    background: transparent;
    color: var(--text-2);
    white-space: nowrap;
    cursor: pointer;
  }

  .tag-chip:hover { color: var(--accent); border-color: var(--accent); }

  .tag-chip.active {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .tag-more {
    color: var(--text-3);
    font-size: 11.5px;
    white-space: nowrap;
  }

  .row-title {
    font-size: 14.5px;
    font-weight: 500;
    letter-spacing: -0.01em;
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-title:hover {
    color: var(--accent);
  }

  .row-tools { display: contents; }

  .row-controls,
  .row-status {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
  }

  .row-controls { grid-area: controls; }
  .row-status { grid-area: status; }
  .mobile-row-meta { display: none; }

  .comment-stat {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--text-3);
    padding: 2px 5px;
    border-radius: 5px;
  }

  .comment-stat.has-open {
    color: var(--accent);
    background: var(--accent-soft);
    font-weight: 500;
  }

  .comment-stat svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .ver-btn {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--text-2);
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--line);
    background: var(--bg);
    font-variant-numeric: tabular-nums;
  }

  .ver-btn:hover,
  .ver-btn.open {
    border-color: var(--accent);
    color: var(--text);
  }

  .row-when {
    font-size: 12px;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .ico-btn {
    width: 26px;
    height: 26px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-3);
    transition: background-color 100ms ease, color 100ms ease;
  }

  .ico-btn:hover,
  .ico-btn[aria-expanded="true"] {
    background: var(--hover);
    color: var(--text);
  }

  .ico-btn svg {
    width: 14px;
    height: 14px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .row-meta {
    grid-area: meta;
    display: flex;
    min-width: 0;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px 10px;
    font-size: 12px;
    color: var(--text-3);
  }

  .meta-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text-2);
    padding: 0;
    border-radius: 4px;
  }
  .meta-btn:hover { color: var(--accent); }

  .meta-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .meta-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta-item, .meta-btn { min-width: 0; }

  .meta-item svg,
  .meta-btn svg {
    width: 12px;
    height: 12px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
    opacity: 0.7;
    flex-shrink: 0;
  }

  .harness-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    flex-shrink: 0;
    color: var(--text-3);
  }

  .harness-mark img {
    width: 14px;
    height: 14px;
    object-fit: contain;
    display: block;
  }

  .row-menu {
    position: fixed;
    inset: 0 auto auto 0;
    margin: 0;
    min-width: 136px;
    padding: 3px;
    border: 1px solid var(--line-strong);
    border-radius: 7px;
    background: var(--elevated);
    color: var(--text);
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.45);
  }

  .row-menu-label {
    padding: 4px 8px 2px;
    font-size: 10.5px;
    font-weight: 500;
    color: var(--text-3);
    letter-spacing: 0.02em;
  }

  .row-menu-sep {
    height: 1px;
    margin: 3px 2px;
    background: var(--line-strong);
  }

  .row-menu button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 5px 8px;
    border-radius: 4px;
    text-align: left;
    font-size: 12px;
    line-height: 1.3;
    white-space: nowrap;
  }

  .row-menu button:hover:not(:disabled) { background: var(--hover); }
  .row-menu button:disabled { opacity: 0.45; cursor: not-allowed; }
  .row-menu.busy button:disabled { cursor: wait; }
  .row-menu button .menu-check {
    width: 12px;
    height: 12px;
    stroke: var(--accent);
    fill: none;
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex-shrink: 0;
    visibility: hidden;
  }
  .row-menu button.active .menu-check { visibility: visible; }
  .row-menu button.confirming-mode {
    color: var(--amber);
    background: rgba(245, 158, 11, 0.12);
  }
  .row-menu .danger { color: var(--danger); }
  .row-menu .danger:hover:not(:disabled),
  .row-menu .danger.confirming { background: var(--danger-soft); }

  .access-stat {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    color: var(--text-2);
    border-radius: 5px;
  }
  .access-stat.timed { color: var(--accent); }
  .shared-stat {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    color: var(--text-2);
    border-radius: 5px;
    transition: color 120ms ease, background 120ms ease;
  }
  .shared-stat:hover { color: var(--accent); background: var(--accent-soft); }
  .shared-stat svg,
  .access-stat svg {
    width: 13.5px;
    height: 13.5px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* Inline version drawer (compact, no file sizes) */
  .ver-drawer {
    margin: 9px 0 2px 14px;
    padding-left: 12px;
    border-left: 1px solid var(--line-strong);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .ver-row {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 4px 6px;
    border-radius: 5px;
    font-size: 12px;
    color: var(--text-2);
  }

  .ver-row:hover { background: var(--elevated); }

  .ver-num {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--text);
    min-width: 24px;
    text-align: left;
  }
  .ver-num:hover { color: var(--accent); }

  .ver-when {
    flex: 0 0 48px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .ver-latest {
    font-size: 11px;
    color: var(--accent);
    font-weight: 500;
  }

  .ver-sha {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-3);
  }

  .ver-spacer { flex: 1; }

  .ver-restore {
    font-size: 11.5px;
    color: var(--text-2);
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid var(--line-strong);
  }
  .ver-restore:hover {
    color: var(--text);
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  /* Media gallery grid */
  .media-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 14px;
  }

  .media-card {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 8px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    text-align: left;
    transition: border-color 120ms ease;
  }

  .media-card:hover {
    border-color: var(--line-strong);
  }

  .media-thumb {
    position: relative;
    aspect-ratio: 16 / 10;
    background: #050507;
    overflow: hidden;
    border-bottom: 1px solid var(--line);
  }

  .media-thumb.is-loading::before {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(110deg, #0b0b0f 25%, #16161e 45%, #0b0b0f 65%);
    background-size: 200% 100%;
    animation: thumbShimmer 1.35s ease-in-out infinite;
  }

  @keyframes thumbShimmer {
    from { background-position: 200% 0; }
    to { background-position: -200% 0; }
  }

  @media (prefers-reduced-motion: reduce) {
    .media-thumb.is-loading::before { animation: none; }
    .media-thumb img { transition: none; }
  }

  .media-thumb img, .media-thumb video {
    position: relative;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .media-thumb img {
    opacity: 0;
    transition: opacity 150ms ease;
  }

  .media-thumb img.loaded {
    opacity: 1;
  }

  .video-placeholder {
    position: relative;
    display: grid;
    place-items: center;
    height: 100%;
    color: var(--text-3);
  }

  .video-placeholder svg {
    width: 24px;
    height: 24px;
    fill: currentColor;
    opacity: 0.4;
  }

  .audio-thumb {
    display: grid;
    place-items: center;
    height: 100%;
    color: var(--text-2);
  }

  .audio-thumb svg {
    width: 28px;
    height: 28px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.5;
    stroke-linecap: round;
  }

  .media-dur {
    position: absolute;
    right: 8px;
    bottom: 8px;
    padding: 2px 6px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.82);
    border: 1px solid rgba(255, 255, 255, 0.12);
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text);
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .media-dur svg {
    width: 9px;
    height: 9px;
    fill: currentColor;
  }

  .media-foot {
    padding: 9px 11px 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .media-name {
    font-size: 13px;
    font-weight: 500;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .media-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--text-3);
  }

  /* Empty state */
  .empty {
    padding: 72px 20px;
    text-align: center;
    color: var(--text-3);
    font-size: 13.5px;
  }

  .empty button,
  .empty a.empty-action {
    display: inline-block;
    margin-top: 12px;
    padding: 6px 12px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    color: var(--text);
    background: var(--elevated);
    font-size: 12.5px;
  }
  .empty button:hover,
  .empty a.empty-action:hover { border-color: var(--accent); }

  /* Lightbox for Media gallery */
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 80;
    background: rgba(0, 0, 0, 0.98);
    backdrop-filter: blur(8px);
    display: none;
    flex-direction: column;
  }
  .lightbox.open { display: flex; }

  .lb-bar {
    height: 48px;
    padding: 0 16px;
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    gap: 12px;
    background: #000;
    flex-shrink: 0;
  }

  .lb-title {
    flex: 1;
    min-width: 0;
    font-size: 13.5px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lb-meta {
    font-size: 12px;
    color: var(--text-3);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .lb-acts {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .lb-btn {
    height: 28px;
    padding: 0 10px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--text-2);
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .lb-btn:hover { color: var(--text); border-color: var(--accent); }
  .lb-btn svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .lb-stage {
    flex: 1;
    min-height: 0;
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 64px;
  }

  .lb-stage img, .lb-stage video {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: #050507;
  }

  .lb-stage audio { max-width: 100%; }
  body:has(.lightbox.open) { overflow: hidden; }

  .lb-nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 38px;
    height: 38px;
    border-radius: 50%;
    background: rgba(18, 18, 22, 0.85);
    border: 1px solid var(--line-strong);
    color: var(--text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .lb-nav:hover { border-color: var(--accent); }
  .lb-nav.prev { left: 16px; }
  .lb-nav.next { right: 16px; }
  .lb-nav svg { width: 18px; height: 18px; stroke: currentColor; fill: none; stroke-width: 1.8; }

  /* Mobile bottom-right drawer button + backdrop */
  .mobile-fab {
    display: none;
    position: fixed;
    right: 18px;
    bottom: 18px;
    z-index: 45;
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: var(--elevated);
    border: 1px solid var(--line-strong);
    color: var(--text);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.7);
    align-items: center;
    justify-content: center;
  }
  .mobile-fab:hover { border-color: var(--accent); }
  .mobile-fab svg {
    width: 20px;
    height: 20px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .drawer-backdrop {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.72);
    z-index: 38;
  }

  /* Account settings modal */
  .keys-modal {
    position: fixed;
    inset: 0;
    z-index: 80;
    background: rgba(0, 0, 0, 0.78);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }

  .tag-dialog { width: min(100%, 440px); }

  /* The body scrolls between a fixed header and footer, so Save stays reachable on short screens. */
  .tag-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 0 16px 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    scrollbar-width: thin;
    scrollbar-color: var(--line-strong) transparent;
  }

  .tag-body > * { flex-shrink: 0; }

  .tag-target {
    color: var(--text-2);
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tag-edit-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-height: 38px;
    padding: 6px 8px;
    border: 1px solid var(--line-strong);
    border-radius: 7px;
    background: var(--bg);
    cursor: text;
  }

  .tag-edit-box:focus-within { border-color: var(--accent); }

  .tag-edit-box input {
    flex: 1;
    min-width: 90px;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
  }

  .tag-suggest-head {
    color: var(--text-3);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    margin-bottom: 6px;
  }

  .tag-suggest-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .tag-suggest-count {
    color: var(--text-3);
    margin-left: 5px;
  }

  .tag-actions {
    flex-shrink: 0;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 16px 16px;
    border-top: 1px solid var(--line);
  }

  .keys-dialog {
    width: min(100%, 580px);
    max-height: calc(100dvh - 40px);
    background: var(--surface);
    border: 1px solid var(--line-strong);
    border-radius: 10px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.85);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .keys-head {
    padding: 14px 16px 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-shrink: 0;
  }

  .keys-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
  }

  .settings-tabs {
    padding: 0 16px 12px;
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .settings-tab {
    height: 30px;
    padding: 0 11px;
    border-radius: 6px;
    border: 1px solid transparent;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12.5px;
    font-weight: 500;
    color: var(--text-2);
    transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
  }

  .settings-tab:hover {
    background: var(--elevated);
    color: var(--text);
  }

  .settings-tab.active {
    background: var(--hover);
    border-color: var(--line-strong);
    color: var(--text);
  }

  .settings-tab svg {
    width: 13.5px;
    height: 13.5px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
    opacity: 0.8;
  }

  .settings-tab.active svg {
    color: var(--accent);
    opacity: 1;
  }

  .settings-panel {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .keys-close {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-2);
  }
  .keys-close:hover { background: var(--hover); color: var(--text); }
  .keys-close svg {
    width: 15px;
    height: 15px;
    stroke: currentColor;
    fill: none;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .keys-body {
    padding: 16px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
    scrollbar-width: thin;
    scrollbar-color: var(--line-strong) transparent;
  }

  .keys-secret {
    padding: 12px;
    border: 1px solid rgba(96, 165, 250, 0.4);
    border-radius: 8px;
    background: var(--accent-soft);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .keys-secret-note {
    font-size: 12px;
    color: var(--text);
  }

  .keys-secret-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .keys-secret-val {
    flex: 1;
    min-width: 0;
    padding: 7px 9px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--bg);
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text);
    overflow-x: auto;
    white-space: nowrap;
    user-select: all;
  }

  .keys-form {
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--elevated);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .keys-form-row {
    display: flex;
    gap: 8px;
    align-items: flex-end;
  }

  .keys-field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .keys-field-grow { flex: 1; }

  .keys-label {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-2);
  }

  .keys-input {
    height: 32px;
    padding: 0 9px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
  }

  .keys-input::placeholder { color: var(--text-3); }
  .keys-input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .keys-options-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .keys-scopes {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 28px;
  }

  .keys-check {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    color: var(--text-2);
    cursor: pointer;
    user-select: none;
  }

  .keys-check input {
    margin: 0;
    accent-color: var(--accent);
  }

  .keys-expiry-group {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 7px;
    border: 1px solid var(--line-strong);
    background: var(--bg);
  }

  .keys-expiry-pill {
    height: 24px;
    padding: 0 8px;
    border-radius: 5px;
    border: 1px solid transparent;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-3);
    white-space: nowrap;
    transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
  }

  .keys-expiry-pill:hover {
    color: var(--text-2);
  }

  .keys-expiry-pill.active {
    background: var(--hover);
    border-color: var(--line-strong);
    color: var(--text);
  }

  .keys-btn {
    height: 32px;
    padding: 0 12px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--text);
    font-size: 12.5px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background-color 110ms ease, border-color 110ms ease, color 110ms ease;
  }

  .keys-btn:hover:not(:disabled) {
    background: var(--hover);
    border-color: var(--accent);
  }

  .keys-btn.primary {
    border-color: rgba(96, 165, 250, 0.45);
    background: var(--accent-soft);
    color: var(--text);
  }

  .keys-btn.primary:hover:not(:disabled) {
    border-color: var(--accent);
    background: rgba(96, 165, 250, 0.22);
  }

  .keys-btn.danger {
    border-color: rgba(248, 113, 113, 0.45);
    background: var(--danger-soft);
    color: var(--danger);
  }

  .keys-btn.danger:hover:not(:disabled) {
    border-color: var(--danger);
    background: rgba(248, 113, 113, 0.2);
  }

  .keys-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .keys-error {
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid rgba(248, 113, 113, 0.35);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
  }

  .keys-list-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .keys-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-3);
  }

  .keys-list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 8px;
    overflow: hidden;
  }

  .keys-empty {
    padding: 20px 14px;
    text-align: center;
    font-size: 12.5px;
    color: var(--text-3);
  }

  .keys-row {
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .keys-row:last-child { border-bottom: none; }
  .keys-row.revoked { opacity: 0.65; }

  .keys-row-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .keys-row-top {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .keys-row-name {
    font-size: 13.5px;
    font-weight: 500;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .keys-prefix {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--text-2);
    background: var(--elevated);
    border: 1px solid var(--line);
    border-radius: 4px;
    padding: 1px 5px;
  }

  .keys-badge {
    font-size: 11px;
    line-height: 1.4;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--line-strong);
    background: var(--elevated);
    color: var(--text-2);
  }

  .keys-badge.scope {
    border-color: rgba(96, 165, 250, 0.35);
    background: var(--accent-soft);
    color: var(--accent);
  }

  .keys-badge.revoked {
    border-color: rgba(248, 113, 113, 0.35);
    background: var(--danger-soft);
    color: var(--danger);
  }

  .keys-row-meta {
    font-size: 11.5px;
    color: var(--text-3);
  }

  /* Toast */
  .toast {
    position: fixed;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%) translateY(10px);
    opacity: 0;
    pointer-events: none;
    background: var(--elevated);
    border: 1px solid var(--line-strong);
    color: var(--text);
    font-size: 12.5px;
    padding: 8px 14px;
    border-radius: 999px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.75);
    z-index: 95;
    transition: opacity 150ms ease, transform 150ms ease;
  }
  .toast.show {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }

  @media (min-width: 641px) and (max-width: 960px) and (not (pointer: coarse)) {
    :root { --rail-w: 196px; }
    .topbar { padding: 0 16px; }
    .content { padding: 16px 16px 72px; }
  }

  @media (max-width: 640px), (pointer: coarse) and (max-width: 900px) {
    .rail {
      visibility: hidden;
      inset: auto 0 0 0;
      width: 100%;
      max-height: 78dvh;
      border-right: none;
      border-top: 1px solid var(--line-strong);
      border-radius: 14px 14px 0 0;
      transform: translateY(105%);
      transition: transform 200ms ease, visibility 200ms;
      box-shadow: 0 -18px 48px rgba(0, 0, 0, 0.85);
    }
    .rail.open { visibility: visible; transform: translateY(0); }
    .rail-close { display: inline-flex; }
    .main { margin-left: 0; }
    .topbar { padding: 8px 14px; }
    .content { padding: 14px 14px 86px; }
    .mobile-fab { display: inline-flex; }
    body:has(.rail.open) .mobile-fab { display: none; }
    .search-kbd { display: none; }
    .drawer-backdrop.open { display: block; }
    .lb-meta { display: none; }
    .lb-btn { padding: 0 7px; }
    .lb-bar { padding: 0 10px; gap: 6px; }
    .lb-stage { padding: 16px 14px; }
    .lb-nav { top: auto; bottom: 16px; transform: none; }
    .row-layout {
      grid-template-areas:
        "icon title title"
        ". meta tools";
    }
    .file-row .row-layout { --row-icon-width: 24px; }
    .row-icon { align-self: start; }
    .doc-icon { margin-top: 2px; }
    .row-title-line { min-height: 22px; }
    .file-row .row-title-line { min-height: 24px; }
    .row-title {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .row-tools {
      grid-area: tools;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 4px;
    }
    .row-controls, .row-status { gap: 2px; }
    .row-meta { column-gap: 6px; }
    .desktop-row-meta { display: none; }
    .mobile-row-meta { display: inline; }
    .keys-modal { padding: 10px; }
    .keys-form-row { flex-direction: column; align-items: stretch; }
    .keys-row { flex-direction: column; align-items: flex-start; }
  }
</style>
</head>
<body>
<div class="shell">
  <aside class="rail" id="rail" aria-label="Navigation">
    <div class="rail-head">
      <button type="button" class="brand" id="brandBtn" title="Reset filters">
        <span class="brand-mark" aria-hidden="true">
          <img src="/icons/pagebin.svg" alt="" width="20" height="20">
        </span>
        <span>PageBin</span>
      </button>
      <button type="button" class="rail-close" id="railClose" aria-label="Close menu">
        <svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>

    <div class="rail-scroll">
      <section class="rail-section" aria-label="Views">
        <div class="rail-heading"><span>Views</span></div>
        <div id="viewsList"></div>
      </section>

      <section class="rail-section" aria-label="Hosts">
        <div class="rail-heading">
          <span>Hosts</span>
          <button type="button" class="rail-clear" id="clearHostBtn" hidden>Clear</button>
        </div>
        <div id="hostsList"></div>
      </section>

      <section class="rail-section" aria-label="Projects">
        <div class="rail-heading">
          <span>Projects</span>
          <button type="button" class="rail-clear" id="clearProjBtn" hidden>Clear</button>
        </div>
        <div class="proj-filter-wrap">
          <input type="text" class="proj-filter" id="projFilter" placeholder="Filter projects" aria-label="Filter projects">
        </div>
        <div id="projectsList"></div>
      </section>
    </div>

    <div class="rail-foot">
      <button type="button" class="rail-account-btn" id="accountSettingsBtn" aria-label="Account settings">
        <span class="rail-account-avatar" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/></svg>
        </span>
        <span class="rail-account-label">Account</span>
      </button>
      <button type="button" class="rail-logout-btn" id="signOutBtn" aria-label="Sign out" title="Sign out">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
      </button>
    </div>
  </aside>

  <div class="drawer-backdrop" id="drawerBackdrop"></div>

  <div class="main">
    <header class="topbar">
      <div class="search-wrap" id="searchWrap">
        <div class="search-box" id="searchBox">
          <svg class="search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.35-4.35"/></svg>
          <div id="tokenChips" style="display:contents"></div>
          <input id="searchInput" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="acMenu" autocomplete="off" spellcheck="false" placeholder="Search or filter: project:, host:, type:, tag:, agent:, posted:DD-MM-YY" aria-label="Search artifacts">
          <button type="button" class="search-clear" id="searchClear">Clear</button>
          <span class="kbd-hint" aria-hidden="true">/</span>
        </div>
        <div class="ac-menu" id="acMenu" role="listbox" aria-label="Search suggestions"></div>
      </div>
    </header>

    <main class="content" id="content">
      <div class="view-bar">
        <div class="view-title-group">
          <h1 class="view-title" id="viewTitle">Documents</h1>
          <span class="view-count" id="viewCount"></span>
        </div>
        <div class="media-tabs" id="mediaTabs" hidden role="tablist" aria-label="Media type"></div>
      </div>
      <div id="listRoot"><div class="empty" role="status">Loading artifacts…</div></div>
    </main>
  </div>
</div>

<button type="button" class="mobile-fab" id="mobileFab" aria-label="Toggle navigation" aria-controls="rail" aria-expanded="false">
  <svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
  <span class="mobile-fab-dot" id="mobileFabDot" hidden aria-hidden="true"></span>
</button>

<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-labelledby="lbTitle">
  <div class="lb-bar">
    <span class="lb-title" id="lbTitle"></span>
    <span class="lb-meta" id="lbMeta"></span>
    <div class="lb-acts">
      <button type="button" class="lb-btn" id="lbCopyBtn" aria-label="Copy link" title="Copy link">
        <svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      </button>
      <a class="lb-btn" id="lbDownload" download aria-label="Download original" title="Download original">
        <svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>
      </a>
      <button type="button" class="lb-btn" id="lbMoreBtn" aria-label="More actions" title="Visibility, archive, and more" aria-expanded="false" aria-controls="rowMenu">
        <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>
      </button>
      <button type="button" class="lb-btn" id="lbClose" aria-label="Close preview" title="Close (Esc)">
        <svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
  </div>
  <div class="lb-stage" id="lbStage">
    <button type="button" class="lb-nav prev" id="lbPrev" aria-label="Previous item">
      <svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>
    </button>
    <div id="lbMedia" style="display:contents"></div>
    <button type="button" class="lb-nav next" id="lbNext" aria-label="Next item">
      <svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>
    </button>
  </div>
</div>

<div class="row-menu" id="rowMenu" popover role="group" aria-label="Artifact actions">
  <div id="rowMenuReviewGroup">
    <div class="row-menu-label">Review</div>
    <button type="button" id="rowMenuOwner" data-mode="owner">
      <span class="menu-label">Owner review</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <button type="button" id="rowMenuShared" data-mode="shared">
      <span class="menu-label">Shared comments</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <button type="button" id="rowMenuOff" data-mode="off">
      <span class="menu-label">Review off</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <div class="row-menu-sep" id="rowMenuSep"></div>
  </div>
  <div id="rowMenuVisibilityGroup">
    <div class="row-menu-label">Visibility</div>
    <button type="button" id="rowMenuLink" data-visibility="link">
      <span class="menu-label">Anyone with link</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <button type="button" id="rowMenuLinkTimed" data-visibility="timed">
      <span class="menu-label">Anyone with link for 7 days</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <button type="button" id="rowMenuOwnerOnly" data-visibility="owner">
      <span class="menu-label">Owner only</span>
      <svg class="menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
    </button>
    <div class="row-menu-sep"></div>
  </div>
  <button type="button" id="rowMenuTags">Edit tags</button>
  <button type="button" id="rowMenuReissue" autofocus>Reissue link</button>
  <button type="button" id="rowMenuArchive">Archive</button>
  <button type="button" class="danger" id="rowMenuDelete">Delete</button>
</div>

<div class="keys-modal" id="accountModal" hidden role="dialog" aria-modal="true" aria-labelledby="accountModalTitle">
  <div class="keys-dialog">
    <div class="keys-head">
      <h2 class="keys-title" id="accountModalTitle">Account</h2>
      <button type="button" class="keys-close" id="accountModalClose" aria-label="Close account settings" title="Close (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="settings-tabs" role="tablist" aria-label="Account sections">
      <button type="button" class="settings-tab active" id="settingsTabKeys" role="tab" aria-selected="true" aria-controls="keysPanel">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>
        <span>API keys</span>
      </button>
      <button type="button" class="settings-tab" id="settingsTabPasskeys" role="tab" aria-selected="false" aria-controls="passkeysPanel">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><circle cx="12" cy="10" r="2.2"/><path d="M12 12.2V16"/></svg>
        <span>Passkeys</span>
      </button>
    </div>
    <div class="keys-body">
      <div class="settings-panel" id="keysPanel" role="tabpanel" aria-labelledby="settingsTabKeys">
        <div class="keys-secret" id="keysSecret" hidden role="status">
          <div class="keys-secret-note">Copy this key now. It will not be shown again.</div>
          <div class="keys-secret-row">
            <code class="keys-secret-val" id="keysSecretValue"></code>
            <button type="button" class="keys-btn primary" id="keysSecretCopy">Copy</button>
          </div>
        </div>

        <form class="keys-form" id="keysForm">
          <div class="keys-form-row">
            <label class="keys-field keys-field-grow">
              <span class="keys-label">Name</span>
              <input type="text" class="keys-input" id="keyNameInput" maxlength="80" autocomplete="off" spellcheck="false" placeholder="workstation-cli" required>
            </label>
            <button type="submit" class="keys-btn primary" id="keyCreateBtn">Create key</button>
          </div>
          <div class="keys-options-row">
            <div class="keys-field">
              <span class="keys-label">Scopes</span>
              <div class="keys-scopes" role="group" aria-label="Scopes">
                <label class="keys-check"><input type="checkbox" id="keyScopePublish" checked><span>publish</span></label>
                <label class="keys-check"><input type="checkbox" id="keyScopeAdmin"><span>admin</span></label>
              </div>
            </div>
            <div class="keys-field">
              <span class="keys-label">Expires</span>
              <div class="keys-expiry-group" id="keyExpiryGroup" role="radiogroup" aria-label="Expires">
                <button type="button" class="keys-expiry-pill active" role="radio" aria-checked="true" data-expiry="">Never</button>
                <button type="button" class="keys-expiry-pill" role="radio" aria-checked="false" data-expiry="30">30d</button>
                <button type="button" class="keys-expiry-pill" role="radio" aria-checked="false" data-expiry="90">90d</button>
                <button type="button" class="keys-expiry-pill" role="radio" aria-checked="false" data-expiry="180">180d</button>
                <button type="button" class="keys-expiry-pill" role="radio" aria-checked="false" data-expiry="365">1y</button>
              </div>
            </div>
          </div>
          <div class="keys-error" id="keysFormError" hidden role="alert"></div>
        </form>

        <div class="keys-list-wrap">
          <div class="keys-section-head">
            <span>Keys</span>
            <span id="keysCount"></span>
          </div>
          <div class="keys-list" id="keysList"></div>
        </div>
      </div>

      <div class="settings-panel" id="passkeysPanel" role="tabpanel" aria-labelledby="settingsTabPasskeys" hidden>
        <form class="keys-form" id="passkeysForm">
          <div class="keys-form-row">
            <label class="keys-field keys-field-grow">
              <span class="keys-label">Nickname</span>
              <input type="text" class="keys-input" id="passkeyNameInput" maxlength="128" autocomplete="off" spellcheck="false" placeholder="Pixel 9 or MacBook Touch ID" required>
            </label>
            <button type="submit" class="keys-btn primary" id="passkeyAddBtn">Add passkey</button>
          </div>
          <div class="keys-error" id="passkeysFormError" hidden role="alert"></div>
        </form>

        <div class="keys-list-wrap">
          <div class="keys-section-head">
            <span>Registered passkeys</span>
            <span id="passkeysCount"></span>
          </div>
          <div class="keys-list" id="passkeysList"></div>
        </div>
      </div>
    </div>
  </div>
</div>

<div class="keys-modal" id="tagModal" hidden role="dialog" aria-modal="true" aria-labelledby="tagModalTitle">
  <div class="keys-dialog tag-dialog">
    <div class="keys-head">
      <h2 class="keys-title" id="tagModalTitle">Edit tags</h2>
      <button type="button" class="keys-close" id="tagModalClose" aria-label="Close tag editor" title="Close (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="tag-body">
      <div class="tag-target" id="tagModalTarget"></div>
      <div class="tag-edit-box" id="tagEditBox">
        <div id="tagChipList" style="display:contents"></div>
        <input type="text" id="tagInput" autocomplete="off" spellcheck="false" placeholder="Add a tag, Enter to add" aria-label="Add a tag">
      </div>
      <div id="tagSuggestWrap" hidden>
        <div class="tag-suggest-head">Existing tags</div>
        <div class="tag-suggest-list" id="tagSuggestList"></div>
      </div>
      <div class="keys-error" id="tagModalError" hidden role="alert"></div>
    </div>
    <div class="tag-actions">
      <button type="button" class="keys-btn" id="tagCancel">Cancel</button>
      <button type="button" class="keys-btn primary" id="tagSave">Save</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";

  function iconSvg(paths, viewBox = "0 0 24 24") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("aria-hidden", "true");
    for (const def of paths) {
      const node = document.createElementNS(SVG_NS, def.tag || "path");
      for (const [k, v] of Object.entries(def)) {
        if (k !== "tag") node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  const ICONS = {
    doc: () => iconSvg([
      { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" },
      { d: "M14 2v6h6" },
      { d: "M16 13H8M16 17H8M10 9H8" }
    ]),
    review: () => iconSvg([
      { d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" }
    ]),
    users: () => iconSvg([
      { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" },
      { tag: "circle", cx: "9", cy: "7", r: "4" },
      { d: "M22 21v-2a4 4 0 0 0-3-3.87" },
      { d: "M16 3.13a4 4 0 0 1 0 7.75" }
    ]),
    media: () => iconSvg([
      { tag: "rect", x: "3", y: "3", width: "18", height: "18", rx: "2" },
      { tag: "circle", cx: "8.5", cy: "8.5", r: "1.5" },
      { d: "m21 15-5-5L5 21" }
    ]),
    file: () => iconSvg([
      { d: "M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" },
      { d: "M13 2v7h7" }
    ]),
    host: () => iconSvg([
      { tag: "rect", x: "3", y: "4", width: "18", height: "12", rx: "2" },
      { d: "M2 20h20" }
    ]),
    branch: () => iconSvg([
      { tag: "circle", cx: "6", cy: "6", r: "2.2" },
      { tag: "circle", cx: "6", cy: "18", r: "2.2" },
      { tag: "circle", cx: "18", cy: "8", r: "2.2" },
      { d: "M6 8.2v7.6M18 10.2c0 3.6-4.2 4.2-6.8 4.6-2 .3-3.6 1-4.2 2.2" }
    ]),
    link: () => iconSvg([
      { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" },
      { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" }
    ]),
    more: () => iconSvg([
      { tag: "circle", cx: "5", cy: "12", r: "1" },
      { tag: "circle", cx: "12", cy: "12", r: "1" },
      { tag: "circle", cx: "19", cy: "12", r: "1" }
    ]),
    terminal: () => iconSvg([{ d: "m4 6 6 6-6 6M13 18h7" }]),
    lock: () => iconSvg([
      { tag: "rect", x: "4", y: "11", width: "16", height: "10", rx: "2" },
      { d: "M8 11V7a4 4 0 0 1 8 0v4" }
    ]),
    clock: () => iconSvg([
      { tag: "circle", cx: "12", cy: "12", r: "9" },
      { d: "M12 7v5l3 2" }
    ]),
    archive: () => iconSvg([
      { tag: "rect", x: "3", y: "4", width: "18", height: "4", rx: "1" },
      { d: "M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" }
    ]),
    x: () => iconSvg([{ d: "M18 6 6 18M6 6l12 12" }]),
    play: () => iconSvg([{ tag: "polygon", points: "6,4 20,12 6,20" }]),
    audio: () => iconSvg([{ d: "M2 10v4m4-7v10m4-14v18m4-15v12m4-10v8m4-6v4" }])
  };

  const FILE_ICONS = [
    {
      extensions: ["pdf"],
      color: "#f87171",
      icon: ICONS.doc
    },
    {
      extensions: ["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar"],
      color: "#fbbf24",
      icon: () => iconSvg([{ d: "M4 8v12h16V8M3 4h18v4H3zM10 12h4" }])
    },
    {
      extensions: ["json", "yaml", "yml", "toml", "xml"],
      color: "#38bdf8",
      icon: () => iconSvg([
        { d: "M8 3H7a2 2 0 0 0-2 2v4a3 3 0 0 1-3 3 3 3 0 0 1 3 3v4a2 2 0 0 0 2 2h1" },
        { d: "M16 3h1a2 2 0 0 1 2 2v4a3 3 0 0 0 3 3 3 3 0 0 0-3 3v4a2 2 0 0 1-2 2h-1" }
      ])
    },
    {
      extensions: ["nix"],
      color: "#60a5fa",
      icon: () => iconSvg([
        { d: "M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7" },
        { d: "m9 4 3 3 3-3m-6 16 3-3 3 3M4 10l4-.8-.8-4M20 14l-4 .8.8 4M7.2 18.8l.8-4-4-.8m12.8-8.8-.8 4 4 .8" }
      ])
    },
    {
      extensions: ["crt", "pem", "key", "cer"],
      color: "#34d399",
      icon: () => iconSvg([{ d: "M12 22c5-2 8-5.5 8-10V5l-8-3-8 3v7c0 4.5 3 8 8 10zM9 12l2 2 4-4" }])
    },
    {
      extensions: ["csv", "tsv", "xlsx"],
      color: "#2dd4bf",
      icon: () => iconSvg([
        { tag: "rect", x: "3", y: "4", width: "18", height: "16", rx: "2" },
        { d: "M3 10h18M3 15h18M9 10v10M15 10v10" }
      ])
    },
    {
      extensions: ["txt", "log", "md"],
      color: "#a1a1aa",
      icon: () => iconSvg([{ d: "M4 5h16M4 10h16M4 15h16M4 20h10" }])
    }
  ];

  const HARNESSES = ${JSON.stringify(harnesses)};

${viewHelpers}
  const VIEWS = dashboardViews();
  const DEFAULT_VIEW = VIEWS[0];
  const TYPE_FILTERS = dashboardTypeFilters();
  const TAG_RULES = ${JSON.stringify(tagRules)};
  const TAG_REGEX = new RegExp(TAG_RULES.pattern);

  function harnessInfo(agent) {
    if (!agent) return null;
    const key = agent.toLowerCase();
    const harness = HARNESSES.find(({ match, exact }) => exact ? key === match : key.includes(match));
    return harness ?? { label: agent, iconPath: null, key };
  }

  function harnessBadgeEl(info) {
    if (!info) return null;
    return el(
      "span",
      { class: "harness-mark", title: "Published by " + info.label, role: info.iconPath ? null : "img", "aria-label": info.iconPath ? null : info.label },
      info.iconPath ? el("img", { src: info.iconPath, alt: info.label }) : ICONS.terminal()
    );
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === "string") node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  // Date helpers: DD-MM-YY parsing and formatting
  function toDayKey(date) {
    const d = date.getDate();
    const m = date.getMonth() + 1;
    const y = date.getFullYear();
    return y * 10000 + m * 100 + d;
  }

  function formatDDMMYY(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yy = String(d.getFullYear()).slice(-2);
    return dd + "-" + mm + "-" + yy;
  }

  function parsePostedExpr(raw) {
    const m = /^(>=|<=|>|<)?(\d{1,2})-(\d{1,2})-(\d{2})$/.exec(raw.trim());
    if (!m) return null;
    const op = m[1] || "=";
    const dd = Number(m[2]);
    const mm = Number(m[3]);
    const yy = 2000 + Number(m[4]);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    const dt = new Date(yy, mm - 1, dd);
    if (dt.getFullYear() !== yy || dt.getMonth() !== mm - 1 || dt.getDate() !== dd) return null;
    return { op, dayKey: yy * 10000 + mm * 100 + dd };
  }

  function matchesPosted(iso, rawVal) {
    const expr = parsePostedExpr(rawVal);
    if (!expr) return formatDDMMYY(iso).includes(rawVal);
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return false;
    const k = toDayKey(d);
    if (expr.op === "=") return k === expr.dayKey;
    if (expr.op === ">") return k > expr.dayKey;
    if (expr.op === ">=") return k >= expr.dayKey;
    if (expr.op === "<") return k < expr.dayKey;
    if (expr.op === "<=") return k <= expr.dayKey;
    return false;
  }

  function relTime(iso) {
    const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    if (s < 86400 * 14) return Math.floor(s / 86400) + "d ago";
    if (s < 86400 * 60) return Math.floor(s / 86400 / 7) + "w ago";
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function formatBytes(b) {
    if (b < 1024) return b + " B";
    if (b < 1048576) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + " KB";
    return (b / 1048576).toFixed(1) + " MB";
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "";
    const total = Math.max(1, Math.round(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    const mm = String(m).padStart(2, "0");
    if (h > 0) return String(h).padStart(2, "0") + ":" + mm + ":" + s;
    return mm + ":" + s;
  }

  const MONTH_BUCKET_FORMAT = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });

  function dateBucket(iso) {
    const now = new Date();
    const d = new Date(iso);
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = d.getTime();
    if (t >= startToday) return "Today";
    if (t >= startToday - 86400000) return "Yesterday";
    if (t >= startToday - 6 * 86400000) return "This week";
    return MONTH_BUCKET_FORMAT.format(d);
  }

  // State
  const state = {
    artifacts: [],
    view: "documents", // a VIEWS id
    subTab: "all",     // a subTabs id of the current view
    projSearch: "",
    tokens: [],        // [{ key, value }]
    freeText: "",
    openVersions: new Set(),
    acOpen: false,
    acIndex: 0,
    acItems: [],
    lightboxId: null,
    sessionExpired: false,
    toastTimer: 0
  };

  // DOM refs
  const $rail = document.getElementById("rail");
  const $drawerBackdrop = document.getElementById("drawerBackdrop");
  const $viewsList = document.getElementById("viewsList");
  const $hostsList = document.getElementById("hostsList");
  const $projectsList = document.getElementById("projectsList");
  const $projFilter = document.getElementById("projFilter");
  const $clearHostBtn = document.getElementById("clearHostBtn");
  const $clearProjBtn = document.getElementById("clearProjBtn");
  const $searchBox = document.getElementById("searchBox");
  const $tokenChips = document.getElementById("tokenChips");
  const $searchInput = document.getElementById("searchInput");
  const $searchClear = document.getElementById("searchClear");
  const $acMenu = document.getElementById("acMenu");
  const $viewTitle = document.getElementById("viewTitle");
  const $viewCount = document.getElementById("viewCount");
  const $mediaTabs = document.getElementById("mediaTabs");
  const $mobileFabDot = document.getElementById("mobileFabDot");
  const $listRoot = document.getElementById("listRoot");
  const $rowMenu = document.getElementById("rowMenu");
  const $rowMenuReviewGroup = document.getElementById("rowMenuReviewGroup");
  const $rowMenuOwner = document.getElementById("rowMenuOwner");
  const $rowMenuShared = document.getElementById("rowMenuShared");
  const $rowMenuOff = document.getElementById("rowMenuOff");
  const $rowMenuTags = document.getElementById("rowMenuTags");
  const $rowMenuReissue = document.getElementById("rowMenuReissue");
  const $rowMenuDelete = document.getElementById("rowMenuDelete");
  const $rowMenuLink = document.getElementById("rowMenuLink");
  const $rowMenuLinkTimed = document.getElementById("rowMenuLinkTimed");
  const $rowMenuOwnerOnly = document.getElementById("rowMenuOwnerOnly");
  const $rowMenuArchive = document.getElementById("rowMenuArchive");
  const $rowMenuButtons = [
    $rowMenuOwner, $rowMenuShared, $rowMenuOff,
    $rowMenuLink, $rowMenuLinkTimed, $rowMenuOwnerOnly,
    $rowMenuTags, $rowMenuReissue, $rowMenuArchive, $rowMenuDelete
  ];
  const SHARE_TTL_SECONDS = 7 * 24 * 60 * 60;
  const $tagModal = document.getElementById("tagModal");
  const $tagModalTarget = document.getElementById("tagModalTarget");
  const $tagEditBox = document.getElementById("tagEditBox");
  const $tagChipList = document.getElementById("tagChipList");
  const $tagInput = document.getElementById("tagInput");
  const $tagSuggestWrap = document.getElementById("tagSuggestWrap");
  const $tagSuggestList = document.getElementById("tagSuggestList");
  const $tagModalError = document.getElementById("tagModalError");
  const $tagSave = document.getElementById("tagSave");
  let activeRowMenu = null;
  const $lightbox = document.getElementById("lightbox");
  const $lbTitle = document.getElementById("lbTitle");
  const $lbMeta = document.getElementById("lbMeta");
  const $lbMedia = document.getElementById("lbMedia");
  const $lbClose = document.getElementById("lbClose");
  const $lbMoreBtn = document.getElementById("lbMoreBtn");
  const $lbPrev = document.getElementById("lbPrev");
  const $lbNext = document.getElementById("lbNext");
  const $lbDownload = document.getElementById("lbDownload");
  const $mobileFab = document.getElementById("mobileFab");
  const $accountSettingsBtn = document.getElementById("accountSettingsBtn");
  const $signOutBtn = document.getElementById("signOutBtn");
  const $accountModal = document.getElementById("accountModal");
  const $accountModalClose = document.getElementById("accountModalClose");
  const $settingsTabKeys = document.getElementById("settingsTabKeys");
  const $settingsTabPasskeys = document.getElementById("settingsTabPasskeys");
  const $keysPanel = document.getElementById("keysPanel");
  const $passkeysPanel = document.getElementById("passkeysPanel");
  const $keysSecret = document.getElementById("keysSecret");
  const $keysSecretValue = document.getElementById("keysSecretValue");
  const $keysSecretCopy = document.getElementById("keysSecretCopy");
  const $keysForm = document.getElementById("keysForm");
  const $keyNameInput = document.getElementById("keyNameInput");
  const $keyExpiryGroup = document.getElementById("keyExpiryGroup");
  const $keyExpiryPills = [...$keyExpiryGroup.querySelectorAll(".keys-expiry-pill")];
  const $keyScopePublish = document.getElementById("keyScopePublish");
  const $keyScopeAdmin = document.getElementById("keyScopeAdmin");
  const $keyCreateBtn = document.getElementById("keyCreateBtn");
  const $keysFormError = document.getElementById("keysFormError");
  const $keysCount = document.getElementById("keysCount");
  const $keysList = document.getElementById("keysList");
  const $passkeysForm = document.getElementById("passkeysForm");
  const $passkeyNameInput = document.getElementById("passkeyNameInput");
  const $passkeyAddBtn = document.getElementById("passkeyAddBtn");
  const $passkeysFormError = document.getElementById("passkeysFormError");
  const $passkeysCount = document.getElementById("passkeysCount");
  const $passkeysList = document.getElementById("passkeysList");
  const $toast = document.getElementById("toast");
  const ARTIFACTS_ENDPOINT = "/api/dashboard/artifacts";
  const TOKENS_ENDPOINT = "/api/dashboard/tokens";
  const PASSKEYS_ENDPOINT = "/api/dashboard/passkeys";
  const PASSKEY_REGISTER_OPTIONS = "/auth/passkeys/register/options";
  const PASSKEY_REGISTER_VERIFY = "/auth/passkeys/register/verify";
  const accountState = {
    open: false,
    tab: "keys",
    trigger: null
  };
  const keysState = {
    loaded: false,
    loading: false,
    creating: false,
    revokingId: null,
    confirmRevokeId: null,
    createdToken: null,
    expiryValue: "",
    tokens: [],
    loadError: null
  };
  const passkeysState = {
    loaded: false,
    loading: false,
    registering: false,
    deletingId: null,
    confirmDeleteId: null,
    passkeys: [],
    loadError: null
  };
  let mutationPending = false;
  let lightboxTrigger = null;

  function artifactPath(id, suffix = "") {
    return ARTIFACTS_ENDPOINT + "/" + encodeURIComponent(id) + suffix;
  }

  function normalizeRepo(repo) {
    return (repo || "").trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^/@]+@/, "")
      .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
      .replace(/^([^/:]+):\d+(?=\/)/, "$1")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/i, "")
      .toLowerCase()
      .replace(/^ssh\.bitbucket\.org(?=\/|$)/, "bitbucket.org");
  }

  function isArtifactLive(a) {
    return a.kind === "document" && Boolean(a.watchLeaseUntil && Date.parse(a.watchLeaseUntil) > Date.now());
  }

  function normalizeArtifact(a) {
    const attributes = a.attributes ?? {};
    const category = ["image", "video", "audio"].includes(a.kind)
      ? "media"
      : a.kind === "document" || a.kind === "pdf" ? "document" : "file";
    const repoLabel = normalizeRepo(attributes.repo);
    const repoProject = repoLabel.split("/").pop();
    const rawProject = (attributes.project || "").trim().toLowerCase();
    const isT3Worktree = /^t3-[0-9a-f]+(?:-[0-9a-f]+)*$/.test(rawProject);
    const namedProject = rawProject.replace(/-\d+$/, "");
    const project = isT3Worktree
      ? repoProject || rawProject
      : namedProject || repoProject || null;
    return {
      ...a,
      attributes,
      category,
      tags: Array.isArray(attributes.tags) ? attributes.tags : [],
      repoLabel,
      project,
      title: attributes.title || a.filename,
      commentCount: a.commentCount ?? 0,
      openCommentCount: a.openCommentCount ?? 0,
      addressedCommentCount: a.addressedCommentCount ?? 0,
      visibility: a.visibility === "owner" ? "owner" : "link",
      shareExpiresAt: a.shareExpiresAt ?? null,
      archived: a.archived === true
    };
  }

  function isShareExpired(a) {
    return Boolean(a.shareExpiresAt && Date.parse(a.shareExpiresAt) <= Date.now());
  }

  function isOwnerOnly(a) {
    return a.visibility === "owner" || isShareExpired(a);
  }

  function accessIndicator(a) {
    if (isOwnerOnly(a)) {
      const label = a.visibility === "owner"
        ? (a.archived ? "Archived · owner only" : "Owner only · the link needs your sign-in")
        : "Link access expired · owner only";
      return el("span", { class: "access-stat", title: label, "aria-label": label, role: "img" }, ICONS.lock());
    }
    if (a.shareExpiresAt) {
      const label = "Link access ends " + new Date(a.shareExpiresAt).toLocaleString();
      return el("span", { class: "access-stat timed", title: label, "aria-label": label, role: "img" }, ICONS.clock());
    }
    return null;
  }

  function loginHref() {
    const next = location.pathname + location.search;
    return next && next !== "/" ? "/auth/login?next=" + encodeURIComponent(next) : "/auth/login";
  }

  function renderSessionExpired() {
    $listRoot.replaceChildren(
      el(
        "div",
        { class: "empty", role: "status" },
        el("div", { text: "Session expired." }),
        el("a", { class: "empty-action", href: loginHref(), text: "Sign in" })
      )
    );
  }

  function markSessionExpired() {
    state.sessionExpired = true;
    thumbUploadQueue.length = 0;
    closeRowMenu();
    closeLightbox();
    closeAccountModal();
    closeTagModal();
    renderSessionExpired();
  }

  async function requestJson(path, failureMessage, options) {
    const response = await fetch(path, options);
    if (response.status === 401) {
      markSessionExpired();
      const error = new Error("Session expired");
      error.status = 401;
      throw error;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const error = new Error(data?.error || failureMessage);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  let refreshInFlight = false;
  let artifactsEtag = null;
  async function loadArtifacts(options = {}) {
    if (state.sessionExpired) return;
    if (options.background && (refreshInFlight || activeRowMenu || state.lightboxId)) return;
    refreshInFlight = true;
    try {
      const fetchOptions = options.background && artifactsEtag
        ? { headers: { "If-None-Match": artifactsEtag } }
        : undefined;
      const response = await fetch(ARTIFACTS_ENDPOINT, fetchOptions);
      if (response.status === 401) {
        markSessionExpired();
        return;
      }
      if (response.status === 304) {
        renderAll();
        return;
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error || "Unable to load artifacts");
      artifactsEtag = response.headers.get("ETag") || null;
      state.artifacts = data.artifacts.map(normalizeArtifact);
      pruneMediaCardCache();
      renderAll();
    } catch (error) {
      if (!options.background) throw error;
    } finally {
      refreshInFlight = false;
    }
  }

  function showToast(msg) {
    $toast.textContent = msg;
    $toast.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => $toast.classList.remove("show"), 2200);
  }

  async function copyText(value) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // Fall back to copying a selection on plain HTTP or if clipboard access was denied.
    }
    const previousFocus = document.activeElement;
    const field = el("textarea", { readonly: true, "aria-label": "Link to copy" });
    field.value = value;
    field.style.cssText = "position:fixed;opacity:0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      previousFocus?.focus();
    }
  }

  async function copyAndToast(url, success, failure = "Unable to copy link") {
    showToast(await copyText(url) ? success : failure);
  }

  function requireRecoverableLink(a) {
    if (a.linkRecoverable) return true;
    showToast("Reissue link to recover URL");
    return false;
  }

  function viewerLink(a, attrs, ...children) {
    return el("a", {
      ...attrs,
      href: a.linkRecoverable ? artifactPath(a.id, "/open") : "#",
      onclick: (event) => {
        if (!requireRecoverableLink(a)) event.preventDefault();
      }
    }, ...children);
  }

  async function recoverLink(a, version) {
    const data = await requestJson(artifactPath(a.id, "/link"), "Unable to recover link");
    return version === undefined ? data.url : data.url + "/v/" + version;
  }

  async function copyArtifactLink(a, version) {
    if (!requireRecoverableLink(a)) return;
    try {
      const url = await recoverLink(a, version);
      await copyAndToast(url, version === undefined ? "Link copied" : "Copied v" + version + " link");
    } catch (error) {
      showToast(error.message || "Unable to copy link");
    }
  }

  async function openVersion(a, version) {
    if (!requireRecoverableLink(a)) return;
    try {
      location.assign(await recoverLink(a, version));
    } catch (error) {
      showToast(error.message || "Unable to open version");
    }
  }

  function syncUrl() {
    const params = new URLSearchParams();
    if (state.view !== DEFAULT_VIEW.id) params.set("view", state.view);
    if (currentView().layout === "media-grid" && state.lightboxId) params.set("item", state.lightboxId);
    const qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? "?" + qs : ""));
  }

  function setDrawer(open) {
    $rail.classList.toggle("open", open);
    $drawerBackdrop.classList.toggle("open", open);
    $mobileFab.setAttribute("aria-expanded", String(open));
    if (open) {
      const target = $rail.querySelector(".nav-item.active, .nav-item, .rail-close");
      target?.focus();
    }
  }

  function currentView() {
    return VIEWS.find((v) => v.id === state.view) || DEFAULT_VIEW;
  }

  function inCurrentView(a) {
    return currentView().match(a);
  }

  function getToken(key) {
    return state.tokens.find((t) => t.key === key) || null;
  }

  function isUncategorizedToken(tok) {
    if (!tok || tok.key !== "project") return false;
    if (tok.synthetic === true) return true;
    if (tok.synthetic === false) return false;
    return tok.value.toLowerCase() === "uncategorized";
  }

  function activeHost() {
    const tok = getToken("host");
    return tok ? tok.value.toLowerCase() : "";
  }

  function activeProject() {
    const tok = getToken("project");
    if (!tok) return "";
    if (isUncategorizedToken(tok)) return "__uncat__";
    return tok.value.toLowerCase();
  }

  function setFilterToken(key, value, synthetic) {
    state.tokens = state.tokens.filter((t) => t.key !== key);
    if (value) {
      const tok = { key, value: synthetic ? "Uncategorized" : value };
      if (key === "project" && typeof synthetic === "boolean") tok.synthetic = synthetic;
      state.tokens.push(tok);
    }
  }

  function toggleFilterToken(key, value, synthetic = false) {
    const current = key === "project" ? activeProject() : activeHost();
    const target = synthetic ? "__uncat__" : value.toLowerCase();
    setFilterToken(key, current === target ? "" : value, synthetic);
  }

  function buildHostOptions() {
    const curHost = activeHost();
    const hostTok = getToken("host");
    const hostMap = new Map();
    for (const a of state.artifacts) {
      if (!inCurrentView(a)) continue;
      const h = a.attributes.sourceHost;
      if (!h) continue;
      const key = h.toLowerCase();
      const prev = hostMap.get(key);
      if (prev) prev.count += 1;
      else hostMap.set(key, { key, label: h, count: 1 });
    }
    if (curHost && !hostMap.has(curHost)) {
      hostMap.set(curHost, { key: curHost, label: hostTok ? hostTok.value : curHost, count: 0 });
    }
    return [...hostMap.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }

  function buildProjectOptions() {
    const curHost = activeHost();
    const curProj = activeProject();
    const projTok = getToken("project");
    const scoped = state.artifacts.filter(
      (a) => inCurrentView(a) && (!curHost || (a.attributes.sourceHost || "").toLowerCase() === curHost)
    );
    const projMap = new Map();
    let uncatCount = 0;
    for (const a of scoped) {
      if (!a.project) { uncatCount++; continue; }
      const key = a.project.toLowerCase();
      const prev = projMap.get(key);
      if (prev) prev.count += 1;
      else projMap.set(key, { key, label: a.project, count: 1, synthetic: false });
    }
    if (curProj && curProj !== "__uncat__" && !projMap.has(curProj)) {
      let matched = 0;
      for (const a of scoped) {
        if ((a.project || "").toLowerCase() === curProj || (a.repoLabel || "").toLowerCase() === curProj) {
          matched += 1;
        }
      }
      projMap.set(curProj, {
        key: curProj,
        label: projTok ? projTok.value : curProj,
        count: matched,
        synthetic: false
      });
    }
    const named = [...projMap.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    if (uncatCount > 0 || curProj === "__uncat__") {
      return [{ key: "__uncat__", label: "Uncategorized", count: uncatCount, synthetic: true }, ...named];
    }
    return named;
  }

  function matchesTokensAndText(a, subTab = state.subTab) {
    const view = currentView();
    if (!view.match(a)) return false;
    const tab = view.subTabs?.find((t) => t.id === subTab);
    if (tab && !tab.match(a)) return false;

    for (const tok of state.tokens) {
      const k = tok.key;
      const v = tok.value.toLowerCase();
      if (k === "project") {
        if (isUncategorizedToken(tok)) { if (a.project) return false; }
        else if ((a.project || "").toLowerCase() !== v && (a.repoLabel || "").toLowerCase() !== v) return false;
      } else if (k === "host") {
        if ((a.attributes.sourceHost || "").toLowerCase() !== v) return false;
      } else if (k === "agent") {
        const hi = harnessInfo(a.attributes.agent);
        const raw = (a.attributes.agent || "").toLowerCase();
        if (raw !== v && (!hi || hi.key !== v)) return false;
      } else if (k === "type") {
        if (!resolveTypeFilter(TYPE_FILTERS, v)?.kinds.includes(a.kind)) return false;
      } else if (k === "tag") {
        if (!matchesAllTags([v], a.tags)) return false;
      } else if (k === "posted") {
        if (!matchesPosted(a.createdAt, tok.value)) return false;
      }
    }

    const q = state.freeText.trim().toLowerCase();
    if (q) {
      const words = q
        .split(/\s+/)
        .filter((word) => !/^(project|host|type|tag|agent|posted):$/i.test(word));
      if (words.length) {
        const hay = [
          a.title,
          a.filename,
          a.project,
          a.repoLabel,
          a.attributes.sourceHost,
          a.attributes.gitBranch,
          a.attributes.agent,
          ...a.tags
        ].filter(Boolean).join(" ").toLowerCase();
        for (const word of words) {
          if (!hay.includes(word)) return false;
        }
      }
    }
    return true;
  }

  function filteredArtifacts() {
    return state.artifacts
      .filter((a) => matchesTokensAndText(a))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // Sidebar rendering
  function renderSidebar() {
    $viewsList.replaceChildren(
      ...VIEWS.map((v) =>
        el(
          "button",
          {
            type: "button",
            class: "nav-item" + (state.view === v.id ? " active" : ""),
            "aria-current": state.view === v.id ? "page" : null,
            onclick: () => {
              state.view = v.id;
              state.subTab = "all";
              syncUrl();
              setDrawer(false);
              renderAll();
            }
          },
          ICONS[v.icon](),
          el("span", { class: "nav-label", text: v.label }),
          el("span", { class: "nav-count", text: String(state.artifacts.filter((a) => v.match(a)).length) })
        )
      )
    );

    const curHost = activeHost();
    const curProj = activeProject();
    const hosts = buildHostOptions();
    $clearHostBtn.hidden = !curHost;

    $hostsList.replaceChildren(
      ...hosts.map((opt) =>
        el(
          "button",
          {
            type: "button",
            class: "nav-item" + (curHost === opt.key ? " active" : ""),
            onclick: () => {
              toggleFilterToken("host", opt.label);
              setDrawer(false);
              renderAll();
            }
          },
          ICONS.host(),
          el("span", { class: "nav-label", text: opt.label }),
          el("span", { class: "nav-count", text: String(opt.count) })
        )
      )
    );

    const q = state.projSearch.trim().toLowerCase();
    const projOpts = buildProjectOptions().filter(
      (opt) => !q || opt.label.toLowerCase().includes(q)
    );

    $clearProjBtn.hidden = !curProj;

    $projectsList.replaceChildren(
      ...projOpts.map((opt) =>
        el(
          "button",
          {
            type: "button",
            class:
              "nav-item" +
              (opt.synthetic ? " proj-uncat" : "") +
              (curProj === opt.key ? " active" : ""),
            title: opt.synthetic ? null : opt.label,
            onclick: () => {
              toggleFilterToken("project", opt.synthetic ? "__uncat__" : opt.label, opt.synthetic);
              setDrawer(false);
              renderAll();
            }
          },
          el("span", { class: "proj-dot" }),
          el("span", { class: "nav-label", text: opt.label }),
          el("span", { class: "nav-count", text: String(opt.count) })
        )
      )
    );
  }

  // Search tokens & autocomplete
  function renderTokenChips() {
    $tokenChips.replaceChildren(
      ...state.tokens.map((tok, idx) =>
        el(
          "span",
          { class: "token-chip" },
          el("span", { class: "token-key", text: tok.key + ":" }),
          el("span", { class: "token-val", text: tok.value }),
          el(
            "button",
            {
              type: "button",
              class: "token-rm",
              "aria-label": "Remove " + tok.key + ":" + tok.value,
              onclick: (e) => {
                e.stopPropagation();
                state.tokens.splice(idx, 1);
                renderAll();
                $searchInput.focus();
              }
            },
            ICONS.x()
          )
        )
      )
    );
    $searchClear.classList.toggle("visible", state.tokens.length > 0 || state.freeText.length > 0);
  }

  function isRepeatableToken(key) {
    return key === "posted" || key === "tag";
  }

  function addToken(key, value, synthetic) {
    const k = key.toLowerCase();
    const v = k === "tag" ? value.trim().toLowerCase() : value.trim();
    if (!v) return;
    if (k === "type") {
      const filter = resolveTypeFilter(TYPE_FILTERS, v);
      if (filter && !currentView().keepsTypeFilters) {
        state.view = filter.view;
        state.subTab = filter.subTab || "all";
      }
    }
    state.tokens = state.tokens.filter((t) =>
      t.key !== k || (isRepeatableToken(k) && t.value.toLowerCase() !== v.toLowerCase())
    );
    const tok = { key: k, value: v };
    if (k === "project" && typeof synthetic === "boolean") tok.synthetic = synthetic;
    state.tokens.push(tok);
    $searchInput.value = "";
    state.freeText = "";
    closeAc();
    syncUrl();
    renderAll();
  }

  function buildSuggestions(raw) {
    const text = raw.trimStart();
    const colonIdx = text.indexOf(":");
    const prefixes = [
      { key: "project:", desc: "Filter by project or repo" },
      { key: "host:", desc: "Filter by source machine" },
      { key: "type:", desc: "Format", sample: "docs, html, pdf, media, image, video, audio, files" },
      { key: "tag:", desc: "Filter by tag; repeat to require several" },
      { key: "agent:", desc: "Filter by publishing harness", sample: "claude-code, codex, antigravity, grok, amp, opencode" },
      { key: "posted:", desc: "Date or range (DD-MM-YY)", sample: "04-12-26, >=01-12-26" }
    ];

    if (colonIdx === -1) {
      const low = text.toLowerCase();
      const matched = prefixes.filter((p) => !low || p.key.startsWith(low));
      if (!matched.length) return { header: "", items: [] };
      return {
        header: "Search prefixes",
        items: matched.map((p) => ({
          kind: "prefix",
          prefix: p.key,
          label: p.desc,
          hint: p.sample,
          apply: () => completePrefix(p.key)
        }))
      };
    }

    const pKey = text.slice(0, colonIdx).toLowerCase();
    const pVal = text.slice(colonIdx + 1).trim();
    const lowVal = pVal.toLowerCase();

    if (pKey === "project" || pKey === "p") {
      const list = buildProjectOptions()
        .filter((opt) => !lowVal || opt.label.toLowerCase().includes(lowVal))
        .slice(0, 12);
      return {
        header: "project:",
        items: list.map((opt) => ({
          kind: "value",
          prefix: "project:",
          label: opt.label,
          count: opt.count,
          apply: () => addToken("project", opt.label, opt.synthetic)
        }))
      };
    }

    if (pKey === "host" || pKey === "h") {
      const list = buildHostOptions()
        .filter((opt) => !lowVal || opt.label.toLowerCase().includes(lowVal));
      return {
        header: "host:",
        items: list.map((opt) => ({
          kind: "value",
          prefix: "host:",
          label: opt.label,
          count: opt.count,
          apply: () => addToken("host", opt.label)
        }))
      };
    }

    if (pKey === "type" || pKey === "t") {
      const list = TYPE_FILTERS.filter((f) => !lowVal || f.name.includes(lowVal));
      return {
        header: "type:",
        items: list.map((f) => ({
          kind: "value",
          prefix: "type:",
          label: f.name,
          hint: f.description,
          count: state.artifacts.filter((a) => f.kinds.includes(a.kind)).length,
          apply: () => addToken("type", f.name)
        }))
      };
    }

    if (pKey === "tag") {
      const selected = new Set(state.tokens.filter((t) => t.key === "tag").map((t) => t.value.toLowerCase()));
      const list = suggestTags(countTags(state.artifacts.filter(inCurrentView)), lowVal, [...selected], 12);
      return {
        header: "tag:",
        items: list.map(({ tag, count }) => ({
          kind: "value",
          prefix: "tag:",
          label: tag,
          count,
          apply: () => addToken("tag", tag)
        }))
      };
    }

    if (pKey === "agent" || pKey === "a") {
      const counts = new Map();
      for (const a of state.artifacts) {
        const hi = harnessInfo(a.attributes.agent);
        if (!hi) continue;
        counts.set(hi.key, { ...hi, count: (counts.get(hi.key)?.count || 0) + 1 });
      }
      const list = [...counts.entries()]
        .filter(([k, info]) => !lowVal || k.includes(lowVal) || info.label.toLowerCase().includes(lowVal))
        .sort((a, b) => b[1].count - a[1].count);
      return {
        header: "agent:",
        items: list.map(([k, info]) => ({
          kind: "value",
          prefix: "agent:",
          label: k,
          icon: info.iconPath,
          count: info.count,
          apply: () => addToken("agent", k)
        }))
      };
    }

    if (pKey === "posted") {
      const opMatch = /^(>=|<=|>|<)?(.*)$/.exec(pVal);
      const op = opMatch?.[1] || "";
      const rest = (opMatch?.[2] || "").trim();

      const dateCounts = new Map();
      for (const a of state.artifacts) {
        const dStr = formatDDMMYY(a.createdAt);
        if (!dStr) continue;
        dateCounts.set(dStr, (dateCounts.get(dStr) || 0) + 1);
      }

      const items = [];
      if (!op && !rest) {
        for (const [operator, label] of [[">=", "On or after"], ["<=", "On or before"], [">", "After"], ["<", "Before"]]) {
          const prefix = "posted:" + operator;
          items.push({ kind: "prefix", prefix, label: label + " DD-MM-YY", apply: () => completePrefix(prefix) });
        }
      }

      const recentDates = [...dateCounts.entries()]
        .filter(([dStr]) => !rest || dStr.startsWith(rest) || dStr.includes(rest))
        .slice(0, 8);

      for (const [dStr, count] of recentDates) {
        items.push({
          kind: "value",
          prefix: "posted:" + op,
          label: dStr,
          count,
          apply: () => addToken("posted", op + dStr)
        });
      }

      if (parsePostedExpr(pVal) && !items.some((x) => x.prefix + x.label === "posted:" + pVal)) {
        items.unshift({
          kind: "value",
          prefix: "posted:",
          label: pVal,
          hint: "Apply date filter",
          apply: () => addToken("posted", pVal)
        });
      }

      return { header: "posted:DD-MM-YY (supports >, >=, <, <=)", items };
    }

    return { header: "", items: [] };
  }

  function completePrefix(prefix) {
    $searchInput.value = prefix;
    $searchInput.focus();
    openAc();
  }

  function openAc() {
    const input = $searchInput.value.trim().toLowerCase();
    const { header, items } = buildSuggestions($searchInput.value);
    state.acItems = items;
    state.acIndex = Math.max(0, items.findIndex((item) =>
      item.kind === "value" && (item.prefix + item.label).toLowerCase() === input
    ));
    if (!items.length) {
      closeAc();
      return;
    }
    state.acOpen = true;
    renderAc(header);
  }

  function renderAc(header) {
    $searchInput.setAttribute("aria-expanded", "true");
    $searchInput.setAttribute("aria-activedescendant", "acOption" + state.acIndex);
    $acMenu.replaceChildren();
    $acMenu.appendChild(
      el(
        "div",
        { class: "ac-head" },
        el("span", { text: header || "Suggestions" }),
        el("span", { text: "Tab / Enter to apply" })
      )
    );
    state.acItems.forEach((item, idx) => {
      const row = el(
        "button",
        {
          type: "button",
          class: "ac-row" + (idx === state.acIndex ? " active" : ""),
          id: "acOption" + idx,
          role: "option",
          tabindex: "-1",
          "aria-selected": String(idx === state.acIndex),
          onmousedown: (e) => e.preventDefault(),
          onclick: item.apply
        },
        item.icon ? el("img", { class: "ac-icon", src: item.icon, alt: "" }) : null,
        el("span", { class: "ac-prefix", text: item.prefix }),
        el("span", { class: "ac-val", text: item.label }),
        item.hint ? el("span", { class: "ac-desc", text: item.hint }) : null,
        item.count !== undefined ? el("span", { class: "ac-count", text: String(item.count) }) : null
      );
      $acMenu.appendChild(row);
    });
    $acMenu.classList.add("open");
  }

  function closeAc() {
    state.acOpen = false;
    state.acItems = [];
    $searchInput.setAttribute("aria-expanded", "false");
    $searchInput.removeAttribute("aria-activedescendant");
    $acMenu.classList.remove("open");
  }

  // Row actions
  async function mutateArtifact(a, suffix, method, failureMessage, body) {
    const headers = { "X-PageBin-Dashboard": "1" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return requestJson(artifactPath(a.id, suffix), failureMessage, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }

  async function runMutation(action) {
    if (mutationPending) return;
    mutationPending = true;
    try {
      await action();
    } catch (error) {
      showToast(error.message || "Unable to update artifact");
    } finally {
      mutationPending = false;
    }
  }

  async function handleReissue(a) {
    const data = await mutateArtifact(a, "/reissue", "POST", "Unable to reissue link");
    a.linkRecoverable = true;
    a.revision = data.revision;
    a.updatedAt = data.updatedAt ?? new Date().toISOString();
    renderAll();
    await copyAndToast(data.url, "Link reissued and copied", "Link reissued. Unable to copy link.");
  }

  async function refreshAfterMutation(message) {
    try {
      await loadArtifacts();
      showToast(message);
    } catch {
      renderAll();
      showToast(message + ". Unable to refresh artifacts.");
    }
  }

  async function handleRollback(a, version) {
    const data = await mutateArtifact(a, "/rollback", "POST", "Unable to restore version", { version });
    Object.assign(a, normalizeArtifact({
      ...a,
      ...data,
      versions: a.versions.map((v) => ({ ...v, current: v.version === version }))
    }));
    await refreshAfterMutation("Restored v" + version + " as Latest");
  }

  async function handleDelete(a) {
    await mutateArtifact(a, "", "DELETE", "Unable to delete artifact");
    state.artifacts = state.artifacts.filter((artifact) => artifact.id !== a.id);
    state.openVersions.delete(a.id);
    artifactsEtag = null;
    pruneMediaCardCache();
    renderAll();
    showToast("Artifact deleted");
  }

  async function handleReviewMode(a, target, reissue) {
    const payload = target === "off"
      ? { review: false }
      : { review: true, reviewMode: target, ...(reissue ? { reissue: true } : {}) };
    const { url, ...updated } = await mutateArtifact(a, '/review', "PATCH", "Unable to update review mode", payload);
    Object.assign(a, normalizeArtifact({ ...a, ...updated, linkRecoverable: Boolean(url) || a.linkRecoverable }));
    let message = { shared: "Shared comments enabled", owner: "Owner review enabled", off: "Review turned off" }[target];
    if (url) {
      const copied = await copyText(url);
      message += copied ? ". Link reissued and copied" : ". Link reissued. Unable to copy link";
    }
    await refreshAfterMutation(message);
  }

  async function handleVisibility(a, target) {
    const payload = target === "owner"
      ? { visibility: "owner" }
      : target === "timed"
        ? { visibility: "link", shareTtlSeconds: SHARE_TTL_SECONDS }
        : { visibility: "link" };
    const { url, ...updated } = await mutateArtifact(a, "/visibility", "PATCH", "Unable to update visibility", payload);
    Object.assign(a, normalizeArtifact({ ...a, ...updated, linkRecoverable: Boolean(url) || a.linkRecoverable }));
    const message = {
      owner: url ? "Owner only. The previous link no longer works" : "Owner only",
      timed: "Anyone with the link for 7 days",
      link: "Anyone with the link"
    }[target];
    await refreshAfterMutation(message);
  }

  async function handleArchive(a, archived) {
    const { url, ...updated } = await mutateArtifact(a, "/archive", "PATCH", archived ? "Unable to archive artifact" : "Unable to unarchive artifact", { archived });
    Object.assign(a, normalizeArtifact({ ...a, ...updated, linkRecoverable: Boolean(url) || a.linkRecoverable }));
    const message = archived
      ? (url ? "Archived. The previous link no longer works" : "Archived")
      : "Unarchived. It stays owner only";
    await refreshAfterMutation(message);
  }

  function currentVisibilityChoice(a) {
    if (isOwnerOnly(a)) return "owner";
    return a.shareExpiresAt ? "timed" : "link";
  }

  function closeRowMenu() {
    if (activeRowMenu) $rowMenu.hidePopover();
  }

  $rowMenu.addEventListener("beforetoggle", (event) => {
    if (event.newState === "closed" && activeRowMenu) {
      activeRowMenu.trigger.setAttribute("aria-expanded", "false");
      activeRowMenu = null;
    }
  });

  function currentReviewChoice(a) {
    if (!a.review) return "off";
    return a.reviewMode === "shared" ? "shared" : "owner";
  }

  function syncRowMenuState(a) {
    const isDoc = a.kind === "document";
    $rowMenuReviewGroup.hidden = !isDoc;
    const mode = currentReviewChoice(a);
    const strict = a.sandbox === "strict";

    $rowMenuOwner.querySelector(".menu-label").textContent = "Owner review";
    $rowMenuOwner.classList.remove("confirming-mode");
    $rowMenuOwner.classList.toggle("active", isDoc && mode === "owner");
    $rowMenuOwner.setAttribute("aria-checked", String(isDoc && mode === "owner"));
    $rowMenuOwner.disabled = false;
    $rowMenuOwner.title = isDoc && mode === "shared"
      ? "Switching to owner review reissues the link so previous shared reviewers lose access"
      : "Only authenticated owner can leave comments";

    $rowMenuShared.classList.toggle("active", isDoc && mode === "shared");
    $rowMenuShared.setAttribute("aria-checked", String(isDoc && mode === "shared"));
    $rowMenuShared.disabled = strict;
    $rowMenuShared.title = strict
      ? "Unavailable on strict-sandbox artifacts"
      : "Named reviewers with the link can comment and reply";

    $rowMenuOff.classList.toggle("active", isDoc && mode === "off");
    $rowMenuOff.setAttribute("aria-checked", String(isDoc && mode === "off"));
    $rowMenuOff.disabled = false;
    $rowMenuOff.title = "Disable comments on this document";

    const visibility = currentVisibilityChoice(a);
    for (const [btn, choice] of [[$rowMenuLink, "link"], [$rowMenuLinkTimed, "timed"], [$rowMenuOwnerOnly, "owner"]]) {
      btn.classList.toggle("active", visibility === choice);
      btn.setAttribute("aria-checked", String(visibility === choice));
      btn.disabled = a.archived && choice !== "owner";
    }
    $rowMenuOwnerOnly.querySelector(".menu-label").textContent = "Owner only";
    $rowMenuOwnerOnly.classList.remove("confirming-mode");
    $rowMenuLink.title = a.archived ? "Unarchive to share by link" : "Anyone with the link can open it";
    $rowMenuLinkTimed.title = a.archived
      ? "Unarchive to share by link"
      : "Anyone with the link can open it for 7 days, then only you";
    $rowMenuOwnerOnly.title = a.visibility === "link"
      ? "Reissues the link so current link holders lose access"
      : "Only you can open it, after signing in";

    $rowMenuArchive.textContent = a.archived ? "Unarchive" : "Archive";
    $rowMenuArchive.classList.remove("confirming-mode");
    $rowMenuArchive.title = a.archived
      ? "Return it to its view; it stays owner only"
      : a.visibility === "link"
        ? "Hide it from the main views and revoke the link"
        : "Hide it from the main views";
    $rowMenuArchive.disabled = false;

    $rowMenuDelete.textContent = "Delete";
    $rowMenuDelete.classList.remove("confirming");
    $rowMenuTags.disabled = false;
    $rowMenuReissue.disabled = false;
    $rowMenuDelete.disabled = false;
  }

  function positionRowMenu(trigger) {
    const anchor = trigger.getBoundingClientRect();
    const menuWidth = $rowMenu.offsetWidth;
    const menuHeight = $rowMenu.offsetHeight;
    const edge = 8;
    const gap = 4;
    const below = anchor.bottom + gap;
    const top = below + menuHeight <= window.innerHeight - edge
      ? below
      : Math.max(edge, anchor.top - gap - menuHeight);
    const left = Math.max(edge, Math.min(
      anchor.right - menuWidth,
      document.documentElement.clientWidth - menuWidth - edge
    ));
    $rowMenu.style.top = top + "px";
    $rowMenu.style.left = left + "px";
  }

  function toggleRowMenu(a, trigger) {
    if (mutationPending) return;
    const alreadyOpen = activeRowMenu?.trigger === trigger;
    closeRowMenu();
    if (alreadyOpen) return;

    activeRowMenu = {
      artifact: a,
      trigger,
      confirmDelete: false,
      confirmOwnerReissue: false,
      confirmOwnerOnly: false,
      confirmArchive: false
    };
    syncRowMenuState(a);
    trigger.setAttribute("aria-expanded", "true");
    $rowMenu.showPopover({ source: trigger });
    positionRowMenu(trigger);
  }

  function rowMenuMatchesLightbox(menu) {
    return menu.trigger !== $lbMoreBtn || menu.artifact.id === state.lightboxId;
  }

  async function runRowAction(action) {
    const menu = activeRowMenu;
    if (!menu || mutationPending) return;
    if (!rowMenuMatchesLightbox(menu)) {
      closeRowMenu();
      return;
    }
    $rowMenu.classList.add("busy");
    for (const btn of $rowMenuButtons) btn.disabled = true;
    try {
      await runMutation(() => action(menu.artifact));
    } finally {
      $rowMenu.classList.remove("busy");
      if (activeRowMenu === menu) closeRowMenu();
      if (state.lightboxId && !filteredArtifacts().some((a) => a.id === state.lightboxId)) {
        closeLightbox();
      }
    }
  }

  function selectReviewMode(target) {
    if (!activeRowMenu) return;
    const a = activeRowMenu.artifact;
    const current = currentReviewChoice(a);
    if (current === target) {
      closeRowMenu();
      return;
    }
    if (current === "shared" && target === "owner") {
      if (!activeRowMenu.confirmOwnerReissue) {
        activeRowMenu.confirmOwnerReissue = true;
        $rowMenuOwner.querySelector(".menu-label").textContent = "Switch & reissue link";
        $rowMenuOwner.classList.add("confirming-mode");
        positionRowMenu(activeRowMenu.trigger);
        return;
      }
      runRowAction((art) => handleReviewMode(art, "owner", true));
      return;
    }
    runRowAction((art) => handleReviewMode(art, target, false));
  }

  function selectVisibility(target) {
    if (!activeRowMenu) return;
    const a = activeRowMenu.artifact;
    if (currentVisibilityChoice(a) === target && target !== "timed") {
      closeRowMenu();
      return;
    }
    if (target === "owner" && a.visibility === "link" && !activeRowMenu.confirmOwnerOnly) {
      activeRowMenu.confirmOwnerOnly = true;
      $rowMenuOwnerOnly.querySelector(".menu-label").textContent = "Switch & revoke link";
      $rowMenuOwnerOnly.classList.add("confirming-mode");
      positionRowMenu(activeRowMenu.trigger);
      return;
    }
    runRowAction((art) => handleVisibility(art, target));
  }

  $rowMenuLink.addEventListener("click", () => selectVisibility("link"));
  $rowMenuLinkTimed.addEventListener("click", () => selectVisibility("timed"));
  $rowMenuOwnerOnly.addEventListener("click", () => selectVisibility("owner"));
  $rowMenuArchive.addEventListener("click", () => {
    if (!activeRowMenu) return;
    const a = activeRowMenu.artifact;
    if (a.archived) {
      runRowAction((art) => handleArchive(art, false));
      return;
    }
    if (a.visibility === "link" && !activeRowMenu.confirmArchive) {
      activeRowMenu.confirmArchive = true;
      $rowMenuArchive.textContent = "Archive & revoke link";
      $rowMenuArchive.classList.add("confirming-mode");
      return;
    }
    runRowAction((art) => handleArchive(art, true));
  });
  $rowMenuOwner.addEventListener("click", () => selectReviewMode("owner"));
  $rowMenuShared.addEventListener("click", () => selectReviewMode("shared"));
  $rowMenuOff.addEventListener("click", () => selectReviewMode("off"));
  $rowMenuTags.addEventListener("click", () => {
    const menu = activeRowMenu;
    if (!menu || mutationPending) return;
    closeRowMenu();
    if (!rowMenuMatchesLightbox(menu)) return;
    openTagModal(menu.artifact, menu.trigger);
  });
  $rowMenuReissue.addEventListener("click", () => runRowAction(handleReissue));
  $rowMenuDelete.addEventListener("click", () => {
    if (!activeRowMenu) return;
    if (activeRowMenu.confirmDelete) {
      runRowAction(handleDelete);
      return;
    }
    activeRowMenu.confirmDelete = true;
    $rowMenuDelete.textContent = "Confirm delete";
    $rowMenuDelete.classList.add("confirming");
  });
  document.addEventListener("scroll", closeRowMenu, { capture: true, passive: true });
  window.addEventListener("resize", closeRowMenu);

  // Tag editor
  const tagEditor = { open: false, artifact: null, initialTags: [], tags: [], trigger: null, saving: false };

  function setTagModalError(message) {
    $tagModalError.textContent = message;
    $tagModalError.hidden = !message;
    if (message) $tagModalError.scrollIntoView?.({ block: "nearest" });
  }

  // Mirrors shared/tags.ts so mistakes show before saving; the Worker stays authoritative.
  function checkTag(raw) {
    const tag = raw.trim().toLowerCase();
    if (tag.length > TAG_RULES.maxLength) {
      return { error: 'Tag "' + tag + '" is longer than ' + TAG_RULES.maxLength + " characters." };
    }
    if (!TAG_REGEX.test(tag)) {
      return { error: 'Tag "' + tag + '" may contain only a-z, 0-9, "-" and "_", and must start with a letter or digit.' };
    }
    return { tag };
  }

  function addEditorTags(raw) {
    for (const part of raw.split(",")) {
      if (!part.trim()) continue;
      const checked = checkTag(part);
      if (checked.error) {
        setTagModalError(checked.error);
        return false;
      }
      if (tagEditor.tags.includes(checked.tag)) continue;
      if (tagEditor.tags.length >= TAG_RULES.maxTags) {
        setTagModalError("An artifact can have at most " + TAG_RULES.maxTags + " tags.");
        return false;
      }
      tagEditor.tags.push(checked.tag);
    }
    setTagModalError("");
    return true;
  }

  function commitTagInput() {
    if (!addEditorTags($tagInput.value)) return false;
    $tagInput.value = "";
    renderTagEditor();
    return true;
  }

  function renderTagEditor() {
    $tagChipList.replaceChildren(
      ...tagEditor.tags.map((tag) =>
        el(
          "span",
          { class: "token-chip" },
          el("span", { class: "token-val", text: tag }),
          el(
            "button",
            {
              type: "button",
              class: "token-rm",
              "aria-label": "Remove tag " + tag,
              onclick: (e) => {
                e.stopPropagation();
                tagEditor.tags = tagEditor.tags.filter((t) => t !== tag);
                renderTagEditor();
                $tagInput.focus();
              }
            },
            ICONS.x()
          )
        )
      )
    );
    const query = $tagInput.value.trim().toLowerCase();
    const suggestions = suggestTags(countTags(state.artifacts), query, tagEditor.tags, 12);
    $tagSuggestList.replaceChildren(
      ...suggestions.map(({ tag, count }) =>
        el(
          "button",
          {
            type: "button",
            class: "tag-chip",
            onclick: () => {
              $tagInput.value = "";
              addEditorTags(tag);
              renderTagEditor();
              $tagInput.focus();
            }
          },
          el("span", { text: tag }),
          el("span", { class: "tag-suggest-count", text: String(count) })
        )
      )
    );
    $tagSuggestWrap.hidden = suggestions.length === 0;
    $tagSave.disabled = tagEditor.saving;
    $tagSave.textContent = tagEditor.saving ? "Saving…" : "Save";
  }

  function openTagModal(a, trigger) {
    if (state.sessionExpired) return;
    tagEditor.open = true;
    tagEditor.artifact = a;
    tagEditor.initialTags = [...a.tags];
    tagEditor.tags = [...a.tags];
    tagEditor.trigger = trigger || document.activeElement;
    tagEditor.saving = false;
    $tagModalTarget.textContent = a.title;
    $tagModalTarget.title = a.title;
    $tagInput.value = "";
    setTagModalError("");
    $tagModal.hidden = false;
    renderTagEditor();
    $tagInput.focus();
  }

  function closeTagModal() {
    if (!tagEditor.open) return;
    tagEditor.open = false;
    tagEditor.artifact = null;
    $tagModal.hidden = true;
    const trigger = tagEditor.trigger;
    tagEditor.trigger = null;
    if (!state.sessionExpired && trigger?.isConnected) trigger.focus();
  }

  async function saveTags() {
    const a = tagEditor.artifact;
    if (!a || tagEditor.saving || mutationPending) return;
    if ($tagInput.value.trim() && !commitTagInput()) return;
    const delta = tagEditDelta(tagEditor.initialTags, tagEditor.tags);
    if (delta.addTags.length === 0 && delta.removeTags.length === 0) {
      closeTagModal();
      return;
    }
    tagEditor.saving = true;
    mutationPending = true;
    renderTagEditor();
    try {
      const { url, ...updated } = await mutateArtifact(a, "/tags", "PATCH", "Unable to update tags", delta);
      Object.assign(a, normalizeArtifact({ ...a, ...updated }));
      tagEditor.saving = false;
      closeTagModal();
      await refreshAfterMutation("Tags updated");
    } catch (error) {
      if (tagEditor.open) {
        setTagModalError(
          error.status === 409
            ? "This artifact kept changing while saving. Your edits are still here; press Save to try again."
            : error.message || "Unable to update tags"
        );
      }
    } finally {
      mutationPending = false;
      tagEditor.saving = false;
      if (tagEditor.open) renderTagEditor();
    }
  }

  $tagInput.addEventListener("input", () => {
    setTagModalError("");
    renderTagEditor();
  });
  $tagInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if ($tagInput.value.trim()) commitTagInput();
      else saveTags();
    } else if (e.key === ",") {
      e.preventDefault();
      commitTagInput();
    } else if (e.key === "Backspace" && $tagInput.value === "" && tagEditor.tags.length > 0) {
      tagEditor.tags.pop();
      renderTagEditor();
    }
  });
  $tagEditBox.addEventListener("click", () => $tagInput.focus());
  $tagSave.addEventListener("click", saveTags);
  document.getElementById("tagCancel").addEventListener("click", closeTagModal);
  document.getElementById("tagModalClose").addEventListener("click", closeTagModal);
  $tagModal.addEventListener("click", (e) => {
    if (e.target === $tagModal) closeTagModal();
  });

  function rowTime(a, layout) {
    return el("time", {
      class: "row-when " + layout + "-row-meta",
      datetime: a.updatedAt,
      title: "Posted " + formatDDMMYY(a.createdAt),
      text: relTime(a.updatedAt)
    });
  }

  function rowProject(a) {
    if (!a.project || a.project === "Uncategorized") return null;
    return el(
      "button",
      {
        type: "button",
        class: "meta-btn",
        title: a.repoLabel || "Filter by project",
        onclick: () => {
          toggleFilterToken("project", a.project, false);
          renderAll();
        }
      },
      el("span", { class: "meta-label", text: a.project })
    );
  }

  const ROW_TAG_LIMIT = 3;

  function activeTags() {
    return new Set(state.tokens.filter((t) => t.key === "tag").map((t) => t.value.toLowerCase()));
  }

  function toggleTagToken(tag) {
    const before = state.tokens.length;
    state.tokens = state.tokens.filter((t) => t.key !== "tag" || t.value.toLowerCase() !== tag);
    if (state.tokens.length === before) state.tokens.push({ key: "tag", value: tag });
    renderAll();
  }

  function rowTags(a, layout) {
    if (!a.tags.length) return null;
    const active = activeTags();
    const shown = a.tags.slice(0, ROW_TAG_LIMIT);
    const hidden = a.tags.slice(ROW_TAG_LIMIT);
    return el(
      "span",
      { class: "row-tags " + layout + "-row-meta" },
      ...shown.map((tag) =>
        el("button", {
          type: "button",
          class: "tag-chip" + (active.has(tag) ? " active" : ""),
          title: active.has(tag) ? "Remove tag:" + tag + " filter" : "Filter by tag:" + tag,
          "aria-pressed": String(active.has(tag)),
          text: tag,
          onclick: () => toggleTagToken(tag)
        })
      ),
      hidden.length ? el("span", { class: "tag-more", title: hidden.join(", "), text: "+" + hidden.length }) : null
    );
  }

  function rowControls(a) {
    const more = el(
      "button",
      {
        type: "button",
        class: "ico-btn",
        title: "More actions",
        "aria-label": "More actions",
        "aria-expanded": "false",
        "aria-controls": "rowMenu",
        popovertarget: "rowMenu",
        onclick: (event) => {
          event.preventDefault();
          toggleRowMenu(a, more);
        }
      },
      ICONS.more()
    );
    return el(
      "div",
      { class: "row-controls" },
      rowTime(a, "desktop"),
      el(
        "button",
        {
          type: "button",
          class: "ico-btn",
          title: "Copy link",
          "aria-label": "Copy link",
          onclick: () => copyArtifactLink(a)
        },
        ICONS.link()
      ),
      more
    );
  }

  function buildVersionDrawer(a) {
    const sortedV = [...a.versions].sort((x, y) => y.version - x.version);
    return el(
      "div",
      { class: "ver-drawer" },
      ...sortedV.map((v) =>
        el(
          "div",
          { class: "ver-row" },
          v.current
            ? viewerLink(a, { class: "ver-num", text: "v" + v.version })
            : el("button", {
                type: "button",
                class: "ver-num",
                text: "v" + v.version,
                onclick: () => openVersion(a, v.version)
              }),
          el("span", { class: "ver-when", text: relTime(v.createdAt) }),
          v.contentSha256 ? el("span", { class: "ver-sha", text: v.contentSha256.slice(0, 7) }) : null,
          v.current ? el("span", { class: "ver-latest", text: "Latest" }) : null,
          el("span", { class: "ver-spacer" }),
          !v.current
            ? el("button", {
                type: "button",
                class: "ver-restore",
                text: "Restore",
                onclick: () => runMutation(() => handleRollback(a, v.version))
              })
            : null,
          el(
            "button",
            {
              type: "button",
              class: "ico-btn",
              title: "Copy pinned link",
              "aria-label": "Copy v" + v.version + " pinned link",
              onclick: () => copyArtifactLink(a, v.version)
            },
            ICONS.link()
          )
        )
      )
    );
  }

  function buildDocRow(a) {
    const title = a.title || a.filename;
    const titleTooltip = a.filename && a.filename !== title ? title + " (" + a.filename + ")" : title;
    const { agent, gitBranch, sourceHost } = a.attributes;
    const harness = harnessInfo(agent);
    const live = isArtifactLive(a);
    const hasMulti = a.versions?.length > 1;
    let drawer = hasMulti && state.openVersions.has(a.id) ? buildVersionDrawer(a) : null;
    const version = hasMulti ? el("button", {
      type: "button",
      class: "ver-btn" + (drawer ? " open" : ""),
      text: "v" + a.version,
      title: "Show version history",
      "aria-expanded": String(Boolean(drawer)),
      onclick: () => {
        if (drawer) {
          state.openVersions.delete(a.id);
          drawer.remove();
          drawer = null;
        } else {
          state.openVersions.add(a.id);
          drawer = buildVersionDrawer(a);
          row.appendChild(drawer);
        }
        version.classList.toggle("open", Boolean(drawer));
        version.setAttribute("aria-expanded", String(Boolean(drawer)));
      }
    }) : null;
    const access = accessIndicator(a);
    const reviewable = a.kind === "document" && a.review === true;
    const isSharedReview = reviewable && a.reviewMode === "shared";
    const sharedMark = isSharedReview ? viewerLink(
      a,
      {
        class: "shared-stat",
        title: "Shared comments enabled",
        "aria-label": "Shared comments enabled"
      },
      ICONS.users()
    ) : null;
    const hasOpenComments = a.openCommentCount > 0;
    const commentLabel = (isSharedReview ? "Shared comments · " : "") + (hasOpenComments
      ? a.openCommentCount + " open, " + a.addressedCommentCount + " addressed"
      : a.commentCount > 0 ? a.commentCount + " addressed comments" : "Comments enabled (0)");
    const comments = reviewable ? viewerLink(
      a,
      {
        class: "comment-stat" + (hasOpenComments ? " has-open" : ""),
        title: commentLabel,
        "aria-label": commentLabel
      },
      ICONS.review(),
      el("span", { text: String(hasOpenComments ? a.openCommentCount : a.commentCount) })
    ) : null;
    const row = el(
      "article",
      { class: "doc-row" },
      el(
        "div",
        { class: "row-layout" },
        el(
          "span",
          { class: "row-icon doc-icon" },
          harnessBadgeEl(harness),
          live ? el("span", {
            class: "live-dot",
            title: "Live watch active — updates automatically when the file changes",
            "aria-label": "Live watch active"
          }) : null
        ),
        el(
          "div",
          { class: "row-title-line" },
          viewerLink(a, { class: "row-title", text: title, title: titleTooltip }),
          a.kind === "pdf" ? el("span", { class: "row-format", title: "PDF document", text: "PDF" }) : null,
          rowTags(a, "desktop")
        ),
        el(
          "div",
          { class: "row-meta" },
          rowProject(a),
          gitBranch ? el(
            "span",
            { class: "meta-item desktop-row-meta", title: "Git branch: " + gitBranch },
            ICONS.branch(),
            el("span", { class: "meta-label", text: gitBranch })
          ) : null,
          sourceHost ? el(
            "button",
            {
              type: "button",
              class: "meta-btn desktop-row-meta",
              title: "Filter by host",
              onclick: () => {
                toggleFilterToken("host", sourceHost);
                renderAll();
              }
            },
            ICONS.host(),
            el("span", { class: "meta-label", text: sourceHost })
          ) : null,
          rowTags(a, "mobile"),
          rowTime(a, "mobile")
        ),
        el(
          "div",
          { class: "row-tools" },
          access || sharedMark || comments || version ? el("div", { class: "row-status" }, access, sharedMark, comments, version) : null,
          rowControls(a)
        )
      ),
      drawer
    );
    return row;
  }

  function fileIcon(filename) {
    const extension = filename.match(/\.([^./\\]+)$/)?.[1].toLowerCase();
    const type = FILE_ICONS.find(({ extensions }) => extensions.includes(extension));
    const tile = el(
      "span",
      { class: "row-icon file-icon", "aria-hidden": "true" },
      type ? type.icon() : extension ? extension.slice(0, 3).toUpperCase() : ICONS.file()
    );
    if (type) tile.style.color = type.color;
    return tile;
  }

  function buildFileRow(a) {
    const filename = a.filename || a.title;
    const { agent, sourceHost } = a.attributes;
    return el(
      "article",
      { class: "doc-row file-row" },
      el(
        "div",
        { class: "row-layout" },
        fileIcon(filename),
        el("div", { class: "row-title-line" },
          viewerLink(a, { class: "row-title", text: filename, title: filename }),
          rowTags(a, "desktop")
        ),
        el(
          "div",
          { class: "row-meta" },
          el("span", { class: "meta-item", text: formatBytes(a.size) }),
          rowProject(a),
          sourceHost ? el(
            "span",
            { class: "meta-item desktop-row-meta" },
            ICONS.host(),
            el("span", { class: "meta-label", text: sourceHost })
          ) : null,
          rowTags(a, "mobile"),
          rowTime(a, "mobile"),
          harnessBadgeEl(harnessInfo(agent))
        ),
        el("div", { class: "row-tools" }, accessIndicator(a), rowControls(a))
      )
    );
  }

  function renderSubTabs() {
    const view = currentView();
    if (!view.subTabs) {
      $mediaTabs.hidden = true;
      return;
    }
    $mediaTabs.hidden = false;
    $mediaTabs.setAttribute("aria-label", view.label + " filter");
    const base = state.artifacts.filter((a) => matchesTokensAndText(a, "all"));
    $mediaTabs.replaceChildren(
      ...view.subTabs.map((t) =>
        el(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(state.subTab === t.id),
            class: "media-tab" + (state.subTab === t.id ? " active" : ""),
            onclick: () => {
              state.subTab = t.id;
              renderList();
              renderSubTabs();
            }
          },
          t.label,
          el("span", { class: "n", text: String(base.filter((a) => t.match(a)).length) })
        )
      )
    );
  }

  function renderMobileFilters() {
    $mobileFabDot.hidden = !(activeHost() || activeProject());
  }

  const THUMB_MAX_WIDTH = 640;
  const THUMB_MAX_HEIGHT = 480;
  const THUMB_MIN_IMAGE_BYTES = 48 * 1024;
  const THUMB_MAX_UPLOAD_BYTES = 256 * 1024;
  const MAX_VIDEO_PROBES = 2;
  const MAX_THUMB_UPLOADS = 2;
  const VIDEO_PROBE_TIMEOUT_MS = 12000;
  const EAGER_MEDIA_COUNT = 8;
  const HIGH_PRIORITY_MEDIA_COUNT = 4;

  const mediaCardCache = new Map();
  const uploadedThumbKeys = new Set();
  const thumbUploadQueue = [];
  let activeThumbUploads = 0;

  const visibleVideoKeys = new Set();
  const videoProbeQueue = [];
  const videoProbeQueuedKeys = new Set();
  const videoProbeDoneKeys = new Set();
  let activeVideoProbes = 0;

  function mediaVersion(a) {
    return a.contentSha256 || String(a.revision);
  }

  function mediaCardKey(a) {
    return a.id + ":" + mediaVersion(a);
  }

  function mediaUrl(a) {
    return artifactPath(a.id, "/media?v=" + encodeURIComponent(mediaVersion(a)));
  }

  function thumbnailUrl(a) {
    return artifactPath(a.id, "/thumbnail?v=" + encodeURIComponent(mediaVersion(a)));
  }

  function hasStoredThumbnail(a) {
    return Boolean(a.thumbnailVersion && a.thumbnailVersion === mediaVersion(a));
  }

  function canEncodeWebp(blob) {
    return Boolean(blob && blob.type === "image/webp" && blob.size > 0);
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), type, quality);
      } catch {
        resolve(null);
      }
    });
  }

  async function encodeThumbnailBlob(source, sourceWidth, sourceHeight, quality) {
    if (!sourceWidth || !sourceHeight) return null;
    const scale = Math.min(1, THUMB_MAX_WIDTH / sourceWidth, THUMB_MAX_HEIGHT / sourceHeight);
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    try {
      ctx.drawImage(source, 0, 0, width, height);
    } catch {
      return null;
    }
    let blob = await canvasToBlob(canvas, "image/webp", quality);
    if (!canEncodeWebp(blob)) {
      blob = await canvasToBlob(canvas, "image/jpeg", 0.82);
    }
    if (!blob || !blob.size) return null;
    return blob;
  }

  function pumpThumbUploads() {
    while (activeThumbUploads < MAX_THUMB_UPLOADS && thumbUploadQueue.length > 0) {
      const job = thumbUploadQueue.shift();
      activeThumbUploads += 1;
      (async () => {
        try {
          const version = mediaVersion(job.artifact);
          const params = new URLSearchParams({ v: version });
          if (job.artifact.kind === "video" && Number.isFinite(job.duration) && job.duration > 0) {
            params.set("duration", String(Math.round(job.duration * 100) / 100));
          }
          const response = await fetch(artifactPath(job.artifact.id, "/thumbnail?" + params.toString()), {
            method: "PUT",
            headers: {
              "X-PageBin-Dashboard": "1",
              "Content-Type": job.blob.type
            },
            body: job.blob
          });
          if (response.status === 401) {
            markSessionExpired();
            return;
          }
          if (response.ok) {
            job.artifact.thumbnailVersion = version;
            if (job.artifact.kind === "video" && Number.isFinite(job.duration) && job.duration > 0) {
              job.artifact.mediaDuration = Math.round(job.duration * 100) / 100;
            }
            artifactsEtag = null;
          }
        } catch {
          // Thumbnail persistence is best-effort; the gallery still works on fallback.
        } finally {
          activeThumbUploads -= 1;
          pumpThumbUploads();
        }
      })();
    }
  }

  function enqueueThumbnailUpload(artifact, blob, duration) {
    const key = mediaCardKey(artifact);
    if (uploadedThumbKeys.has(key)) return;
    if (!blob || blob.size === 0 || blob.size > THUMB_MAX_UPLOAD_BYTES) return;
    if (artifact.kind === "image" && blob.size >= artifact.size * 0.85) return;
    uploadedThumbKeys.add(key);
    thumbUploadQueue.push({ artifact, blob, duration });
    pumpThumbUploads();
  }

  function releaseVideoElement(video) {
    if (!video) return;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  const videoObserver = typeof IntersectionObserver === "function"
    ? new IntersectionObserver(
        (entries) => {
          let becameVisible = false;
          for (const entry of entries) {
            const key = entry.target.dataset.mediaKey;
            if (!key) continue;
            if (entry.isIntersecting) {
              visibleVideoKeys.add(key);
              const cached = mediaCardCache.get(key);
              if (cached?.needsVideoProbe) {
                enqueueVideoProbe(cached);
              }
              becameVisible = true;
            } else {
              visibleVideoKeys.delete(key);
            }
          }
          if (becameVisible) pumpVideoProbes();
        },
        { rootMargin: "300px 0px" }
      )
    : null;

  function enqueueVideoProbe(cached) {
    if (!cached?.needsVideoProbe) return;
    if (videoProbeDoneKeys.has(cached.key) || videoProbeQueuedKeys.has(cached.key)) return;
    videoProbeQueuedKeys.add(cached.key);
    videoProbeQueue.push(cached);
  }

  function runVideoProbe(cached) {
    return new Promise((resolve) => {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "metadata";
      let settled = false;
      let seekRequested = false;
      let targetTime = 0;
      let capturedDuration = Number.isFinite(cached.artifact.mediaDuration)
        ? cached.artifact.mediaDuration
        : undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", onMetadata);
        video.removeEventListener("loadeddata", onFrameReady);
        video.removeEventListener("seeked", onFrameReady);
        video.removeEventListener("error", onError);
        releaseVideoElement(video);
        cached.needsVideoProbe = false;
        cached.thumb.classList.remove("is-loading");
        videoProbeDoneKeys.add(cached.key);
        resolve();
      };

      const captureFrame = async () => {
        if (settled) return;
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const duration = Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : capturedDuration;
        const blob = await encodeThumbnailBlob(video, video.videoWidth, video.videoHeight, 0.78);
        if (settled) return;
        if (blob) {
          if (cached.blobUrl) URL.revokeObjectURL(cached.blobUrl);
          const blobUrl = URL.createObjectURL(blob);
          cached.blobUrl = blobUrl;
          const img = el("img", { src: blobUrl, alt: "", class: "loaded", decoding: "async" });
          cached.placeholder?.remove();
          cached.placeholder = null;
          cached.thumb.prepend(img);
          cached.img = img;
          enqueueThumbnailUpload(cached.artifact, blob, duration);
        }
        finish();
      };

      const onMetadata = () => {
        if (settled) return;
        if (Number.isFinite(video.duration) && video.duration > 0) {
          capturedDuration = video.duration;
          if (cached.badgeDur) cached.badgeDur.textContent = formatDuration(video.duration);
        }
        targetTime = Number.isFinite(video.duration) && video.duration > 0.2
          ? Math.min(0.15, video.duration * 0.05)
          : 0;
        if (targetTime > 0) {
          seekRequested = true;
          try {
            video.currentTime = targetTime;
            return;
          } catch {
            seekRequested = false;
          }
        }
        if (video.readyState >= 2 && video.videoWidth > 0) {
          void captureFrame();
        }
      };

      const onFrameReady = (event) => {
        if (settled) return;
        if (seekRequested && event.type !== "seeked" && video.currentTime < targetTime - 0.01) return;
        void captureFrame();
      };

      const onError = () => finish();

      const timer = setTimeout(finish, VIDEO_PROBE_TIMEOUT_MS);
      video.addEventListener("loadedmetadata", onMetadata);
      video.addEventListener("loadeddata", onFrameReady);
      video.addEventListener("seeked", onFrameReady);
      video.addEventListener("error", onError);
      video.src = mediaUrl(cached.artifact);
    });
  }

  function pumpVideoProbes() {
    if (state.lightboxId || currentView().layout !== "media-grid") return;
    while (activeVideoProbes < MAX_VIDEO_PROBES && videoProbeQueue.length > 0) {
      const nextIdx = videoObserver
        ? videoProbeQueue.findIndex((item) => visibleVideoKeys.has(item.key))
        : 0;
      if (nextIdx === -1) break;
      const [cached] = videoProbeQueue.splice(nextIdx, 1);
      videoProbeQueuedKeys.delete(cached.key);
      if (!cached.needsVideoProbe || !mediaCardCache.has(cached.key)) continue;
      activeVideoProbes += 1;
      runVideoProbe(cached).finally(() => {
        activeVideoProbes -= 1;
        pumpVideoProbes();
      });
    }
  }

  function pruneMediaCardCache() {
    const activeKeys = new Set();
    for (const a of state.artifacts) {
      if (a.category === "media") activeKeys.add(mediaCardKey(a));
    }
    for (const [key, cached] of mediaCardCache.entries()) {
      if (activeKeys.has(key)) continue;
      videoObserver?.unobserve(cached.card);
      visibleVideoKeys.delete(key);
      videoProbeQueuedKeys.delete(key);
      videoProbeDoneKeys.delete(key);
      if (cached.blobUrl) URL.revokeObjectURL(cached.blobUrl);
      mediaCardCache.delete(key);
    }
  }

  function attachImageHandlers(cached, img, fromStoredThumb) {
    let usingStoredThumb = fromStoredThumb;
    let fellBack = false;
    const markLoaded = () => {
      img.classList.add("loaded");
      cached.thumb.classList.remove("is-loading");
      if (
        !usingStoredThumb &&
        cached.artifact.kind === "image" &&
        cached.artifact.contentType !== "image/svg+xml" &&
        cached.artifact.size > THUMB_MIN_IMAGE_BYTES &&
        img.naturalWidth > 0 &&
        img.naturalHeight > 0
      ) {
        void encodeThumbnailBlob(img, img.naturalWidth, img.naturalHeight, 0.8).then((blob) => {
          if (blob) enqueueThumbnailUpload(cached.artifact, blob);
        });
      }
    };
    img.addEventListener("load", markLoaded);
    img.addEventListener("error", () => {
      if (usingStoredThumb && !fellBack) {
        fellBack = true;
        usingStoredThumb = false;
        if (cached.artifact.kind === "image") {
          img.src = mediaUrl(cached.artifact);
        } else {
          img.remove();
          cached.img = null;
          cached.placeholder = el("div", { class: "video-placeholder", "aria-hidden": "true" }, ICONS.play());
          cached.thumb.prepend(cached.placeholder);
          cached.needsVideoProbe = true;
          if (videoObserver) {
            videoObserver.unobserve(cached.card);
            videoObserver.observe(cached.card);
          } else {
            enqueueVideoProbe(cached);
            pumpVideoProbes();
          }
        }
        return;
      }
      cached.thumb.classList.remove("is-loading");
    });
    if (img.complete && img.naturalWidth > 0) {
      markLoaded();
    }
  }

  function applyMediaPriority(img, index) {
    if (!img) return;
    img.loading = index < EAGER_MEDIA_COUNT ? "eager" : "lazy";
    if (index < HIGH_PRIORITY_MEDIA_COUNT) img.setAttribute("fetchpriority", "high");
    else img.removeAttribute("fetchpriority");
  }

  function getOrCreateMediaCard(a, index) {
    const key = mediaCardKey(a);
    const existing = mediaCardCache.get(key);
    if (existing) {
      existing.artifact = a;
      existing.titleEl.textContent = a.title;
      existing.titleEl.title = a.title;
      existing.timeEl.textContent = relTime(a.updatedAt);
      if (existing.badgeDur && !existing.badgeDur.textContent && Number.isFinite(a.mediaDuration)) {
        existing.badgeDur.textContent = formatDuration(a.mediaDuration);
      }
      applyMediaPriority(existing.img, index);
      if (existing.needsVideoProbe) {
        if (videoObserver) {
          videoObserver.unobserve(existing.card);
          videoObserver.observe(existing.card);
        } else {
          enqueueVideoProbe(existing);
        }
      }
      return existing.card;
    }

    const storedThumb = hasStoredThumbnail(a);
    const thumb = el("div", { class: "media-thumb" });
    const cached = {
      key,
      artifact: a,
      card: null,
      thumb,
      img: null,
      placeholder: null,
      badgeDur: null,
      titleEl: null,
      timeEl: null,
      blobUrl: null,
      needsVideoProbe: false
    };

    if (a.kind === "image") {
      thumb.classList.add("is-loading");
      const img = el("img", {
        src: storedThumb ? thumbnailUrl(a) : mediaUrl(a),
        alt: "",
        decoding: "async",
        loading: index < EAGER_MEDIA_COUNT ? "eager" : "lazy",
        fetchpriority: index < HIGH_PRIORITY_MEDIA_COUNT ? "high" : null
      });
      cached.img = img;
      thumb.append(img);
      attachImageHandlers(cached, img, storedThumb);
    } else if (a.kind === "video") {
      const duration = el("span", {
        text: Number.isFinite(a.mediaDuration) ? formatDuration(a.mediaDuration) : ""
      });
      cached.badgeDur = duration;
      const badge = el("span", { class: "media-dur", "aria-label": "Video" }, ICONS.play(), duration);
      thumb.classList.add("is-loading");
      if (storedThumb) {
        const img = el("img", {
          src: thumbnailUrl(a),
          alt: "",
          decoding: "async",
          loading: index < EAGER_MEDIA_COUNT ? "eager" : "lazy",
          fetchpriority: index < HIGH_PRIORITY_MEDIA_COUNT ? "high" : null
        });
        cached.img = img;
        thumb.append(img, badge);
        attachImageHandlers(cached, img, true);
      } else {
        const placeholder = el("div", { class: "video-placeholder", "aria-hidden": "true" }, ICONS.play());
        cached.placeholder = placeholder;
        cached.needsVideoProbe = true;
        thumb.append(placeholder, badge);
      }
    } else {
      thumb.append(el("div", { class: "audio-thumb", role: "img", "aria-label": "Audio" }, ICONS.audio()));
    }

    const extension = a.filename.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase();
    const titleEl = el("div", { class: "media-name", text: a.title, title: a.title });
    const timeEl = el("span", { text: relTime(a.updatedAt) });
    cached.titleEl = titleEl;
    cached.timeEl = timeEl;

    const card = el(
      "button",
      {
        type: "button",
        class: "media-card",
        "data-media-key": key,
        onclick: (event) => openLightbox(cached.artifact.id, event.currentTarget)
      },
      thumb,
      el(
        "div",
        { class: "media-foot" },
        titleEl,
        el("div", { class: "media-sub" },
          el("span", { text: [extension, formatBytes(a.size)].filter(Boolean).join("  ") }),
          timeEl
        )
      )
    );

    cached.card = card;
    mediaCardCache.set(key, cached);

    if (cached.needsVideoProbe) {
      if (videoObserver) {
        videoObserver.observe(card);
      } else {
        enqueueVideoProbe(cached);
      }
    }

    return card;
  }

  function clearFilters() {
    state.tokens = [];
    state.freeText = "";
    state.subTab = "all";
    $searchInput.value = "";
    closeAc();
  }

  // Rows survive between keystrokes; renderAll clears them because it runs after every data, filter or view change.
  const rowCache = new Map();

  function cachedRow(a, buildRow) {
    let row = rowCache.get(a.id);
    if (!row) {
      row = buildRow(a);
      rowCache.set(a.id, row);
    }
    return row;
  }

  function renderList() {
    closeRowMenu();
    if (state.sessionExpired) {
      renderSessionExpired();
      return;
    }
    const items = filteredArtifacts();
    const view = currentView();
    $viewTitle.textContent = view.label;
    $viewCount.textContent = String(items.length);

    if (!items.length) {
      const hasFilters = state.tokens.length > 0 || state.freeText.trim().length > 0 || state.subTab !== "all";
      $listRoot.replaceChildren(
        el(
          "div",
          { class: "empty" },
          el("div", { text: hasFilters ? "No artifacts match these filters." : "No artifacts in this view." }),
          hasFilters ? el("button", {
            type: "button",
            text: "Reset filters",
            onclick: () => {
              clearFilters();
              renderAll();
            }
          }) : null
        )
      );
      return;
    }

    if (view.layout === "media-grid") {
      const cards = items.map((a, idx) => getOrCreateMediaCard(a, idx));
      const existingGrid = $listRoot.firstElementChild?.classList.contains("media-grid")
        ? $listRoot.firstElementChild
        : null;
      if (existingGrid) {
        const unchanged =
          existingGrid.children.length === cards.length &&
          cards.every((card, idx) => existingGrid.children[idx] === card);
        if (!unchanged) existingGrid.replaceChildren(...cards);
      } else {
        const grid = el("div", { class: "media-grid" });
        grid.replaceChildren(...cards);
        $listRoot.replaceChildren(grid);
      }
      pumpVideoProbes();
      return;
    }

    const buildRow = view.layout === "file-list"
      ? buildFileRow
      : view.layout === "mixed-list"
        ? (a) => (a.category === "document" ? buildDocRow(a) : buildFileRow(a))
        : buildDocRow;

    if (view.groupBy === "none") {
      const fragment = document.createDocumentFragment();
      for (const a of items) fragment.append(cachedRow(a, buildRow));
      $listRoot.replaceChildren(fragment);
      return;
    }


    const buckets = new Map();
    for (const a of items) {
      const b = dateBucket(a.updatedAt);
      if (!buckets.has(b)) buckets.set(b, []);
      buckets.get(b).push(a);
    }

    const frag = document.createDocumentFragment();
    for (const [label, group] of buckets) {
      frag.appendChild(
        el(
          "div",
          { class: "bucket-head" },
          el("span", { text: label }),
          el("span", { class: "bucket-count", text: String(group.length) })
        )
      );
      for (const a of group) frag.appendChild(cachedRow(a, buildRow));
    }
    $listRoot.replaceChildren(frag);
  }

  function openLightbox(id, trigger) {
    const items = filteredArtifacts();
    const target = items.find((a) => a.id === id);
    if (!target || target.category !== "media") return false;
    closeRowMenu();
    if (!state.lightboxId) {
      lightboxTrigger = trigger ?? null;
      document.querySelector(".shell").inert = true;
      $mobileFab.inert = true;
    }
    const previousVideo = $lbMedia.querySelector("video, audio");
    if (previousVideo) releaseVideoElement(previousVideo);
    state.lightboxId = target.id;
    $lbTitle.textContent = target.title;
    $lbMeta.textContent = [formatBytes(target.size), formatDDMMYY(target.createdAt)].join(" · ");
    const src = mediaUrl(target);
    const cached = mediaCardCache.get(mediaCardKey(target));
    const poster = target.kind === "video"
      ? (hasStoredThumbnail(target) ? thumbnailUrl(target) : (cached?.blobUrl || null))
      : null;
    $lbMedia.replaceChildren(
      target.kind === "image"
        ? el("img", { src, alt: target.title, decoding: "async" })
        : el(target.kind, { src, controls: true, playsinline: target.kind === "video", poster })
    );
    $lbDownload.href = artifactPath(target.id, "/media?download=1");
    $lbDownload.setAttribute("download", target.filename);
    $lbPrev.hidden = items.length < 2;
    $lbNext.hidden = items.length < 2;
    $lightbox.classList.add("open");
    if (!$lightbox.contains(document.activeElement)) $lbClose.focus();
    syncUrl();
    return true;
  }

  function closeLightbox() {
    if (!state.lightboxId) return;
    const activeMedia = $lbMedia.querySelector("video, audio");
    if (activeMedia) releaseVideoElement(activeMedia);
    state.lightboxId = null;
    $lightbox.classList.remove("open");
    $lbMedia.replaceChildren();
    document.querySelector(".shell").inert = false;
    $mobileFab.inert = false;
    if (lightboxTrigger?.isConnected) lightboxTrigger.focus({ preventScroll: true });
    lightboxTrigger = null;
    syncUrl();
    pumpVideoProbes();
  }

  function stepLightbox(delta) {
    if (!state.lightboxId) return;
    const items = filteredArtifacts();
    const idx = items.findIndex((a) => a.id === state.lightboxId);
    if (idx === -1 || items.length < 2) return;
    openLightbox(items[(idx + delta + items.length) % items.length].id);
  }

  function renderAll() {
    rowCache.clear();
    renderSidebar();
    renderTokenChips();
    renderSubTabs();
    renderMobileFilters();
    renderList();
  }

  // Event bindings
  document.getElementById("brandBtn").addEventListener("click", () => {
    state.view = DEFAULT_VIEW.id;
    state.projSearch = "";
    $projFilter.value = "";
    clearFilters();
    syncUrl();
    setDrawer(false);
    renderAll();
  });

  document.getElementById("clearHostBtn").addEventListener("click", () => { setFilterToken("host", ""); renderAll(); });
  document.getElementById("clearProjBtn").addEventListener("click", () => { setFilterToken("project", ""); renderAll(); });
  $mobileFab.addEventListener("click", () => setDrawer(!$rail.classList.contains("open")));
  document.getElementById("railClose").addEventListener("click", () => setDrawer(false));
  $drawerBackdrop.addEventListener("click", () => setDrawer(false));

  function formatKeyDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  function setKeysFormError(message) {
    $keysFormError.textContent = message || "";
    $keysFormError.hidden = !message;
  }

  function showCreatedSecret(token) {
    keysState.createdToken = token || null;
    $keysSecretValue.textContent = keysState.createdToken || "";
    $keysSecret.hidden = !keysState.createdToken;
  }

  function renderKeysList() {
    if (keysState.loading) {
      $keysCount.textContent = "";
      $keysList.replaceChildren(el("div", { class: "keys-empty", role: "status", text: "Loading keys…" }));
      return;
    }

    if (keysState.loadError) {
      $keysCount.textContent = "";
      $keysList.replaceChildren(el("div", { class: "keys-empty", role: "alert", text: keysState.loadError }));
      return;
    }

    const active = keysState.tokens
      .filter((t) => !t.revokedAt)
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    const revoked = keysState.tokens
      .filter((t) => Boolean(t.revokedAt))
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    const ordered = [...active, ...revoked];

    $keysCount.textContent = active.length + " active" + (revoked.length ? " · " + revoked.length + " revoked" : "");

    if (ordered.length === 0) {
      $keysList.replaceChildren(el("div", { class: "keys-empty", text: "No API keys yet." }));
      return;
    }

    const now = Date.now();
    const rows = ordered.map((record) => {
      const isRevoked = Boolean(record.revokedAt);
      const isExpired = !isRevoked && Boolean(record.expiresAt && Date.parse(record.expiresAt) <= now);
      const badges = [
        el("span", { class: "keys-badge", text: record.kind }),
        ...(record.scopes || []).map((scope) => el("span", { class: "keys-badge scope", text: scope }))
      ];
      if (isRevoked) badges.push(el("span", { class: "keys-badge revoked", text: "Revoked" }));
      else if (isExpired) badges.push(el("span", { class: "keys-badge revoked", text: "Expired" }));

      const metaParts = [
        "Created " + formatKeyDate(record.createdAt),
        record.expiresAt ? "Expires " + formatKeyDate(record.expiresAt) : "Never expires"
      ];
      if (isRevoked) metaParts.push("Revoked " + formatKeyDate(record.revokedAt));

      let actionNode = null;
      if (!isRevoked) {
        const confirming = keysState.confirmRevokeId === record.id;
        const busy = keysState.revokingId === record.id;
        actionNode = el("button", {
          type: "button",
          class: confirming ? "keys-btn danger" : "keys-btn",
          disabled: busy || Boolean(keysState.revokingId),
          text: busy ? "Revoking…" : confirming ? "Confirm revoke" : "Revoke",
          onclick: () => {
            if (keysState.confirmRevokeId !== record.id) {
              keysState.confirmRevokeId = record.id;
              renderKeysList();
              return;
            }
            revokeApiKey(record.id);
          }
        });
      }

      return el(
        "div",
        { class: isRevoked ? "keys-row revoked" : "keys-row" },
        el(
          "div",
          { class: "keys-row-main" },
          el(
            "div",
            { class: "keys-row-top" },
            el("span", { class: "keys-row-name", text: record.name }),
            el("code", { class: "keys-prefix", text: record.prefix }),
            ...badges
          ),
          el("div", { class: "keys-row-meta", text: metaParts.join(" · ") })
        ),
        actionNode
      );
    });

    $keysList.replaceChildren(...rows);
  }

  async function loadApiKeys() {
    keysState.loading = true;
    keysState.loadError = null;
    renderKeysList();
    try {
      const data = await requestJson(TOKENS_ENDPOINT, "Unable to load API keys");
      keysState.tokens = Array.isArray(data.tokens) ? data.tokens : [];
      keysState.loaded = true;
    } catch (error) {
      if (error.status === 401) return;
      keysState.loadError = error.message || "Unable to load API keys";
    } finally {
      keysState.loading = false;
      if (accountState.open) renderKeysList();
    }
  }

  async function revokeApiKey(id) {
    if (keysState.revokingId) return;
    keysState.revokingId = id;
    renderKeysList();
    try {
      const data = await requestJson(
        TOKENS_ENDPOINT + "/" + encodeURIComponent(id),
        "Unable to revoke API key",
        {
          method: "DELETE",
          headers: { "X-PageBin-Dashboard": "1" }
        }
      );
      if (data.record) {
        keysState.tokens = keysState.tokens.map((t) => (t.id === id ? data.record : t));
      }
      keysState.confirmRevokeId = null;
      showToast("API key revoked");
    } catch (error) {
      if (error.status === 401) return;
      showToast(error.message || "Unable to revoke API key");
    } finally {
      keysState.revokingId = null;
      if (accountState.open) renderKeysList();
    }
  }

  function setKeyExpiry(value) {
    keysState.expiryValue = value;
    for (const pill of $keyExpiryPills) {
      const active = (pill.dataset.expiry || "") === value;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-checked", String(active));
    }
  }

  for (const pill of $keyExpiryPills) {
    pill.addEventListener("click", () => setKeyExpiry(pill.dataset.expiry || ""));
  }

  function setAccountTab(tab, focusInput = false) {
    accountState.tab = tab === "passkeys" ? "passkeys" : "keys";
    const isKeys = accountState.tab === "keys";
    $settingsTabKeys.classList.toggle("active", isKeys);
    $settingsTabKeys.setAttribute("aria-selected", String(isKeys));
    $settingsTabPasskeys.classList.toggle("active", !isKeys);
    $settingsTabPasskeys.setAttribute("aria-selected", String(!isKeys));
    $keysPanel.hidden = !isKeys;
    $passkeysPanel.hidden = isKeys;
    if (isKeys) {
      if (!keysState.loaded && !keysState.loading) loadApiKeys();
      if (focusInput) $keyNameInput.focus();
    } else {
      const supported = supportsWebAuthnCreate();
      $passkeyNameInput.disabled = !supported;
      $passkeyAddBtn.disabled = !supported;
      if (!supported) setPasskeysFormError("Passkeys are not supported in this browser.");
      if (!passkeysState.loaded && !passkeysState.loading) loadPasskeys();
      if (focusInput && supported) $passkeyNameInput.focus();
    }
  }

  function openAccountModal(trigger, tab = "keys") {
    if (state.sessionExpired) return;
    setDrawer(false);
    closeRowMenu();
    accountState.open = true;
    accountState.trigger = trigger || document.activeElement;
    keysState.loaded = false;
    passkeysState.loaded = false;
    keysState.confirmRevokeId = null;
    passkeysState.confirmDeleteId = null;
    setKeysFormError("");
    setPasskeysFormError("");
    showCreatedSecret(null);
    $accountModal.hidden = false;
    setAccountTab(tab, true);
  }

  function closeAccountModal() {
    if (!accountState.open && !keysState.createdToken) return;
    accountState.open = false;
    keysState.confirmRevokeId = null;
    passkeysState.confirmDeleteId = null;
    showCreatedSecret(null);
    setKeysFormError("");
    setPasskeysFormError("");
    $accountModal.hidden = true;
    const trigger = accountState.trigger;
    accountState.trigger = null;
    if (!state.sessionExpired && trigger && typeof trigger.focus === "function") {
      trigger.focus();
    }
  }

  $accountSettingsBtn.addEventListener("click", () => openAccountModal($accountSettingsBtn, accountState.tab));
  $accountModalClose.addEventListener("click", closeAccountModal);
  $accountModal.addEventListener("click", (e) => {
    if (e.target === $accountModal) closeAccountModal();
  });
  $settingsTabKeys.addEventListener("click", () => setAccountTab("keys"));
  $settingsTabPasskeys.addEventListener("click", () => setAccountTab("passkeys"));
  for (const tabBtn of [$settingsTabKeys, $settingsTabPasskeys]) {
    tabBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const next = tabBtn === $settingsTabKeys ? $settingsTabPasskeys : $settingsTabKeys;
        setAccountTab(next === $settingsTabKeys ? "keys" : "passkeys");
        next.focus();
      }
    });
  }

  $keysSecretCopy.addEventListener("click", async () => {
    if (!keysState.createdToken) return;
    await copyAndToast(keysState.createdToken, "API key copied", "Unable to copy API key");
  });

  $keysForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (keysState.creating) return;
    setKeysFormError("");
    const name = $keyNameInput.value.trim();
    const scopes = [];
    if ($keyScopePublish.checked) scopes.push("publish");
    if ($keyScopeAdmin.checked) scopes.push("admin");
    if (!name) {
      setKeysFormError("Enter a name for this key.");
      $keyNameInput.focus();
      return;
    }
    if (scopes.length === 0) {
      setKeysFormError("Select at least one scope.");
      return;
    }
    const rawExpiry = keysState.expiryValue;
    const expiresInDays = rawExpiry ? Number(rawExpiry) : null;

    keysState.creating = true;
    $keyCreateBtn.disabled = true;
    try {
      const data = await requestJson(TOKENS_ENDPOINT, "Unable to create API key", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1"
        },
        body: JSON.stringify({ name, kind: "cli", scopes, expiresInDays })
      });
      if (data.record) {
        keysState.tokens = [...keysState.tokens, data.record];
      }
      keysState.loadError = null;
      keysState.confirmRevokeId = null;
      showCreatedSecret(data.token);
      $keyNameInput.value = "";
      $keyScopePublish.checked = true;
      $keyScopeAdmin.checked = false;
      setKeyExpiry("");
      renderKeysList();
      $keysSecretCopy.focus();
    } catch (error) {
      if (error.status === 401) return;
      setKeysFormError(error.message || "Unable to create API key.");
    } finally {
      keysState.creating = false;
      $keyCreateBtn.disabled = false;
    }
  });

  function b64uToBytes(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToB64u(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  }

  function supportsWebAuthnCreate() {
    return Boolean(window.PublicKeyCredential && navigator.credentials && typeof navigator.credentials.create === "function");
  }

  function formatPasskeyDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function passkeyAlgLabel(alg) {
    if (alg === -7) return "ES256";
    if (alg === -257) return "RS256";
    return "Alg " + alg;
  }

  function setPasskeysFormError(message) {
    $passkeysFormError.textContent = message || "";
    $passkeysFormError.hidden = !message;
  }

  function renderPasskeysList() {
    if (passkeysState.loading) {
      $passkeysCount.textContent = "";
      $passkeysList.replaceChildren(el("div", { class: "keys-empty", role: "status", text: "Loading passkeys…" }));
      return;
    }

    if (passkeysState.loadError) {
      $passkeysCount.textContent = "";
      $passkeysList.replaceChildren(el("div", { class: "keys-empty", role: "alert", text: passkeysState.loadError }));
      return;
    }

    const ordered = [...passkeysState.passkeys].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    $passkeysCount.textContent = ordered.length + (ordered.length === 1 ? " passkey" : " passkeys");

    if (ordered.length === 0) {
      $passkeysList.replaceChildren(el("div", { class: "keys-empty", text: "No passkeys registered yet." }));
      return;
    }

    const rows = ordered.map((record) => {
      const confirming = passkeysState.confirmDeleteId === record.id;
      const busy = passkeysState.deletingId === record.id;
      const metaParts = [
        "Created " + formatKeyDate(record.createdAt),
        record.lastUsedAt ? "Last used " + formatPasskeyDateTime(record.lastUsedAt) : "Never used"
      ];

      const removeBtn = el("button", {
        type: "button",
        class: confirming ? "keys-btn danger" : "keys-btn",
        disabled: busy || Boolean(passkeysState.deletingId),
        text: busy ? "Removing…" : confirming ? "Confirm remove" : "Remove",
        onclick: () => {
          if (passkeysState.confirmDeleteId !== record.id) {
            passkeysState.confirmDeleteId = record.id;
            renderPasskeysList();
            return;
          }
          deletePasskeyRecord(record.id);
        }
      });

      return el(
        "div",
        { class: "keys-row" },
        el(
          "div",
          { class: "keys-row-main" },
          el(
            "div",
            { class: "keys-row-top" },
            el("span", { class: "keys-row-name", text: record.name }),
            el("span", { class: "keys-badge scope", text: passkeyAlgLabel(record.alg) })
          ),
          el("div", { class: "keys-row-meta", text: metaParts.join(" · ") })
        ),
        removeBtn
      );
    });

    $passkeysList.replaceChildren(...rows);
  }

  async function loadPasskeys() {
    passkeysState.loading = true;
    passkeysState.loadError = null;
    renderPasskeysList();
    try {
      const data = await requestJson(PASSKEYS_ENDPOINT, "Unable to load passkeys");
      passkeysState.passkeys = Array.isArray(data.passkeys) ? data.passkeys : [];
      passkeysState.loaded = true;
    } catch (error) {
      if (error.status === 401) return;
      passkeysState.loadError = error.message || "Unable to load passkeys";
    } finally {
      passkeysState.loading = false;
      if (accountState.open) renderPasskeysList();
    }
  }

  async function deletePasskeyRecord(id) {
    if (passkeysState.deletingId) return;
    passkeysState.deletingId = id;
    renderPasskeysList();
    try {
      await requestJson(
        PASSKEYS_ENDPOINT + "/" + encodeURIComponent(id),
        "Unable to remove passkey",
        {
          method: "DELETE",
          headers: { "X-PageBin-Dashboard": "1" }
        }
      );
      passkeysState.passkeys = passkeysState.passkeys.filter((p) => p.id !== id);
      passkeysState.confirmDeleteId = null;
      showToast("Passkey removed");
    } catch (error) {
      if (error.status === 401) return;
      showToast(error.message || "Unable to remove passkey");
    } finally {
      passkeysState.deletingId = null;
      if (accountState.open) renderPasskeysList();
    }
  }

  $passkeysForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (passkeysState.registering) return;
    if (!supportsWebAuthnCreate()) {
      setPasskeysFormError("Passkeys are not supported in this browser.");
      return;
    }
    setPasskeysFormError("");
    const name = $passkeyNameInput.value.trim();
    if (!name) {
      setPasskeysFormError("Enter a nickname for this passkey.");
      $passkeyNameInput.focus();
      return;
    }

    passkeysState.registering = true;
    $passkeyAddBtn.disabled = true;
    $passkeyAddBtn.textContent = "Waiting…";
    try {
      const optData = await requestJson(PASSKEY_REGISTER_OPTIONS, "Unable to start passkey registration", {
        method: "POST",
        headers: { "X-PageBin-Dashboard": "1" }
      });
      if (!optData.options || !optData.challengeId) {
        throw new Error("Invalid passkey registration options.");
      }
      const opts = optData.options;
      const publicKey = {
        ...opts,
        challenge: b64uToBytes(opts.challenge),
        user: {
          ...opts.user,
          id: b64uToBytes(opts.user.id)
        },
        excludeCredentials: Array.isArray(opts.excludeCredentials)
          ? opts.excludeCredentials.map((cred) => ({ ...cred, id: b64uToBytes(cred.id) }))
          : []
      };
      const credential = await navigator.credentials.create({ publicKey });
      if (!credential || !credential.response) {
        throw new Error("Passkey registration was cancelled.");
      }
      const attestation = credential.response;
      const transports = typeof attestation.getTransports === "function" ? attestation.getTransports() : undefined;
      await requestJson(PASSKEY_REGISTER_VERIFY, "Unable to verify passkey registration", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1"
        },
        body: JSON.stringify({
          challengeId: optData.challengeId,
          name,
          response: {
            id: credential.id,
            rawId: bytesToB64u(new Uint8Array(credential.rawId)),
            response: {
              clientDataJSON: bytesToB64u(new Uint8Array(attestation.clientDataJSON)),
              attestationObject: bytesToB64u(new Uint8Array(attestation.attestationObject)),
              ...(Array.isArray(transports) && transports.length > 0 ? { transports } : {})
            }
          }
        })
      });
      $passkeyNameInput.value = "";
      passkeysState.confirmDeleteId = null;
      showToast("Passkey added");
      await loadPasskeys();
    } catch (error) {
      if (error.status === 401) return;
      if (error && error.name === "NotAllowedError") {
        setPasskeysFormError("Passkey registration was cancelled or timed out.");
      } else if (error && error.name === "InvalidStateError") {
        setPasskeysFormError("This passkey is already registered.");
      } else {
        setPasskeysFormError((error && error.message) || "Unable to add passkey.");
      }
    } finally {
      passkeysState.registering = false;
      $passkeyAddBtn.disabled = !supportsWebAuthnCreate();
      $passkeyAddBtn.textContent = "Add passkey";
    }
  });

  $signOutBtn.addEventListener("click", async () => {
    $signOutBtn.disabled = true;
    try {
      await fetch("/auth/logout", {
        method: "POST",
        headers: { "X-PageBin-Dashboard": "1" }
      });
    } catch {
      // Redirect to login even if the logout request fails.
    }
    location.assign("/auth/login");
  });

  $projFilter.addEventListener("input", () => {
    state.projSearch = $projFilter.value;
    renderSidebar();
  });

  $searchBox.addEventListener("click", () => $searchInput.focus());

  $searchInput.addEventListener("focus", () => openAc());
  $searchInput.addEventListener("input", () => {
    state.freeText = $searchInput.value;
    $searchClear.classList.toggle("visible", state.tokens.length > 0 || state.freeText.length > 0);
    openAc();
    renderList();
    renderSubTabs();
  });

  $searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && $searchInput.value === "" && state.tokens.length > 0) {
      state.tokens.pop();
      renderAll();
      return;
    }
    if (state.acOpen && state.acItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.acIndex = (state.acIndex + 1) % state.acItems.length;
        renderAc($acMenu.querySelector(".ac-head span")?.textContent || "");
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.acIndex = (state.acIndex - 1 + state.acItems.length) % state.acItems.length;
        renderAc($acMenu.querySelector(".ac-head span")?.textContent || "");
        return;
      }
      if ((e.key === "Tab" && !e.shiftKey) || e.key === "Enter") {
        e.preventDefault();
        state.acItems[state.acIndex]?.apply();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeAc();
        return;
      }
    }
    if (e.key === "Enter") {
      const m = /^(project|host|type|tag|agent|posted):\s*(.+)$/i.exec($searchInput.value.trim());
      if (m) {
        e.preventDefault();
        addToken(m[1], m[2]);
      }
    }
  });

  $searchClear.addEventListener("click", (e) => {
    e.stopPropagation();
    state.tokens = [];
    state.freeText = "";
    $searchInput.value = "";
    closeAc();
    renderAll();
    $searchInput.focus();
  });

  document.addEventListener("click", (e) => {
    if (!document.getElementById("searchWrap").contains(e.target)) closeAc();
  });

  $lbClose.addEventListener("click", closeLightbox);
  $lbMoreBtn.addEventListener("click", () => {
    const artifact = state.artifacts.find((a) => a.id === state.lightboxId);
    if (artifact) toggleRowMenu(artifact, $lbMoreBtn);
  });
  $lbPrev.addEventListener("click", () => stepLightbox(-1));
  $lbNext.addEventListener("click", () => stepLightbox(1));
  document.getElementById("lbCopyBtn").addEventListener("click", () => {
    const artifact = state.artifacts.find((a) => a.id === state.lightboxId);
    if (artifact) copyArtifactLink(artifact);
  });
  document.getElementById("lbStage").addEventListener("click", (e) => {
    if (e.target.id === "lbStage") closeLightbox();
  });

  function handleLightboxKeydown(e) {
    if (activeRowMenu) return;
    if (e.key === "Escape") closeLightbox();
    else if (!$lbMedia.contains(document.activeElement)) {
      if (e.key === "ArrowLeft") stepLightbox(-1);
      else if (e.key === "ArrowRight") stepLightbox(1);
    }
  }

  document.addEventListener("keydown", (e) => {
    if (tagEditor.open) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeTagModal();
      }
      return;
    }
    if (accountState.open) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAccountModal();
      }
      return;
    }
    if (state.lightboxId) {
      handleLightboxKeydown(e);
      return;
    }
    if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        e.preventDefault();
        $searchInput.focus();
      }
    } else if (e.key === "Escape") {
      setDrawer(false);
    }
  });

  // Boot
  async function init() {
    const params = new URLSearchParams(location.search);
    const viewParam = params.get("view");
    if (viewParam && VIEWS.some((v) => v.id === viewParam)) {
      state.view = viewParam;
    }
    await loadArtifacts();

    const itemParam = params.get("item");
    if (!state.sessionExpired && currentView().layout === "media-grid" && itemParam) {
      if (!openLightbox(itemParam)) syncUrl();
    }

    setInterval(() => {
      if (!document.hidden && !state.sessionExpired) loadArtifacts({ background: true });
    }, 35000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !state.sessionExpired) loadArtifacts({ background: true });
    });
  }

  function start() {
    init().catch(() => {
      $listRoot.replaceChildren(
        el("div", { class: "empty", role: "status" },
          el("div", { text: "Unable to load artifacts." }),
          el("button", { type: "button", text: "Retry", onclick: start })
        )
      );
    });
  }

  start();
})();
${"</script>"}
</body>
</html>
`;
}
