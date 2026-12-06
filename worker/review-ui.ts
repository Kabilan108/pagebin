import {
  REVIEW_LIMITS,
  type ReviewAuthor,
  type ReviewMode,
  formatReviewMarkdown,
} from "../shared/review";
import { embeddedFunction, embeddedFunctions, escapeScriptText } from "./review-frame";

export interface ReviewViewerConfig {
  id: string;
  token: string;
  title: string;
  filename: string;
  // The version on screen: the head on the current viewer, the pin on a pinned one.
  version: number;
  framePath: string;
  // null when the frame shares the viewer's host with an opaque origin.
  frameOrigin: string | null;
  mode: ReviewMode;
}

const COMMENT_ICON = `<svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-8 8H8l-4 3v-6.3A8 8 0 1 1 21 12z"/></svg>`;

const COPY_ICON = `<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;

const PLUS_ICON = `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`;

const GENERAL_ICON = `<svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-8 8H8l-4 3v-6.3A8 8 0 1 1 21 12z"/><path d="M12 8.5v7M8.5 12h7"/></svg>`;

const EDIT_ICON = `<svg viewBox="0 0 24 24"><path d="M4 20h4l10-10-4-4L4 16z"/><path d="M12 8l4 4"/></svg>`;

const DELETE_ICON = `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;

export const REVIEW_CSS = `
:root{--pb-amber:#b7791f;--pb-danger:#b4533c;--pb-unanswered:#a34a4c;--pb-shadow:0 12px 32px rgba(40,28,10,.18),0 1px 2px rgba(40,28,10,.08);--pb-a0:#b4533c;--pb-a1:#2f6f8f;--pb-a2:#7a5c99;--pb-a3:#4f7a3a;--pb-a4:#a8681a;--pb-a5:#8c3d5f;--pb-a6:#3d6b63;--pb-a7:#6b5a45}
@media(prefers-color-scheme:dark){:root{--pb-amber:#d9a441;--pb-danger:#e07a63;--pb-unanswered:#e0918b;--pb-shadow:0 12px 32px rgba(0,0,0,.5),0 1px 2px rgba(0,0,0,.4);--pb-a0:#e08a70;--pb-a1:#6fb0cf;--pb-a2:#b39ad1;--pb-a3:#93c278;--pb-a4:#e0a04f;--pb-a5:#d07ca0;--pb-a6:#7fbfb2;--pb-a7:#b9a284}}
html,body{height:100%;height:100dvh;overflow:hidden;overscroll-behavior:none;background:var(--pb-panel)}
.pb-review :focus-visible,.pagebin-bar :focus-visible{outline:2px solid var(--pb-accent);outline-offset:2px}
.pb-review[hidden],.pb-review [hidden],.pagebin-bar [hidden]{display:none!important}
.pb-stage{display:flex;height:100%;position:relative}
.pb-stage iframe{flex:1;min-width:0}
.pb-comments{border:none;background:none;color:var(--pb-muted);cursor:pointer;padding:4px 7px;border-radius:6px;display:flex;align-items:center;gap:5px;flex-shrink:0;font:inherit;font-size:11.5px}
.pb-comments:hover,.pb-comments[aria-pressed="true"]{color:var(--pb-accent);background:var(--pb-panel)}
.pb-comments svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.pb-comments .n{min-width:1ch;font-variant-numeric:tabular-nums;font-weight:600;color:var(--pb-text)}
.pb-comments[aria-pressed="true"] .n{color:var(--pb-accent)}
.pb-comments .n.bump,.pb-fab .n.bump{animation:pbbump .35s ease-out}
@keyframes pbbump{30%{transform:translateY(-3px) scale(1.15)}}
.pb-affordance{position:fixed;z-index:15;transform:translate(-50%,calc(-100% - 10px));display:inline-flex;align-items:center;gap:6px;padding:6px 11px 6px 9px;border:none;border-radius:999px;background:var(--pb-text);color:var(--pb-panel);font:500 12px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.22);animation:pbrise .16s ease-out}
.pb-affordance::after{content:'';position:absolute;left:50%;bottom:-5px;width:10px;height:10px;background:inherit;transform:translateX(-50%) rotate(45deg);border-radius:2px}
.pb-affordance.below{transform:translate(-50%,14px)}
.pb-affordance.below::after{bottom:auto;top:-5px}
.pb-affordance svg{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.pb-affordance:hover{background:var(--pb-accent)}
.pb-review .pb-affordance:focus-visible{outline-offset:3px}
@keyframes pbrise{from{opacity:0;translate:0 4px}to{opacity:1}}
.pb-composer{position:fixed;z-index:20;width:min(380px,calc(100vw - 24px));background:var(--pb-panel);border:1px solid var(--pb-line);border-radius:10px;box-shadow:var(--pb-shadow);font:13px/1.45 ui-sans-serif,system-ui,sans-serif;color:var(--pb-text);display:flex;flex-direction:column;animation:pbrise .18s ease-out}
.pb-quote{margin:12px 14px 0;padding:2px 0 2px 10px;border-left:2px solid var(--pb-accent);color:var(--pb-muted);font-size:12px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pb-quote::before{content:'\\201C'}.pb-quote::after{content:'\\201D'}
.pb-composer textarea,.pb-card textarea{margin:14px 14px 0;padding:0;border:none;border-radius:0;background:none;color:var(--pb-text);font:13px/1.45 ui-sans-serif,system-ui,sans-serif;resize:none;min-height:2.9em;max-height:40vh;field-sizing:content}
.pb-composer textarea::placeholder{color:var(--pb-faint)}
.pb-composer textarea:focus,.pb-card textarea:focus{outline:none}
.pb-composer-foot,.pb-card-editfoot{display:flex;align-items:center;gap:8px;padding:10px 14px 12px}
.pb-hint{flex:1;color:var(--pb-faint);font-size:11px;white-space:nowrap}
.pb-hint kbd{font:inherit;color:var(--pb-muted)}
.pb-btn{font:500 12px/1 ui-sans-serif,system-ui,sans-serif;padding:7px 12px;border-radius:6px;border:1px solid var(--pb-line);background:var(--pb-panel);color:var(--pb-text);cursor:pointer}
.pb-btn:hover{border-color:var(--pb-accent);color:var(--pb-accent)}
.pb-btn.primary{background:var(--pb-accent);border-color:var(--pb-accent);color:var(--pb-panel)}
.pb-btn.primary:hover{filter:brightness(1.08);color:var(--pb-panel)}
.pb-btn.primary:disabled{opacity:.5;cursor:default;filter:none}
.pb-btn.quiet{border-color:transparent;color:var(--pb-muted)}
.pb-btn.quiet:hover{background:var(--pb-chip);color:var(--pb-text)}
.pb-panel{width:var(--pb-panel-w,340px);flex-shrink:0;display:flex;flex-direction:column;background:var(--pb-panel);border-left:1px solid var(--pb-line);font:13px/1.45 ui-sans-serif,system-ui,sans-serif;color:var(--pb-text);min-height:0;position:relative}
.pb-resize{position:absolute;z-index:3;left:-5px;top:0;bottom:0;width:9px;cursor:col-resize;touch-action:none}
.pb-resize::after{content:'';position:absolute;left:3px;top:0;bottom:0;width:3px;background:transparent;transition:background .15s .1s}
.pb-resize:hover::after,.pb-resize:focus-visible::after,.pb-resizing .pb-resize::after{background:var(--pb-accent)}
.pb-review .pb-resize:focus-visible{outline:none}
.pb-resizing{cursor:col-resize;user-select:none}
.pb-resizing iframe{pointer-events:none}
.pb-panel-head{display:flex;align-items:center;gap:8px;padding:10px 10px 10px 16px;border-bottom:1px solid var(--pb-line);flex-shrink:0}
.pb-panel-head h2{flex:1;min-width:0;margin:0;font-size:11px;font-weight:600;letter-spacing:0;text-transform:uppercase;color:var(--pb-muted);display:flex;flex-wrap:nowrap;white-space:nowrap;align-items:center;gap:2px}
#pb-panel-count{display:contents}
.pb-panel-head h2 .ttl{padding-right:4px}
.pb-panel-head h2 .sep{color:var(--pb-faint);padding:0 1px}
.pb-jump{appearance:none;border:0;background:none;font:inherit;letter-spacing:inherit;text-transform:inherit;color:var(--pb-text);padding:2px 4px;margin:0;border-radius:4px;cursor:pointer}
.pb-jump:hover{color:var(--pb-accent);background:var(--pb-chip)}
.pb-panel-head .pb-copy{padding:4px}
.pb-panel-head .pb-copy svg{width:14px;height:14px}
.pb-list{flex:1;overflow-y:auto;min-height:0;padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.pb-empty{margin:auto;padding:24px 20px;text-align:center;color:var(--pb-muted);font-size:12.5px;line-height:1.5;max-width:26ch}
.pb-empty strong{display:block;color:var(--pb-text);font-weight:600;margin-bottom:6px}
.pb-empty kbd{font:inherit;padding:1px 5px;border:1px solid var(--pb-line);border-bottom-width:2px;border-radius:4px;color:var(--pb-text)}
.pb-error{margin:4px 2px 6px;padding:8px 10px;border-radius:6px;font-size:12px;color:var(--pb-danger);background:color-mix(in srgb,var(--pb-danger) 10%,transparent)}
.pb-card{border:1px solid var(--pb-line);border-radius:9px;background:var(--pb-panel);padding:10px 12px 8px;display:flex;flex-direction:column;gap:7px;transition:border-color .2s,box-shadow .2s;position:relative}
.pb-card:hover{border-color:var(--pb-faint)}
.pb-card.flash,.pb-drow.flash{animation:pbCardEmph 1.1s ease-out}
@keyframes pbCardEmph{0%,30%{border-color:var(--pb-accent)}}
.pb-sect{margin:6px 4px 2px;font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--pb-muted);display:flex;align-items:baseline;gap:6px}
.pb-sect b{font-weight:500;color:var(--pb-faint);text-transform:none;letter-spacing:0}
.pb-sect+.pb-empty{margin:4px 0 10px;padding:12px 10px 16px;max-width:none}
.pb-drow{border:1px solid var(--pb-line);border-radius:9px;background:var(--pb-panel);padding:10px 12px 8px;display:flex;flex-direction:column;gap:6px;transition:border-color .2s}
.pb-drow:hover{border-color:var(--pb-faint)}
.pb-drow .q{appearance:none;width:100%;margin:0;padding:0;border:0;background:none;text-align:left;font:500 13px/1.4 ui-sans-serif,system-ui,sans-serif;color:var(--pb-text);cursor:pointer}
.pb-drow .q:hover{color:var(--pb-accent)}
.pb-drow .q:disabled{cursor:default;color:var(--pb-muted)}
.pb-drow .answer{font-size:12.5px;line-height:1.4;color:var(--pb-text);overflow-wrap:anywhere}
.pb-drow .answer .k{color:var(--pb-faint)}
.pb-drow.untouched .answer{color:var(--pb-muted)}
.pb-drow .dnote{font-size:12px;line-height:1.4;color:var(--pb-muted);padding-left:10px;border-left:2px solid var(--pb-line);overflow-wrap:anywhere}
.pb-drow .dnote::before{content:'\\201C'}.pb-drow .dnote::after{content:'\\201D'}
.pb-drow .meta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--pb-faint);min-height:22px;flex-wrap:wrap}
.pb-drow .meta .spacer,.pb-card .meta .spacer{flex:1}
.pb-drow .actions{display:flex;gap:2px;align-items:center}
.pb-chip,.pb-tag{--c:var(--pb-muted);display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:500;line-height:1.35;padding:2px 6px;border-radius:4px;color:var(--c);background:color-mix(in srgb,var(--c) 13%,transparent)}
.pb-chip{white-space:nowrap}
.pb-chip svg{width:11px;height:11px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.pb-chip.kept{--c:var(--pb-green)}
.pb-chip.changed{--c:var(--pb-accent)}
.pb-chip.stale{--c:var(--pb-amber)}
.pb-chip.untouched{--c:var(--pb-unanswered)}
.pb-drow.orphaned{border-style:dashed;border-color:color-mix(in srgb,var(--pb-amber) 55%,var(--pb-line))}
.pb-ib.text{font-size:11px;padding:4px 7px}
.pb-drow .state.saving,.pb-card .state.saving{color:var(--pb-amber);font-size:11px}
button.pb-quote{appearance:none;width:100%;margin:0;padding:2px 0 2px 10px;border:0;border-left:2px solid var(--pb-accent);border-radius:0;background:none;text-align:left;font:inherit;font-size:12px;line-height:1.4;cursor:pointer}
button.pb-quote:hover{color:var(--pb-text)}
button.pb-quote:disabled{cursor:default;color:var(--pb-muted)}
.pb-review button.pb-quote:focus-visible{outline-offset:3px;border-radius:3px}
.pb-card .body{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.45}
.pb-card .meta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--pb-faint);min-height:22px}
.pb-card .state{display:inline-flex;align-items:center;gap:4px}
.pb-card .state.saved{color:var(--pb-green)}
.pb-card .state svg{width:11px;height:11px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.pb-card .actions{display:flex;gap:2px;opacity:.55;transition:opacity .15s}
.pb-card:hover .actions,.pb-card:focus-within .actions{opacity:1}
.pb-ib{border:none;background:none;color:var(--pb-muted);cursor:pointer;padding:4px;border-radius:5px;display:inline-flex;align-items:center;gap:3px;font:inherit;font-size:11px}
.pb-ib svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.pb-ib:hover{color:var(--pb-accent);background:var(--pb-chip)}
.pb-ib.danger:hover{color:var(--pb-danger)}
.pb-ib:disabled{opacity:.35;cursor:default;background:none;color:var(--pb-muted)}
.pb-card.detached{border-style:dashed;border-color:color-mix(in srgb,var(--pb-amber) 55%,var(--pb-line))}
.pb-card.detached .pb-quote{border-left-color:var(--pb-amber);border-left-style:dashed}
.pb-tag{--c:var(--pb-amber);align-self:flex-start}
.pb-tag svg{flex-shrink:0;width:12px;height:12px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.pb-card.failed{border-color:color-mix(in srgb,var(--pb-danger) 45%,var(--pb-line))}
.pb-card.failed .pb-tag{--c:var(--pb-danger)}
.pb-card.addressed{background:color-mix(in srgb,var(--pb-green) 7%,var(--pb-panel))}
.pb-card.addressed .pb-quote{border-left-color:var(--pb-green);border-left-style:dotted}
.pb-card.addressed .body{color:var(--pb-muted)}
.pb-card.addressed .pb-tag{--c:var(--pb-green)}
.pb-card.collapsed{gap:5px;padding-bottom:6px}
.pb-card.collapsed .pb-quote{-webkit-line-clamp:1}
.pb-card .edit{display:flex;flex-direction:column;gap:8px}
.pb-card textarea{margin:0}
.pb-card-editfoot{padding:0}
.pb-popover{position:fixed;z-index:20;width:min(360px,calc(100vw - 24px));max-height:min(420px,60vh);overflow-y:auto;overscroll-behavior:contain;background:var(--pb-panel);border:1px solid var(--pb-line);border-radius:10px;box-shadow:var(--pb-shadow);font:13px/1.45 ui-sans-serif,system-ui,sans-serif;color:var(--pb-text);animation:pbrise .18s ease-out}
.pb-popover .pb-card{border:none;border-radius:10px;padding:12px 14px 8px}
.pb-popover .pb-card:focus-visible{outline:none}
.pb-panel-foot{border-top:1px solid var(--pb-line);padding:10px 12px;display:flex;align-items:center;gap:8px;flex-shrink:0}
.pb-panel-foot .pb-btn.primary{display:inline-flex;align-items:center;gap:6px}
.pb-panel-foot .pb-btn.primary svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.pb-panel-foot .note{flex:1;min-width:0;font-size:11px;color:var(--pb-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pb-panel-foot .pb-btn{white-space:nowrap;flex-shrink:0}
.pb-preview{flex:1;min-height:0;display:flex;flex-direction:column}
.pb-preview pre{flex:1;margin:0;padding:12px 14px;overflow:auto;background:var(--pb-chip);color:var(--pb-text);font:12px/1.55 ui-monospace,"SF Mono",Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.pb-toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:40;white-space:nowrap;max-width:calc(100vw - 24px);box-sizing:border-box;background:var(--pb-text);color:var(--pb-panel);font:12.5px/1 ui-sans-serif,system-ui,sans-serif;padding:10px 14px;border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,.25);display:flex;align-items:center;gap:12px;animation:pbrise .2s ease-out;overflow:hidden;text-overflow:ellipsis}
.pb-toast button{font:inherit;font-weight:600;background:none;border:none;color:var(--pb-accent);cursor:pointer;padding:0;filter:brightness(1.4)}
.pb-fab{display:none;position:fixed;z-index:14;right:calc(16px + env(safe-area-inset-right) + var(--pb-fab-right,0px));bottom:calc(16px + env(safe-area-inset-bottom) + var(--pb-fab-lift,0px));height:46px;min-width:46px;box-sizing:border-box;padding:0 16px 0 14px;align-items:center;justify-content:center;gap:7px;border:none;border-radius:23px;background:var(--pb-accent);color:var(--pb-panel);font:600 13.5px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 22px rgba(0,0,0,.24),0 1px 3px rgba(0,0,0,.18);-webkit-tap-highlight-color:transparent;animation:pbrise .18s ease-out}
.pb-fab svg{width:19px;height:19px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.pb-fab .n{font-variant-numeric:tabular-nums}
.pb-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.pb-fab:not(.selecting) .act,.pb-fab.selecting .n,.pb-fab.selecting .pb-sr{display:none}
.pb-fab.selecting{padding:0 18px 0 15px}
@media (pointer:coarse){.pb-fab.selecting{display:inline-flex}}
@media (max-width:640px){
  #pb-count-btn{display:none}
  .pb-fab{display:inline-flex}
  body:has(.pb-panel:not([hidden])) .pb-fab:not(.selecting){display:none}
  .pb-resize{display:none}
  .pb-panel{position:fixed;left:0;right:0;bottom:0;width:auto;max-height:62vh;border-left:none;border-top:1px solid var(--pb-line);border-radius:14px 14px 0 0;box-shadow:0 -12px 32px rgba(0,0,0,.18);z-index:25;animation:pbsheet .22s ease-out}
  .pb-panel::before{content:'';display:block;width:36px;height:4px;border-radius:2px;background:var(--pb-line);margin:8px auto 0}
  .pb-panel-head{padding-top:6px}
  .pb-list{padding-bottom:12px}
  .pb-composer{left:0;right:0;bottom:0;top:auto!important;width:auto;border-radius:14px 14px 0 0;border-bottom:none;animation:pbsheet .22s ease-out}
  .pb-composer textarea{min-height:4.35em}
  .pb-popover{left:0;right:0;bottom:0;top:auto!important;width:auto;max-height:62vh;border-radius:14px 14px 0 0;border-bottom:none;animation:pbsheet .22s ease-out}
  .pb-hint{display:none}
  .pb-toast{bottom:auto;top:44px}
  @keyframes pbsheet{from{transform:translateY(100%)}to{transform:none}}
}
body:has(.pb-composer:not([hidden]),.pb-popover:not([hidden])) .pb-fab{display:none!important}
.pb-tag.neutral,.pb-card.failed .pb-tag.neutral{--c:var(--pb-muted)}
.pb-card.general .pb-tag{--c:var(--pb-muted)}
.pb-by{display:flex;align-items:center;gap:6px;min-width:0}
.pb-author{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:600;color:var(--pb-text)}
.pb-author .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-author .you{font-weight:500;color:var(--pb-faint)}
.pb-avatar{--a:var(--pb-muted);flex-shrink:0;width:18px;height:18px;border-radius:50%;display:inline-grid;place-items:center;font:650 8.5px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.02em;color:var(--a);background:color-mix(in srgb,var(--a) 16%,var(--pb-panel));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--a) 40%,transparent)}
.pb-author.publisher .pb-avatar{color:var(--pb-panel);background:var(--pb-accent);box-shadow:none}
.pb-role{font-size:9.5px;font-weight:650;letter-spacing:.04em;text-transform:uppercase;color:var(--pb-accent);padding:1px 5px;border-radius:4px;background:color-mix(in srgb,var(--pb-accent) 12%,transparent)}
.pb-replies{display:flex;flex-direction:column;gap:9px;padding:2px 0 2px 10px;border-left:2px solid var(--pb-line)}
.pb-reply{display:flex;flex-direction:column;gap:3px}
.pb-reply .rhead{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--pb-faint);min-height:20px;flex-wrap:wrap}
.pb-reply .rhead .pb-author{font-size:11.5px}
.pb-reply .rhead .pb-avatar{width:16px;height:16px;font-size:7.5px}
.pb-reply .body{font-size:12.5px}
.pb-reply .spacer{flex:1}
.pb-reply .ractions{display:flex;gap:1px;opacity:.55;transition:opacity .15s}
.pb-reply:hover .ractions,.pb-reply:focus-within .ractions{opacity:1}
.pb-reply.status-addressed .body{color:var(--pb-text)}
.pb-pill{--c:var(--pb-muted);font-size:10.5px;font-weight:550;padding:1px 6px;border-radius:4px;color:var(--c);background:color-mix(in srgb,var(--c) 13%,transparent);white-space:nowrap}
.pb-pill.addressed{--c:var(--pb-green)}
.pb-pill.reopened{--c:var(--pb-amber)}
.pb-resnote{font-size:12px;color:var(--pb-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pb-form{display:flex;flex-direction:column;gap:6px}
.pb-name,.pb-card .pb-form textarea,.pb-card .pb-form input,.pb-general textarea{box-sizing:border-box;width:100%;margin:0;font:13px/1.45 ui-sans-serif,system-ui,sans-serif;padding:6px 8px;border:1px solid var(--pb-line);border-radius:6px;background:var(--pb-panel);color:var(--pb-text)}
.pb-card .pb-form textarea,.pb-general textarea{resize:none;min-height:2.6em;max-height:30vh;field-sizing:content}
.pb-name:focus,.pb-card .pb-form textarea:focus,.pb-card .pb-form input:focus,.pb-general textarea:focus{outline:none;border-color:var(--pb-accent)}
.pb-name::placeholder,.pb-form textarea::placeholder,.pb-form input::placeholder{color:var(--pb-faint)}
.pb-composer .pb-name{margin:12px 14px 0;width:auto}
.pb-form .ffoot{display:flex;align-items:center;justify-content:flex-end;gap:6px}
.pb-form .ffoot .pb-btn{padding:5px 10px}
.pb-general{padding:10px 12px;border-bottom:1px solid var(--pb-line);flex-shrink:0}
.pb-general .pb-composer-foot{padding:0}
.pb-ident{display:flex;align-items:center;gap:6px;padding:7px 12px;border-bottom:1px solid var(--pb-line);font-size:11.5px;color:var(--pb-muted);flex-shrink:0;min-height:20px}
.pb-ident:empty{display:none}
.pb-ident .pb-identbtn{appearance:none;border:0;background:none;font:inherit;color:inherit;padding:2px 4px;margin:-2px -4px;border-radius:5px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;min-width:0}
.pb-ident .pb-identbtn:hover{background:var(--pb-chip);color:var(--pb-text)}
.pb-ident .pb-identbtn .link{color:var(--pb-accent)}
.pb-ident .pb-form{flex-direction:row;align-items:center;flex:1}
.pb-ident .pb-name{padding:4px 7px;font-size:12px}
.pb-filters{display:flex;gap:5px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--pb-line);flex-shrink:0}
.pb-fchip{appearance:none;display:inline-flex;align-items:center;gap:5px;max-width:100%;border:1px solid var(--pb-line);border-radius:999px;padding:3px 9px 3px 7px;background:none;color:var(--pb-muted);font:500 11.5px/1.2 ui-sans-serif,system-ui,sans-serif;cursor:pointer}
.pb-fchip:hover{color:var(--pb-text);border-color:var(--pb-faint)}
.pb-fchip[aria-pressed="true"]{color:var(--pb-text);border-color:var(--pb-text);background:var(--pb-chip)}
.pb-fchip .pb-avatar{width:14px;height:14px;font-size:6.5px}
.pb-fchip .lbl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pb-fchip .ct{font-variant-numeric:tabular-nums;color:var(--pb-faint)}
.pb-popover .pb-sep{border:0;border-top:1px solid var(--pb-line);margin:0 14px}
.pb-panel-foot .pb-btn.primary.wide{margin-left:auto}
@media (prefers-reduced-motion:reduce){.pb-review,.pb-review *,.pagebin-bar *{animation:none!important}}
`;

export function reviewCountButtonHtml(): string {
  return `<button class="pb-comments" id="pb-count-btn" type="button" aria-pressed="false" aria-controls="pb-panel" title="Comments">${COMMENT_ICON}<span class="n" id="pb-count" aria-live="polite">0</span></button>`;
}

// Wraps the document frame with the review layer: selection action, floating button, panel,
// composer, card templates, and the script that drives them.
export function reviewStageHtml(frameHtml: string, config: ReviewViewerConfig): string {
  const limit = REVIEW_LIMITS.commentBody;
  const shared = config.mode === "shared";
  const modHint = `<span class="pb-hint"><kbd class="pb-mod">Ctrl</kbd>+<kbd>Enter</kbd> save · <kbd>Esc</kbd> cancel</span>`;
  const arrow = `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12l7 7 7-7"/></svg>`;

  const nameInput = (id: string): string =>
    `<input class="pb-name" id="${id}" type="text" maxlength="${REVIEW_LIMITS.authorName}" placeholder="Your name" aria-label="Your name" autocomplete="name" data-name hidden>`;

  const generalHead = shared
    ? ""
    : `<button class="pb-copy" id="pb-general-btn" type="button" title="Add general comment" aria-label="Add general comment">${GENERAL_ICON}</button>`;

  const identity = shared
    ? `<div class="pb-ident" id="pb-ident"></div><div class="pb-filters" id="pb-filters" role="group" aria-label="Filter comments by author" hidden></div>`
    : "";

  const foot = shared
    ? `<div class="pb-panel-foot"><span class="note" id="pb-foot-note" aria-live="polite"></span><button class="pb-btn primary wide" id="pb-general-btn" type="button">${PLUS_ICON}General comment</button></div>`
    : `<div class="pb-panel-foot"><span class="note" id="pb-foot-note"></span><button class="pb-btn quiet" id="pb-preview-btn" type="button">Preview</button><button class="pb-btn primary" id="pb-copy-response" type="button">${COPY_ICON}Copy response</button></div>`;

  return `<div class="pb-stage pb-review">
${frameHtml}
<button class="pb-affordance" id="pb-affordance" type="button" hidden><svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-8 8H8l-4 3v-6.3A8 8 0 1 1 21 12z"/><path d="M9 11h6"/></svg>Comment</button>
<button class="pb-fab" id="pb-fab" type="button" aria-controls="pb-panel" title="Comments">${COMMENT_ICON}<span class="n" id="pb-fab-count" aria-live="polite">0</span><span class="pb-sr">comments</span><span class="act">Comment</span></button>
<aside class="pb-panel" id="pb-panel" hidden aria-label="${shared ? "Comments" : "Review"}">
<div class="pb-resize" id="pb-resize" role="separator" aria-orientation="vertical" aria-label="Resize review panel" aria-controls="pb-panel" tabindex="0" title="Drag to resize · double-click to reset"></div>
<div class="pb-panel-head"><h2><span class="ttl">${shared ? "Comments" : "Review"}</span><span id="pb-panel-count"><span class="sep" aria-hidden="true">·</span><button class="pb-jump" id="pb-jump-decisions" type="button" data-sect="decisions" title="Go to decisions"></button><span class="sep" aria-hidden="true">·</span><button class="pb-jump" id="pb-jump-comments" type="button" data-sect="comments" title="Go to comments"></button></span></h2>${generalHead}<button class="pb-copy" id="pb-preview-back" type="button" title="Back to list" aria-label="Back to list" hidden><svg viewBox="0 0 24 24"><path d="M19 12H5M11 6l-6 6 6 6"/></svg></button><button class="pb-copy" id="pb-panel-close" type="button" title="Close review" aria-label="Close review"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
${identity}
<div class="pb-general pb-form" id="pb-general" hidden>${nameInput("pb-general-name")}<textarea id="pb-general-text" rows="2" maxlength="${limit}" placeholder="Add a general comment..." aria-label="General comment" data-required></textarea><div class="pb-composer-foot">${modHint}<button class="pb-btn quiet" id="pb-general-cancel" type="button" data-cancel>Cancel</button><button class="pb-btn primary" id="pb-general-save" type="button" data-submit disabled>Comment</button></div></div>
<div class="pb-list" id="pb-list" role="list"></div>
<div class="pb-preview" id="pb-preview" hidden><pre id="pb-preview-text" tabindex="0"></pre></div>
${foot}
</aside>
</div>
<div class="pb-composer pb-review pb-form" id="pb-composer" hidden role="dialog" aria-label="New comment">
${nameInput("pb-composer-name")}
<textarea id="pb-composer-text" rows="2" maxlength="${limit}" placeholder="${shared ? "Add a comment..." : "What should the agent change?"}" aria-label="Comment" data-required></textarea>
<div class="pb-composer-foot">${modHint}<button class="pb-btn quiet" id="pb-composer-cancel" type="button" data-cancel>Cancel</button><button class="pb-btn primary" id="pb-composer-save" type="button" data-submit disabled>Comment</button></div>
</div>
<div class="pb-popover pb-review" id="pb-popover" hidden role="dialog" aria-label="Comment"></div>
<template id="pb-tpl-decision"><article class="pb-drow" role="listitem" tabindex="-1"><button class="q" type="button" title="Jump to this decision"></button><div class="answer"></div><div class="dnote" hidden></div><div class="meta"><span class="pb-chip"></span><span class="state saving"></span><span class="spacer"></span><span class="actions"><button class="pb-ib text" data-act="keep" type="button" title="Confirm the recommended answer">Keep recommendation</button><button class="pb-ib" data-act="jump-decision" type="button" title="Jump to this decision">${arrow}</button></span></div></article></template>
<template id="pb-tpl-card"><article class="pb-card" role="listitem" tabindex="-1"><div class="pb-by" hidden></div><div class="pb-tag" hidden></div><button class="pb-quote" type="button" title="Jump to this text"></button><div class="body"></div><div class="edit" hidden><textarea rows="2" maxlength="${limit}" aria-label="Edit comment"></textarea><div class="pb-card-editfoot">${modHint}<button class="pb-btn quiet" data-act="edit-cancel" type="button">Cancel</button><button class="pb-btn primary" data-act="edit-save" type="button">Save</button></div></div><div class="pb-resnote" hidden></div><div class="pb-replies" hidden></div><div class="meta"><span class="when"></span><span class="state"></span><span class="spacer"></span><span class="actions"><button class="pb-ib text" data-act="expand" type="button" hidden>Show</button><button class="pb-ib text" data-act="reply" type="button" title="Reply to this comment" hidden>Reply</button><button class="pb-ib text" data-act="reopen" type="button" title="${shared ? "Reopen this comment" : "Reopen this comment for the agent"}" hidden>Reopen</button><button class="pb-ib text" data-act="retry" type="button" title="Save this comment again" hidden>Retry</button><button class="pb-ib text danger" data-act="discard" type="button" title="Drop this unsaved comment" hidden>Discard</button><button class="pb-ib" data-act="jump" type="button" title="Jump to anchor">${arrow}</button><button class="pb-ib" data-act="edit" type="button" title="Edit">${EDIT_ICON}</button><button class="pb-ib danger" data-act="delete" type="button" title="Delete">${DELETE_ICON}</button></span></div><div class="pb-slot"></div></article></template>
<script type="application/json" id="pb-review-config">${reviewConfigJson(config)}</script>
<script>${reviewViewerScript()}</script>`;
}

function reviewConfigJson(config: ReviewViewerConfig): string {
  return escapeScriptText(JSON.stringify({ ...config, limits: REVIEW_LIMITS }));
}

export function embeddedFormatterSource(): string {
  return embeddedFunction("formatReviewMarkdown", formatReviewMarkdown);
}

export interface SerialSaver {
  request: () => void;
  busy: () => boolean;
}

// Keeps one save in flight per decision. Requests made meanwhile collapse into a single
// follow-up save, and send reads the latest answer when it runs, so an older answer can never
// land after a newer one. Embedded in the viewer script.
export function createSerialSaver(send: () => Promise<void>, onIdle: () => void): SerialSaver {
  let running = false;
  let queued = false;

  const run = async (): Promise<void> => {
    running = true;

    do {
      queued = false;

      try {
        await send();
      } catch {
        // send reports its own failures; the next queued save still runs.
      }
    } while (queued);

    running = false;
    onIdle();
  };

  return {
    request: () => {
      if (running) queued = true;
      else void run();
    },
    busy: () => running || queued,
  };
}

export interface ReviewItem {
  id: string;
}

// Merges the initial load into items created while it was pending. Local items win by id,
// because anything the reader saved after the request started is newer than its copy.
// Embedded in the viewer script.
export function mergeLoaded<T extends ReviewItem>(local: T[], loaded: T[]): T[] {
  const localIds = new Set(local.map((item) => item.id));

  return [...loaded.filter((item) => !localIds.has(item.id)), ...local];
}

// Keeps the saved item and drops any other copy with its id, such as one the initial load
// returned before the save's own response arrived. Embedded in the viewer script.
export function withoutOtherCopies<T extends ReviewItem>(items: T[], saved: T): T[] {
  return items.filter((item) => item === saved || item.id !== saved.id);
}

export interface MergeableComment extends ReviewItem {
  local?: boolean;
  saving?: boolean;
  failed?: boolean;
}

export interface RemoteMerge<T> {
  comments: T[];
  changed: boolean;
}

// Folds a polled copy of the review into the comments on screen. Server copies update their
// local objects in place, so handlers holding a reference keep working; unsaved, saving, and
// failed items stay as they are; skipIds (deletes waiting out their undo window) are not
// brought back; comments the server no longer has are dropped. Embedded in the viewer script.
export function mergeRemoteComments<T extends MergeableComment>(
  current: T[],
  remote: T[],
  skipIds: string[],
  fields: (keyof T)[],
): RemoteMerge<T> {
  const incomingById = new Map(remote.map((item) => [item.id, item]));
  const skipped = new Set(skipIds);
  const kept = new Set<string>();
  const comments: T[] = [];
  let changed = false;

  for (const item of current) {
    if (item.local || item.saving || item.failed) {
      comments.push(item);
      kept.add(item.id);
      continue;
    }

    const incoming = incomingById.get(item.id);

    if (!incoming) {
      changed = true;
      continue;
    }

    comments.push(item);
    kept.add(item.id);

    for (const field of fields) {
      if (JSON.stringify(item[field]) === JSON.stringify(incoming[field])) continue;

      item[field] = incoming[field];
      changed = true;
    }
  }

  for (const incoming of remote) {
    if (kept.has(incoming.id) || skipped.has(incoming.id)) continue;

    comments.push(incoming);
    kept.add(incoming.id);
    changed = true;
  }

  return { comments, changed };
}

export interface RevisionGate {
  note: (rev: number) => void;
  accept: (rev: number) => boolean;
  current: () => number;
}

// Tracks the newest review revision this page has seen, from loads and from its own writes.
// accept rejects an older copy, such as a poll that was in flight while a write landed, so it
// cannot roll the write back. A record that really went backwards, as after a reset, is
// accepted once it has been seen three times in a row. Embedded in the viewer script.
export function createRevisionGate(): RevisionGate {
  let latest = 0;
  let staleStreak = 0;

  return {
    note: (rev) => {
      if (rev > latest) latest = rev;
    },
    accept: (rev) => {
      if (rev >= latest) {
        latest = rev;
        staleStreak = 0;

        return true;
      }

      staleStreak += 1;

      if (staleStreak < 3) return false;

      latest = rev;
      staleStreak = 0;

      return true;
    },
    current: () => latest,
  };
}

// The identity used to group and colour a comment's author. Publishers share one identity;
// reviewers without a key (owner mode) fall back to their normalized name. Embedded in the
// viewer script.
export function reviewerKey(author: ReviewAuthor): string {
  if (author.kind === "publisher") return `p:${author.id}`;

  return author.id && author.id !== "reviewer"
    ? `r:${author.id}`
    : `n:${author.name.trim().toLowerCase()}`;
}

export interface AuthoredThread {
  author?: ReviewAuthor;
  replies?: { author?: ReviewAuthor }[];
}

// Gives each reviewer a palette slot in order of first appearance across comments and their
// replies, so a small group never shares a colour and every viewer agrees on the assignment.
// Publishers keep their own style and take no slot. Keys match reviewerKey. Embedded in the
// viewer script.
export function assignAuthorColors(threads: AuthoredThread[], size: number): Map<string, number> {
  const colors = new Map<string, number>();

  const visit = (author: ReviewAuthor | undefined): void => {
    if (!author || author.kind !== "reviewer") return;

    const key =
      author.id && author.id !== "reviewer"
        ? `r:${author.id}`
        : `n:${author.name.trim().toLowerCase()}`;

    if (!colors.has(key)) colors.set(key, colors.size % size);
  };

  for (const thread of threads) {
    visit(thread.author);

    for (const reply of thread.replies ?? []) visit(reply.author);
  }

  return colors;
}

export interface CommentOrderKey {
  // 0 general, 1 found in the current view, 2 elsewhere, 3 missing.
  rank: number;
  start: number | null;
  hash: string;
  createdAt: string;
}

// Panel order: general comments, then comments in the current view by position, then comments
// on other hash routes grouped by route, then comments whose text is gone. Embedded in the
// viewer script.
export function compareCommentOrder(a: CommentOrderKey, b: CommentOrderKey): number {
  if (a.rank !== b.rank) return a.rank - b.rank;

  if (a.start !== null && b.start !== null && a.start !== b.start) return a.start - b.start;

  if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;

  if (a.createdAt === b.createdAt) return 0;

  return a.createdAt < b.createdAt ? -1 : 1;
}

export function reviewViewerScript(): string {
  const helpers = embeddedFunctions([
    ["formatReviewMarkdown", formatReviewMarkdown],
    ["createSerialSaver", createSerialSaver],
    ["mergeLoaded", mergeLoaded],
    ["withoutOtherCopies", withoutOtherCopies],
    ["mergeRemoteComments", mergeRemoteComments],
    ["createRevisionGate", createRevisionGate],
    ["reviewerKey", reviewerKey],
    ["assignAuthorColors", assignAuthorColors],
    ["compareCommentOrder", compareCommentOrder],
  ]);

  return `(() => {
${helpers}
const ICON_EDIT = ${JSON.stringify(EDIT_ICON)};
const ICON_DELETE = ${JSON.stringify(DELETE_ICON)};
${VIEWER_SCRIPT}
})();`;
}

const VIEWER_SCRIPT = `
  const config = JSON.parse(document.getElementById("pb-review-config").textContent);
  const LIMITS = config.limits;
  const isShared = config.mode === "shared";
  const API = "/api/artifacts/" + encodeURIComponent(config.id) + "/review/" + encodeURIComponent(config.token);
  const DRAFT_KEY = "pagebin:review-draft:" + config.id;
  const PANEL_KEY = "pagebin:review-panel-width";
  const NAME_KEY = "pagebin:review-author-name";
  const AUTHOR_KEY_KEY = "pagebin:review-author-key:" + config.id;
  const AUTHOR_ID_KEY = "pagebin:review-author-id:" + config.id;
  const AUTHOR_KEY_PATTERN = /^[\\x21-\\x7e]{16,128}$/;
  const FRAME_TARGET = config.frameOrigin || "*";
  const UNDO_MS = 6000;
  const DECISION_SAVE_DELAY_MS = 400;
  const PANEL_MIN = 340;
  const POLL_OPEN_MS = 12000;
  const POLL_CLOSED_MS = 30000;
  const PALETTE_SIZE = 8;
  // Fields the server owns; a poll copies these onto the comment objects on screen.
  const SERVER_FIELDS = ["anchor", "body", "status", "author", "replies", "version", "createdAt", "updatedAt", "addressedAt"];
  // Orders this page's decision writes on the server, including keepalive writes at pagehide.
  const WRITE_PAGE = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[b & 63]).join("");
  let writeCount = 0;

  const $ = (id) => document.getElementById(id);
  const frame = $("pagebin-frame");
  const affordance = $("pb-affordance");
  const fab = $("pb-fab");
  const panel = $("pb-panel");
  const list = $("pb-list");
  const composer = $("pb-composer");
  const composerName = $("pb-composer-name");
  const composerText = $("pb-composer-text");
  const composerSave = $("pb-composer-save");
  const popover = $("pb-popover");
  const preview = $("pb-preview");
  const resizer = $("pb-resize");
  const general = $("pb-general");
  const generalName = $("pb-general-name");
  const generalText = $("pb-general-text");
  const ident = $("pb-ident");
  const filters = $("pb-filters");
  const copyButton = $("pb-copy-response");
  const previewButton = $("pb-preview-btn");
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const mobile = () => matchMedia("(max-width:640px)").matches;
  const selectViaFab = () => mobile() || matchMedia("(pointer:coarse)").matches;
  const setModKeys = (scope) => scope.querySelectorAll(".pb-mod").forEach((k) => (k.textContent = isMac ? "\\u2318" : "Ctrl"));
  setModKeys(document);

  const state = {
    comments: [],
    decisions: new Map(),
    decisionDesc: [],
    described: false,
    panelOpen: false,
    view: "list",
    selection: null,
    draft: null,
    editingId: null,
    editingIn: null,
    editDraft: null,
    popover: null,
    activeId: null,
    expanded: new Set(),
    frameReady: false,
    frameIsEntry: true,
    loaded: false,
    loadError: "",
    draftRestored: false,
    filter: "all",
    replying: null,
    reopening: null,
    editingReply: null,
    editingName: false,
    jumpMissing: new Set(),
    lastSync: 0,
    syncError: false,
  };
  const pendingDeletes = new Map();
  // Text typed into inline inputs, by data-keep key, so re-renders never lose it.
  const inputDrafts = new Map();
  let pendingFocus = null;
  let colors = new Map();
  const revisions = createRevisionGate();
  let lastEtag = null;

  const ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12l5 5L20 7"/></svg>';
  const ICON_DASH = '<svg viewBox="0 0 24 24"><path d="M6 12h12"/></svg>';
  const ICON_WARN = '<svg viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.5"/><path d="M10.3 3.8 2.5 17.5a2 2 0 0 0 1.7 3h15.6a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0z"/></svg>';
  const ICON_DETACHED = '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/><path d="M4 4l16 16"/></svg>';
  const ICON_ROUTE = '<svg viewBox="0 0 24 24"><path d="M10 4 8 20M16 4l-2 16M4 9h16M3 15h16"/></svg>';
  const ICON_GENERAL = '<svg viewBox="0 0 24 24"><path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h4"/></svg>';

  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const repliesLabel = (n) => (n === 1 ? "1 reply" : n + " replies");
  const isString = (value) => typeof value === "string";
  const errorText = (error) => (error instanceof Error ? error.message : "network error");
  const relTime = (iso) => {
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (!Number.isFinite(s)) return "";
    if (s < 45) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return new Date(iso).toISOString().slice(0, 10);
  };
  const excerpt = (text, n) => (text.length > n ? text.slice(0, n - 1).trimEnd() + "\\u2026" : text);
  const singleLine = (text) => String(text).replace(/\\s+/g, " ").trim();
  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
  const storage = (kind) => {
    try {
      return kind === "local" ? window.localStorage : window.sessionStorage;
    } catch {
      return null;
    }
  };
  const stored = (kind, key) => {
    try {
      return storage(kind)?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const store = (kind, key, value) => {
    try {
      if (value === null) storage(kind)?.removeItem(key);
      else storage(kind)?.setItem(key, value);
    } catch {}
  };

  // ---- identity ----
  // Shared reviews name every comment. The name is kept for every artifact; the key that proves
  // ownership is per artifact and only its hash leaves the server, as author.id "r_<hash>".
  const cleanName = (value) =>
    String(value || "")
      .replace(/[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]/gu, " ")
      .replace(/\\s+/g, " ")
      .trim()
      .slice(0, LIMITS.authorName)
      .trim();
  let authorName = cleanName(stored("local", NAME_KEY));
  let memoryKey = null;
  let myAuthorId = null;
  const needsName = () => isShared && !authorName;

  function setAuthorName(value) {
    const name = cleanName(value);
    if (!name) return false;
    authorName = name;
    store("local", NAME_KEY, name);
    return true;
  }

  function savedAuthorKey() {
    if (memoryKey) return memoryKey;
    const saved = stored("local", AUTHOR_KEY_KEY);
    if (saved && AUTHOR_KEY_PATTERN.test(saved)) memoryKey = saved;
    return memoryKey;
  }

  // 24 random bytes in base64url: 32 printable characters.
  function authorKey() {
    if (savedAuthorKey()) return memoryKey;
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    memoryKey = btoa(String.fromCharCode(...bytes)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
    store("local", AUTHOR_KEY_KEY, memoryKey);
    store("local", AUTHOR_ID_KEY, null);
    myAuthorId = null;
    deriveAuthorId();
    return memoryKey;
  }

  function setMyAuthorId(id) {
    if (!isString(id) || !id || id === "reviewer" || id === myAuthorId) return;
    myAuthorId = id;
    store("local", AUTHOR_ID_KEY, id);
    render();
  }

  // Plain-HTTP origins have no crypto.subtle; there the id comes from the server's responses.
  const rememberAuthor = (author) => {
    if (isShared && author && author.kind === "reviewer") setMyAuthorId(author.id);
  };

  async function deriveAuthorId() {
    const key = savedAuthorKey();
    if (!key || !window.crypto || !crypto.subtle) return;
    try {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
      setMyAuthorId("r_" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12));
    } catch {}
  }

  const localAuthor = () => ({ kind: "reviewer", id: myAuthorId || "", name: authorName });
  const isMine = (item) => !!item && (!!item.local || (!!item.author && item.author.kind === "reviewer" && !!myAuthorId && item.author.id === myAuthorId));
  const othersReplied = (c) => (c.replies || []).some((r) => !isMine(r));
  const canEdit = (c) => c.status !== "addressed" && !c.local && (!isShared || isMine(c));
  const canDelete = (c) => !c.local && (!isShared || (isMine(c) && !othersReplied(c)));
  const canEditReply = (c, r) =>
    !r.local && !r.saving && !r.action && c.status !== "addressed" && !c.saving && (isShared ? isMine(r) : !(r.author && r.author.kind === "publisher"));

  // ---- API ----
  async function api(method, path, body, keepalive) {
    const init = { method, cache: "no-store", credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (isShared && method !== "GET") init.headers["X-PageBin-Author-Key"] = authorKey();
    if (keepalive) init.keepalive = true;
    try {
      const response = await fetch(API + path, init);
      let payload = null;
      try {
        payload = await response.json();
      } catch {}
      if (!response.ok) throw new Error(payload && isString(payload.error) ? payload.error : "Request failed (" + response.status + ")");
      if (payload && Number.isInteger(payload.rev)) revisions.note(payload.rev);
      return payload;
    } finally {
      if (method !== "GET") lastEtag = null;
    }
  }

  // Resolves null when the review is unchanged since the last accepted copy.
  async function fetchReview() {
    const headers = {};
    if (lastEtag) headers["If-None-Match"] = lastEtag;
    const response = await fetch(API, { method: "GET", cache: "no-store", credentials: "same-origin", headers });
    if (response.status === 304) return null;
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    if (!response.ok) throw new Error(payload && isString(payload.error) ? payload.error : "Request failed (" + response.status + ")");
    return { payload, etag: response.headers.get("ETag") };
  }

  const cleanAnchor = (a) => {
    const anchor = { quote: a.quote, prefix: a.prefix, suffix: a.suffix, version: a.version };
    if (isString(a.hash) && a.hash) anchor.hash = a.hash.slice(0, LIMITS.anchorHash);
    return anchor;
  };
  const validAnchor = (a) => !!a && isString(a.quote) && isString(a.prefix) && isString(a.suffix) && Number.isInteger(a.version) && (a.hash === undefined || isString(a.hash));
  const validAuthor = (a) => a === undefined || (!!a && isString(a.id) && isString(a.name) && (a.kind === "reviewer" || a.kind === "publisher"));
  const validReply = (r) => !!r && isString(r.id) && isString(r.body) && isString(r.createdAt) && validAuthor(r.author);
  const validComment = (c) =>
    !!c &&
    isString(c.id) &&
    (c.anchor === null || validAnchor(c.anchor)) &&
    isString(c.body) &&
    (c.status === "open" || c.status === "addressed") &&
    validAuthor(c.author) &&
    (c.replies === undefined || (Array.isArray(c.replies) && c.replies.every(validReply)));
  const validDecision = (d) => !!d && isString(d.id) && Array.isArray(d.controls) && !!d.values && typeof d.values === "object";
  const localComment = (c) => ({ ...c, found: null, start: null, anchorState: c.anchor === null ? "general" : undefined, saving: false, local: false });

  // Copies a server response onto the comment object on screen, which handlers may hold.
  function applyServer(c, server) {
    for (const field of SERVER_FIELDS) c[field] = server[field];
    if (c.anchor === null) c.anchorState = "general";
  }

  function noteSync(ok) {
    state.syncError = !ok;
    if (ok) state.lastSync = Date.now();
    syncNote();
  }

  async function refresh(initial) {
    let result = null;
    try {
      result = await fetchReview();
    } catch (error) {
      if (initial) {
        state.loadError = error instanceof Error ? error.message : "could not load the review";
        render();
      }
      noteSync(false);
      return;
    }
    noteSync(true);
    if (!result) return;
    const review = result.payload && result.payload.review ? result.payload.review : {};
    const rev = Number.isInteger(review.rev) ? review.rev : 0;
    const loaded = (Array.isArray(review.comments) ? review.comments : []).filter(validComment).map(localComment);
    if (initial) {
      // Comments and answers saved while this request was pending are newer than its copy.
      state.comments = mergeLoaded(state.comments, loaded);
      for (const d of Array.isArray(review.decisions) && !isShared ? review.decisions : []) {
        if (validDecision(d) && !state.decisions.has(d.id)) state.decisions.set(d.id, { ...d, notOffered: [], saving: false, saveTimer: 0, saver: null });
      }
      if (revisions.accept(rev)) lastEtag = result.etag;
      state.loaded = true;
      state.loadError = "";
      render();
      if (state.frameReady) syncFrame();
      return;
    }
    // A poll that was in flight while this page wrote must not roll the write back.
    if (!revisions.accept(rev)) return;
    lastEtag = result.etag;
    const merged = mergeRemoteComments(state.comments, loaded, [...pendingDeletes.keys()], SERVER_FIELDS);
    if (!merged.changed) return;
    state.comments = merged.comments;
    pushHighlights();
    render();
  }

  // ---- live updates (shared mode) ----
  let pollTimer = 0;
  let polling = false;

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (!isShared || document.hidden) return;
    pollTimer = setTimeout(poll, state.panelOpen ? POLL_OPEN_MS : POLL_CLOSED_MS);
  }

  async function poll() {
    if (!isShared || polling) return;
    polling = true;
    clearTimeout(pollTimer);
    try {
      await refresh(!state.loaded);
    } finally {
      polling = false;
      schedulePoll();
    }
  }

  function syncNote() {
    if (!isShared) return;
    $("pb-foot-note").textContent = state.syncError ? "Offline \\u00b7 retrying" : state.lastSync ? "Live \\u00b7 updated " + relTime(new Date(state.lastSync).toISOString()) : "";
  }

  // ---- frame messaging ----
  function send(message) {
    if (state.frameReady && frame.contentWindow) frame.contentWindow.postMessage(message, FRAME_TARGET);
  }

  function pushHighlights() {
    const items = [];
    for (const c of state.comments) if (c.anchor && matchesFilter(c)) items.push({ id: c.id, anchor: c.anchor, state: c.status });
    send({ type: "pb:highlights", items });
  }

  function savedDecisionValues() {
    const values = {};
    for (const rec of state.decisions.values()) values[rec.id] = rec.values;
    return values;
  }

  function syncFrame() {
    if (!state.frameIsEntry) return;
    pushHighlights();
    send({ type: "pb:active", id: state.activeId });
    if (state.loaded && !isShared) send({ type: "pb:decisions-apply", values: savedDecisionValues() });
    restoreDraft();
  }

  const samePath = (a, b) => {
    try {
      return decodeURIComponent(a) === decodeURIComponent(b);
    } catch {
      return a === b;
    }
  };

  function parseSelection(msg) {
    const a = msg.anchor;
    if (!a || !isString(a.quote) || !a.quote.trim() || !msg.rect) return null;
    const anchor = {
      quote: a.quote.slice(0, LIMITS.quote),
      prefix: isString(a.prefix) ? a.prefix.slice(-LIMITS.anchorContext) : "",
      suffix: isString(a.suffix) ? a.suffix.slice(0, LIMITS.anchorContext) : "",
      version: config.version,
    };
    if (isString(a.hash) && a.hash.startsWith("#") && a.hash.length > 1) anchor.hash = a.hash.slice(0, LIMITS.anchorHash);
    return {
      anchor,
      rect: msg.rect,
      end: msg.end || msg.rect,
      start: Number.isFinite(msg.start) ? msg.start : null,
    };
  }

  // ---- anchor state, order, filter ----
  // general: no anchor. found: on screen in the current view. elsewhere: on another hash route,
  // still reachable by Jump. missing: not in this version, or a Jump could not show it.
  // unknown: not resolved yet, or the frame shows another page.
  function anchorStateOf(c) {
    if (c.anchor === null) return "general";
    if (!state.frameIsEntry) return "unknown";
    if (c.anchorState === "elsewhere" && state.jumpMissing.has(c.id)) return "missing";
    if (c.anchorState === "found" || c.anchorState === "elsewhere" || c.anchorState === "missing") return c.anchorState;
    return c.found === false ? "missing" : "unknown";
  }

  const RANK = { general: 0, found: 1, unknown: 1, elsewhere: 2, missing: 3 };

  function orderedComments() {
    return state.comments
      .map((c) => {
        const anchorState = anchorStateOf(c);
        return {
          c,
          key: {
            rank: RANK[anchorState],
            start: anchorState === "found" && Number.isFinite(c.start) ? c.start : null,
            hash: anchorState === "elsewhere" && c.anchor.hash ? c.anchor.hash : "",
            createdAt: c.createdAt,
          },
        };
      })
      .sort((a, b) => compareCommentOrder(a.key, b.key))
      .map((entry) => entry.c);
  }

  const inResponse = (c) => c.status === "open" && anchorStateOf(c) !== "missing" && !c.failed;
  const authorsOf = (c) => [c.author, ...(c.replies || []).map((r) => r.author)].filter(Boolean);
  const involvesMe = (c) => isMine(c) || (c.replies || []).some(isMine);

  function matchesFilter(c) {
    if (!isShared || state.filter === "all") return true;
    if (state.filter === "mine") return involvesMe(c);
    return authorsOf(c).some((a) => "a:" + reviewerKey(a) === state.filter);
  }

  // Everyone who wrote a comment or reply, in order of first appearance, with the number of
  // threads they took part in.
  function contributors() {
    const byKey = new Map();
    for (const c of state.comments) {
      const seen = new Set();
      for (const author of authorsOf(c)) {
        const key = reviewerKey(author);
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = byKey.get(key) || { key, author, count: 0 };
        entry.count += 1;
        entry.author = author;
        byKey.set(key, entry);
      }
    }
    return [...byKey.values()];
  }

  // ---- author badges ----
  function initials(name) {
    const parts = String(name || "")
      .trim()
      .split(/\\s+/)
      .filter(Boolean)
      .map((part) => [...part]);
    if (parts.length === 0) return "?";
    const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2).join("");
    return letters.toUpperCase();
  }

  function avatar(author) {
    const dot = document.createElement("span");
    dot.className = "pb-avatar";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = initials(author.name);
    if (author.kind !== "publisher") dot.style.setProperty("--a", "var(--pb-a" + (colors.get(reviewerKey(author)) ?? 0) + ")");
    return dot;
  }

  function authorBadge(author) {
    const el = document.createElement("span");
    el.className = "pb-author";
    el.classList.toggle("publisher", author.kind === "publisher");
    el.append(avatar(author));
    const name = document.createElement("span");
    name.className = "nm";
    name.textContent = author.name;
    el.append(name);
    if (author.kind === "publisher") {
      const role = document.createElement("span");
      role.className = "pb-role";
      role.textContent = "Author";
      if (author.name.trim().toLowerCase() !== "author") el.append(role);
      else name.replaceWith(role);
    } else if (isShared && myAuthorId && author.id === myAuthorId) {
      const you = document.createElement("span");
      you.className = "you";
      you.textContent = "(you)";
      el.append(you);
    }
    return el;
  }

  // ---- inline forms ----
  function captureInputs(host) {
    for (const el of host.querySelectorAll("[data-keep]")) {
      inputDrafts.set(el.dataset.keep, { value: el.value, start: el.selectionStart, end: el.selectionEnd, focus: document.activeElement === el });
    }
  }

  function restoreInputs(host) {
    for (const el of host.querySelectorAll("[data-keep]")) {
      const saved = inputDrafts.get(el.dataset.keep);
      if (saved) el.value = saved.value;
      const form = el.closest(".pb-form");
      if (form) syncForm(form);
      if (saved && saved.focus) {
        saved.focus = false;
        el.focus({ preventScroll: true });
        try {
          el.setSelectionRange(saved.start, saved.end);
        } catch {}
      } else if (pendingFocus && el.dataset.keep === pendingFocus) {
        pendingFocus = null;
        el.focus({ preventScroll: true });
      }
    }
  }

  function syncForm(form) {
    const submit = form.querySelector("[data-submit]");
    if (!submit) return;
    const name = form.querySelector("[data-name]:not([hidden])");
    const body = form.querySelector("[data-required]");
    submit.disabled = (!!name && !cleanName(name.value)) || (!!body && !body.value.trim());
  }

  function nameField(key) {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "pb-name";
    input.maxLength = LIMITS.authorName;
    input.placeholder = "Your name";
    input.autocomplete = "name";
    input.setAttribute("aria-label", "Your name");
    input.dataset.name = "";
    input.dataset.keep = "name:" + key;
    return input;
  }

  function formButton(label, act, primary) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = primary ? "pb-btn primary" : "pb-btn quiet";
    b.dataset.act = act;
    b.textContent = label;
    if (primary) b.dataset.submit = "";
    else b.dataset.cancel = "";
    return b;
  }

  // kind is "reply" or "reopen". Reopen takes an optional one-line reason.
  function inlineForm(kind, c) {
    const form = document.createElement("div");
    form.className = "pb-form";
    form.dataset.form = kind;
    if (needsName()) form.append(nameField(kind + ":" + c.id));
    const field = document.createElement(kind === "reply" ? "textarea" : "input");
    field.maxLength = LIMITS.commentBody;
    field.dataset.keep = kind + "-body:" + c.id;
    if (kind === "reply") {
      field.rows = 2;
      field.placeholder = "Reply\\u2026";
      field.setAttribute("aria-label", "Reply");
      field.dataset.required = "";
    } else {
      field.type = "text";
      field.placeholder = "Why reopen? (optional)";
      field.setAttribute("aria-label", "Reason for reopening");
    }
    const foot = document.createElement("div");
    foot.className = "ffoot";
    foot.append(formButton("Cancel", kind + "-cancel", false), formButton(kind === "reply" ? "Reply" : "Reopen", kind + "-send", true));
    form.append(field, foot);
    syncForm(form);
    return form;
  }

  function openInline(kind, c, where) {
    state.replying = kind === "reply" ? { id: c.id, where } : null;
    state.reopening = kind === "reopen" ? { id: c.id, where } : null;
    pendingFocus = needsName() ? "name:" + kind + ":" + c.id : kind + "-body:" + c.id;
    render();
  }

  // Applies the name typed into a form, when it asked for one. Returns false to stop a submit.
  function takeName(form) {
    const field = form.querySelector("[data-name]:not([hidden])");
    if (!field) return !needsName();
    if (!setAuthorName(field.value)) return false;
    inputDrafts.delete(field.dataset.keep);
    return true;
  }

  // ---- selection action ----
  function setFabSelecting(on) {
    fab.classList.toggle("selecting", on);
    fab.title = on ? "Comment on selection" : "Comments";
    const sheetOpen = !panel.hidden && mobile();
    const sideOpen = !panel.hidden && !mobile();
    fab.style.setProperty("--pb-fab-lift", on && sheetOpen ? panel.offsetHeight + "px" : "0px");
    fab.style.setProperty("--pb-fab-right", on && sideOpen ? panel.offsetWidth + "px" : "0px");
  }

  function hideAffordance() {
    affordance.hidden = true;
    setFabSelecting(false);
  }

  // Touch layouts: the OS selection menu sits above the selection, so the action moves to the FAB.
  function placeAffordance(sel) {
    if (selectViaFab()) {
      affordance.hidden = true;
      setFabSelecting(true);
      return;
    }
    setFabSelecting(false);
    const box = frame.getBoundingClientRect();
    const r = sel.end || sel.rect;
    const x = Math.min(Math.max(box.left + r.left + r.width / 2, 60), box.right - 60);
    const topEdge = box.top + sel.rect.top;
    const below = topEdge < 34 + 48;
    affordance.classList.toggle("below", below);
    affordance.style.left = x + "px";
    affordance.style.top = (below ? box.top + sel.rect.bottom : topEdge) + "px";
    affordance.hidden = false;
  }

  // ---- drafts ----
  function readDraft() {
    try {
      const draft = JSON.parse(stored("local", DRAFT_KEY) || "null");
      return draft && validAnchor(draft.anchor) && isString(draft.body) ? { ...draft, anchor: cleanAnchor(draft.anchor) } : null;
    } catch {
      return null;
    }
  }

  function writeDraft() {
    if (!state.draft) return;
    const body = composerText.value;
    store("local", DRAFT_KEY, body.trim() ? JSON.stringify({ anchor: state.draft.anchor, body, start: state.draft.start }) : null);
  }

  function restoreDraft() {
    if (state.draftRestored || !composer.hidden) return;
    state.draftRestored = true;
    const draft = readDraft();
    if (draft) openComposer({ anchor: draft.anchor, rect: null, end: null, start: Number.isFinite(draft.start) ? draft.start : null }, draft.body);
  }

  // ---- composer ----
  function openComposer(sel, body) {
    closePopover();
    state.draft = sel;
    state.selection = null;
    hideAffordance();
    send({ type: "pb:draft", anchor: sel.anchor });
    composerText.value = body || "";
    composerName.hidden = !needsName();
    composerName.value = "";
    syncForm(composer);
    composer.hidden = false;
    positionFloating(composer, sel);
    (needsName() ? composerName : composerText).focus();
  }

  // Places a floating card under the anchored text, or above it when there is no room below.
  function positionFloating(el, sel) {
    if (mobile()) {
      el.style.left = el.style.top = "";
      return;
    }
    const box = frame.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = Math.max(12, box.right - w - 16);
    let top = Math.max(44, box.bottom - h - 16);
    if (sel.rect) {
      left = Math.min(Math.max(box.left + sel.rect.left, 12), window.innerWidth - w - 12);
      top = box.top + sel.rect.bottom + 10;
      if (top + h > window.innerHeight - 12) top = Math.max(44, box.top + sel.rect.top - h - 10);
    }
    el.style.left = left + "px";
    el.style.top = top + "px";
  }

  function closeComposer(discard) {
    if (composer.hidden) return;
    composer.hidden = true;
    state.draft = null;
    if (discard) store("local", DRAFT_KEY, null);
    send({ type: "pb:draft", anchor: null });
  }

  function newLocalComment(anchor, body, start) {
    const now = new Date().toISOString();
    const comment = { id: "local-" + Math.random().toString(36).slice(2), anchor, body, status: "open", createdAt: now, updatedAt: now, found: anchor ? true : null, start, anchorState: anchor ? "found" : "general", saving: true, local: true };
    if (anchor === null) comment.version = config.version;
    if (isShared) comment.author = localAuthor();
    return comment;
  }

  async function saveFromComposer() {
    const body = composerText.value.trim();
    const draft = state.draft;
    if (!body || !draft || !takeName(composer)) return;
    const comment = newLocalComment(draft.anchor, body, draft.start);
    state.comments.push(comment);
    closeComposer(false);
    send({ type: "pb:clear-selection" });
    pushHighlights();
    render({ bump: true });
    await submitComment(comment, draft);
  }

  // ---- general comments ----
  function openGeneral() {
    if (!state.panelOpen) setPanel(true);
    if (state.view === "preview") $("pb-preview-back").click();
    general.hidden = false;
    generalName.hidden = !needsName();
    syncForm(general);
    (needsName() ? generalName : generalText).focus();
  }

  function closeGeneral() {
    general.hidden = true;
    generalText.value = "";
    generalName.value = "";
  }

  async function saveGeneral() {
    const body = generalText.value.trim();
    if (!body || !takeName(general)) return;
    const comment = newLocalComment(null, body, null);
    state.comments.push(comment);
    closeGeneral();
    render({ bump: true });
    await submitComment(comment, "general");
  }

  const commentPayload = (c) => {
    const payload = { anchor: c.anchor, body: c.body };
    if (c.anchor === null) payload.version = Number.isInteger(c.version) ? c.version : config.version;
    if (isShared) payload.authorName = c.author && c.author.name ? c.author.name : authorName;
    return payload;
  };

  // draft is the composer state to reopen on failure, "general" for the general form, or null
  // for a Retry from the panel.
  async function submitComment(comment, draft) {
    const savedDraft = () => JSON.parse(stored("local", DRAFT_KEY) || "null");
    const isThisDraft = (d) => !!d && !!comment.anchor && d.body.trim() === comment.body && d.anchor.quote === comment.anchor.quote;
    try {
      const payload = await api("POST", "/comments", commentPayload(comment));
      if (!payload || !validComment(payload.comment)) throw new Error("unexpected response");
      const localId = comment.id;
      Object.assign(comment, payload.comment, { saving: false, local: false, failed: false });
      if (comment.anchor === null) comment.anchorState = "general";
      state.comments = withoutOtherCopies(state.comments, comment);
      // A Retry from the popover must keep it open under the comment's server id.
      if (state.popover) {
        state.popover.ids = state.popover.ids.map((id) => (id === localId ? comment.id : id));
        if (state.popover.id === localId) state.popover.id = comment.id;
      }
      // A newer draft may have been started while this one was saving; keep it.
      if (isThisDraft(savedDraft())) store("local", DRAFT_KEY, null);
      rememberAuthor(payload.comment.author);
      pushHighlights();
      syncActive();
      render();
      toast("Comment saved");
    } catch (error) {
      if (draft === "general" && general.hidden) {
        state.comments = state.comments.filter((c) => c !== comment);
        render({ bump: true });
        openGeneral();
        generalText.value = comment.body;
        syncForm(general);
        toast("Comment not saved: " + errorText(error));
        return;
      }
      const stash = savedDraft();
      const newerDraft = (!composer.hidden && state.draft !== draft) || (!!stash && !isThisDraft(stash));
      if (draft && draft !== "general" && !newerDraft) {
        state.comments = state.comments.filter((c) => c !== comment);
        pushHighlights();
        render({ bump: true });
        openComposer(draft, comment.body);
        toast("Comment not saved: " + errorText(error));
        return;
      }
      // Reopening it would replace the draft the reader is writing now; park it in the panel.
      Object.assign(comment, { saving: false, failed: true, error: errorText(error) });
      render();
      toast("Comment not saved. Retry it from the panel.");
    }
  }

  // ---- popover ----
  // Clicking a highlight shows its comments over the document; the panel stays as it is.
  // Overlapping highlights list every comment under the click, innermost first.
  function openPopover(ids, rect, end) {
    const wanted = ids.filter((id, index) => ids.indexOf(id) === index && state.comments.some((c) => c.id === id && matchesFilter(c)));
    if (state.editingIn === "popover" || wanted.length === 0) return;
    closeComposer(false);
    hideAffordance();
    if (mobile() && state.panelOpen) setPanel(false);
    state.popover = { id: wanted[0], ids: wanted, rect, end };
    popover.hidden = false;
    renderPopover();
    popover.querySelector(".pb-card")?.focus({ preventScroll: true });
    syncActive();
  }

  function closePopover() {
    if (!state.popover) return;
    captureInputs(popover);
    state.popover = null;
    if (state.editingIn === "popover") state.editingId = state.editingIn = null;
    for (const key of ["replying", "reopening", "editingReply"]) if (state[key] && state[key].where === "popover") state[key] = null;
    popover.hidden = true;
    popover.replaceChildren();
    syncActive();
  }

  const popoverHasDraft = () => [...popover.querySelectorAll("[data-keep]")].some((el) => el.value.trim() !== "");

  // Outside clicks and new selections leave an open editor or half-written reply alone; each
  // has its own Cancel.
  function dismissPopover() {
    if (state.editingIn !== "popover" && !popoverHasDraft()) closePopover();
  }

  function renderPopover() {
    if (!state.popover) return;
    const shown = state.popover.ids.map((id) => state.comments.find((c) => c.id === id)).filter(Boolean);
    if (shown.length === 0) return closePopover();
    if (!shown.some((c) => c.id === state.popover.id)) state.popover.id = shown[0].id;
    const hadFocus = popover.contains(document.activeElement);
    captureInputs(popover);
    const nodes = [];
    shown.forEach((c, index) => {
      if (index > 0) {
        const sep = document.createElement("hr");
        sep.className = "pb-sep";
        nodes.push(sep);
      }
      nodes.push(card(c, "popover"));
    });
    popover.replaceChildren(...nodes);
    restoreInputs(popover);
    if (hadFocus && !popover.contains(document.activeElement)) nodes[0].focus({ preventScroll: true });
    positionFloating(popover, state.popover);
  }

  // The selected comment's highlight stands out: the popover's, else a focused panel card's.
  function syncActive() {
    const focused = document.activeElement instanceof Element ? document.activeElement.closest("#pb-list .pb-card") : null;
    const id = state.popover ? state.popover.id : focused ? focused.dataset.id : null;
    if (id === state.activeId) return;
    state.activeId = id;
    send({ type: "pb:active", id });
  }

  // ---- panel ----
  function setPanel(open) {
    state.panelOpen = open;
    panel.hidden = !open;
    $("pb-count-btn").setAttribute("aria-pressed", String(open));
    if (open) {
      closeComposer(false);
      hideAffordance();
      render();
    } else if (fab.classList.contains("selecting")) setFabSelecting(true);
    if (isShared) {
      if (open && Date.now() - state.lastSync > 4000) poll();
      else schedulePoll();
    }
  }

  // ---- decisions ----
  // A view merges the frame's description of a decision in this version with the saved record.
  const normValue = (v) => (Array.isArray(v) ? [...v].sort() : v === undefined ? null : v);
  const sameValue = (a, b) => JSON.stringify(normValue(a)) === JSON.stringify(normValue(b));
  const isNote = (c) => c.name.endsWith(":note");

  function statusOf(v) {
    const changed = v.controls.filter((c) => !isNote(c)).some((c) => !sameValue(v.values[c.name], c.default));
    return changed ? "changed" : v.interacted ? "kept" : "untouched";
  }

  function noteOf(v) {
    return v.controls
      .filter(isNote)
      .map((c) => {
        const value = v.values[c.name];
        return (Array.isArray(value) ? value.join(" ") : value || "").trim();
      })
      .filter(Boolean)
      .join(" / ");
  }

  function labelText(control, value) {
    const pick = (val) => {
      const option = (control.options || []).find((o) => o.value === val);
      return option ? option.label : String(val);
    };
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) return "none selected";
    return Array.isArray(value) ? value.map(pick).join(", ") : pick(value);
  }

  function answerParts(v, fn) {
    const answerable = v.controls.filter((c) => !isNote(c));
    if (answerable.length === 1) return fn(answerable[0], v.values[answerable[0].name]);
    return answerable.map((c) => (c.name.slice(v.id.length + 1) || c.name) + "=" + fn(c, v.values[c.name])).join(", ");
  }

  function decisionViews() {
    if (isShared) return [];
    const present = state.decisionDesc.map((d) => {
      const rec = state.decisions.get(d.id);
      const values = {};
      for (const c of d.controls) values[c.name] = rec && c.name in rec.values ? rec.values[c.name] : (d.values[c.name] ?? null);
      return {
        id: d.id,
        question: d.question,
        controls: d.controls,
        values,
        interacted: !!(rec && rec.interacted),
        answeredVersion: rec ? rec.answeredVersion : config.version,
        updatedAt: rec ? rec.updatedAt : "",
        notOfferedNames: rec ? rec.notOffered : [],
        orphaned: false,
        saving: !!(rec && rec.saving),
        start: Number.isFinite(d.start) ? d.start : 0,
      };
    });
    present.sort((a, b) => a.start - b.start);
    const orphans = state.described
      ? [...state.decisions.values()]
          .filter((r) => !state.decisionDesc.some((d) => d.id === r.id))
          .map((r) => ({ ...r, notOfferedNames: [], orphaned: true, saving: !!r.saving }))
      : [];
    return [...present, ...orphans];
  }

  function recordFrom(view, notOffered) {
    const rec = state.decisions.get(view.id) || { id: view.id, saving: false, saveTimer: 0, saver: null, notOffered: [], updatedAt: "" };
    Object.assign(rec, {
      question: view.question,
      controls: view.controls,
      values: { ...view.values },
      interacted: true,
      answeredVersion: config.version,
      notOffered,
    });
    state.decisions.set(rec.id, rec);
    return rec;
  }

  function decisionPayload(rec) {
    const values = {};
    for (const c of rec.controls) values[c.name] = rec.values[c.name] ?? null;
    return { id: rec.id, question: rec.question, controls: rec.controls, values, interacted: true, answeredVersion: rec.answeredVersion, clientSeq: { page: WRITE_PAGE, n: ++writeCount } };
  }

  function saverFor(rec) {
    if (!rec.saver) {
      rec.saver = createSerialSaver(
        () => putDecision(rec, false),
        () => {
          rec.saving = !!rec.saveTimer;
          render();
        },
      );
    }
    return rec.saver;
  }

  function scheduleDecisionSave(rec, delay) {
    clearTimeout(rec.saveTimer);
    rec.dirty = true;
    rec.saving = true;
    rec.saveTimer = setTimeout(() => {
      rec.saveTimer = 0;
      saverFor(rec).request();
    }, delay);
    render();
  }

  // The payload is built when the request starts, so a queued save always carries the latest answer.
  async function putDecision(rec, keepalive) {
    rec.dirty = false;
    if (isShared) return;
    try {
      const payload = await api("PUT", "/decisions/" + encodeURIComponent(rec.id), decisionPayload(rec), keepalive);
      if (payload && payload.decision && isString(payload.decision.updatedAt)) rec.updatedAt = payload.decision.updatedAt;
    } catch (error) {
      if (!keepalive) toast("Decision not saved: " + errorText(error));
    }
  }

  function keepRecommendation(id) {
    const view = decisionViews().find((v) => v.id === id);
    if (!view || view.orphaned) return;
    const rec = recordFrom(view, []);
    clearTimeout(rec.saveTimer);
    rec.saveTimer = 0;
    rec.dirty = true;
    rec.saving = true;
    saverFor(rec).request();
    render();
  }

  // ---- copy response ----
  function responseMarkdown() {
    const decisions = decisionViews().map((v) => ({
      id: v.id,
      question: v.question,
      controls: v.controls,
      values: v.values,
      interacted: v.interacted,
      answeredVersion: v.answeredVersion,
      updatedAt: v.updatedAt || "",
      orphaned: v.orphaned,
      notOffered: v.notOfferedNames.length > 0,
    }));
    const comments = [];
    for (const c of orderedComments()) {
      if (c.failed) continue;
      const anchorState = anchorStateOf(c);
      const view = { id: c.id, anchor: c.anchor, body: c.body, status: c.status, createdAt: c.createdAt, updatedAt: c.updatedAt, found: state.frameIsEntry && c.anchor ? (c.found ?? null) : null };
      if (anchorState !== "unknown") view.anchorState = anchorState;
      if (c.author) view.author = c.author;
      if (c.replies && c.replies.length) view.replies = c.replies;
      if (Number.isInteger(c.version)) view.version = c.version;
      comments.push(view);
    }
    return formatReviewMarkdown({
      artifact: { id: config.id, title: config.title, filename: config.filename, version: config.version },
      decisions,
      comments,
      listsUnanswered: true,
      mode: config.mode,
    });
  }

  // ---- rendering ----
  function render(options) {
    const bump = !!(options && options.bump);
    colors = assignAuthorColors(state.comments, PALETTE_SIZE);
    if (renderFilters()) pushHighlights();
    const count = state.comments.length;
    for (const n of [$("pb-count"), $("pb-fab-count")]) {
      if (n.textContent === String(count)) continue;
      n.textContent = String(count);
      if (bump) {
        n.classList.remove("bump");
        void n.offsetWidth;
        n.classList.add("bump");
      }
    }
    const views = decisionViews();
    const answered = views.filter((v) => statusOf(v) !== "untouched").length;
    const open = state.comments.filter(inResponse).length;
    const headCounts = [
      [$("pb-jump-decisions"), views.length ? answered + "/" + views.length + " decided" : ""],
      [$("pb-jump-comments"), count ? (isShared ? String(count) : plural(count, "comment")) : ""],
    ];
    for (const [btn, label] of headCounts) {
      btn.textContent = label;
      btn.hidden = btn.previousElementSibling.hidden = !label;
    }

    const sendable = open > 0 || answered > 0;
    if (copyButton) copyButton.disabled = !sendable;
    if (previewButton) previewButton.disabled = !sendable;

    if (state.view === "preview") {
      list.hidden = true;
      preview.hidden = false;
      $("pb-preview-text").textContent = responseMarkdown();
    } else {
      list.hidden = false;
      preview.hidden = true;
    }
    $("pb-preview-back").hidden = state.view !== "preview";
    if (!general.hidden) {
      generalName.hidden = !needsName();
      syncForm(general);
    }
    if (!composer.hidden) {
      composerName.hidden = !needsName() || composerName.hidden;
      syncForm(composer);
    }
    renderIdent();
    syncNote();

    // Async renders rebuild the cards; carry an open editor's text, caret, and focus across.
    const editorHost = state.editingIn === "popover" ? popover : list;
    const editingCard = [...editorHost.querySelectorAll(".pb-card")].find((node) => node.dataset.id === state.editingId);
    const liveEditor = editingCard && editingCard.querySelector(".edit:not([hidden]) textarea");
    if (liveEditor && state.editDraft && state.editDraft.id === state.editingId) {
      state.editDraft.value = liveEditor.value;
      state.editDraft.start = liveEditor.selectionStart;
      state.editDraft.end = liveEditor.selectionEnd;
      if (document.activeElement === liveEditor) state.editDraft.focus = true;
    }
    renderPopover();

    if (!state.panelOpen) return;
    const scrollTop = list.scrollTop;
    captureInputs(list);
    list.replaceChildren();
    if (state.loadError) {
      const error = document.createElement("div");
      error.className = "pb-error";
      error.textContent = "Review unavailable: " + state.loadError;
      list.append(error);
    }
    if (views.length) {
      list.append(sectionHeading("Decisions", answered + " of " + views.length + " answered"));
      for (const v of views) list.append(decisionRow(v));
    }
    if (!isShared) list.append(sectionHeading("Comments", count ? String(count) : ""));
    const visible = orderedComments().filter(matchesFilter);
    if (count === 0) {
      const empty = document.createElement("div");
      empty.className = "pb-empty";
      empty.innerHTML = isShared
        ? "<strong>No comments yet</strong>Select text in the document to comment, or add a general comment below."
        : "<strong>No comments yet</strong>Select text in the document, then press <kbd>Comment</kbd>. Keyboard: select, then <kbd>Tab</kbd>.";
      list.append(empty);
    } else if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pb-empty";
      empty.textContent = "No comments match this filter.";
      list.append(empty);
    } else {
      for (const c of visible) list.append(card(c));
    }
    restoreInputs(list);
    list.scrollTop = scrollTop;
  }

  // Returns true when a vanished filter fell back to All, so highlights need refreshing.
  function renderFilters() {
    if (!filters) return false;
    const people = contributors();
    const mine = state.comments.filter(involvesMe).length;
    const before = state.filter;
    if (state.filter === "mine" && mine === 0) state.filter = "all";
    if (state.filter.startsWith("a:") && !people.some((p) => "a:" + p.key === state.filter)) state.filter = "all";
    filters.hidden = state.comments.length === 0;
    filters.replaceChildren();
    if (!filters.hidden) {
      const chip = (filter, label, count, author) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "pb-fchip";
        b.dataset.filter = filter;
        b.setAttribute("aria-pressed", String(state.filter === filter));
        if (author) b.append(avatar(author));
        const text = document.createElement("span");
        text.className = "lbl";
        text.textContent = label;
        const n = document.createElement("span");
        n.className = "ct";
        n.textContent = String(count);
        b.append(text, n);
        filters.append(b);
      };
      chip("all", "All", state.comments.length, null);
      if (mine > 0) chip("mine", "Mine", mine, null);
      for (const p of people) chip("a:" + p.key, p.author.kind === "publisher" && p.author.name.trim().toLowerCase() === "author" ? "Author" : p.author.name, p.count, p.author);
    }
    return before !== state.filter;
  }

  function renderIdent() {
    if (!ident) return;
    captureInputs(ident);
    ident.replaceChildren();
    if (state.editingName) {
      const form = document.createElement("div");
      form.className = "pb-form";
      const input = nameField("ident");
      input.dataset.keep = "ident-name";
      if (!inputDrafts.has("ident-name")) input.value = authorName;
      form.append(input, formButton("Save", "ident-save", true), formButton("Cancel", "ident-cancel", false));
      ident.append(form);
      restoreInputs(ident);
      syncForm(form);
      return;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pb-identbtn";
    b.dataset.act = "ident-edit";
    if (authorName) {
      b.title = "Change the name shown on your comments";
      b.append("Commenting as ", authorBadge({ kind: "reviewer", id: myAuthorId || "", name: authorName }));
      const link = document.createElement("span");
      link.className = "link";
      link.textContent = "\\u00b7 change";
      b.append(link);
      b.querySelector(".you")?.remove();
    } else {
      const link = document.createElement("span");
      link.className = "link";
      link.textContent = "Set your name";
      b.append(link);
    }
    ident.append(b);
  }

  function sectionHeading(title, detail) {
    const h = document.createElement("h3");
    h.className = "pb-sect";
    h.dataset.sect = title.toLowerCase();
    h.append(title);
    if (detail) {
      const b = document.createElement("b");
      b.textContent = detail;
      h.append(b);
    }
    return h;
  }

  function decisionRow(v) {
    const el = $("pb-tpl-decision").content.firstElementChild.cloneNode(true);
    const status = statusOf(v);
    el.dataset.id = v.id;
    el.classList.add(status);
    el.classList.toggle("orphaned", v.orphaned);
    const q = el.querySelector(".q");
    q.textContent = v.question;
    q.disabled = v.orphaned;
    q.title = v.orphaned ? "This decision is not in this version" : "Jump to this decision";
    const answerText = answerParts(v, (c, val) => labelText(c, val));
    const wasText = answerParts(v, (c, val) => {
      if (Array.isArray(val) || Array.isArray(c.default)) {
        const now = Array.isArray(val) ? val : [];
        const was = Array.isArray(c.default) ? c.default : [];
        const added = now.filter((x) => !was.includes(x)).map((x) => "+ " + labelText(c, x));
        const removed = was.filter((x) => !now.includes(x)).map((x) => "\\u2212 " + labelText(c, x));
        return [...added, ...removed].join(", ") || "unchanged";
      }
      return "was " + labelText(c, c.default);
    });
    el.querySelector(".answer").innerHTML =
      status === "untouched"
        ? '<span class="k">Default \\u00b7</span> ' + escapeHtml(answerText)
        : status === "changed"
          ? escapeHtml(answerText) + ' <span class="k">\\u00b7 ' + escapeHtml(wasText) + "</span>"
          : escapeHtml(answerText);
    const note = noteOf(v);
    const noteEl = el.querySelector(".dnote");
    noteEl.hidden = !note;
    noteEl.textContent = note;
    const chip = el.querySelector(".pb-chip");
    if (v.orphaned) {
      chip.classList.add("stale");
      chip.innerHTML = ICON_WARN + " Answered on v" + escapeHtml(v.answeredVersion) + " \\u00b7 not in v" + config.version;
    } else if (v.notOfferedNames.length) {
      chip.classList.add("stale");
      chip.innerHTML = ICON_WARN + " Option removed in v" + config.version + " \\u00b7 answer kept";
    } else if (status === "changed") {
      chip.classList.add("changed");
      chip.textContent = "Changed";
    } else if (status === "kept") {
      chip.classList.add("kept");
      chip.innerHTML = ICON_CHECK + " Kept recommendation";
    } else {
      chip.classList.add("untouched");
      chip.innerHTML = ICON_DASH + " Not answered";
    }
    el.querySelector(".state").textContent = v.saving ? "Saving\\u2026" : "";
    el.querySelector('[data-act="keep"]').hidden = status !== "untouched" || v.orphaned;
    el.querySelector('[data-act="jump-decision"]').disabled = v.orphaned;
    return el;
  }

  function iconButton(act, title, icon, danger) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = danger ? "pb-ib danger" : "pb-ib";
    b.dataset.act = act;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = icon;
    return b;
  }

  function replyEl(c, r, where) {
    const el = document.createElement("div");
    el.className = "pb-reply";
    el.dataset.rid = r.id;
    if (r.action) el.classList.add("status-" + r.action);
    const head = document.createElement("div");
    head.className = "rhead";
    if (r.author) head.append(authorBadge(r.author));
    if (r.action === "addressed" || r.action === "reopened") {
      const pill = document.createElement("span");
      pill.className = "pb-pill " + r.action;
      pill.textContent = (r.action === "addressed" ? "Resolved" : "Reopened") + (Number.isInteger(r.version) ? " in v" + r.version : "");
      head.append(pill);
    }
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = r.saving ? "Sending\\u2026" : relTime(r.createdAt) + (r.updatedAt && r.updatedAt !== r.createdAt ? " (edited)" : "");
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    head.append(when, spacer);
    if (canEditReply(c, r)) {
      const actions = document.createElement("span");
      actions.className = "ractions";
      actions.append(iconButton("reply-edit", "Edit reply", ICON_EDIT, false), iconButton("reply-delete", "Delete reply", ICON_DELETE, true));
      head.append(actions);
    }
    el.append(head);
    const editing = state.editingReply && state.editingReply.rid === r.id && state.editingReply.where === where;
    if (editing) {
      const form = document.createElement("div");
      form.className = "pb-form";
      const field = document.createElement("textarea");
      field.rows = 2;
      field.maxLength = LIMITS.commentBody;
      field.setAttribute("aria-label", "Edit reply");
      field.dataset.keep = "reply-edit:" + r.id;
      field.dataset.required = "";
      field.value = r.body;
      const foot = document.createElement("div");
      foot.className = "ffoot";
      foot.append(formButton("Cancel", "reply-edit-cancel", false), formButton("Save", "reply-edit-save", true));
      form.append(field, foot);
      el.append(form);
    } else {
      const body = document.createElement("div");
      body.className = "body";
      body.textContent = r.body;
      el.append(body);
    }
    return el;
  }

  // where is "list" for the panel or "popover" for the card shown over the document.
  function card(c, where = "list") {
    const el = $("pb-tpl-card").content.firstElementChild.cloneNode(true);
    setModKeys(el);
    const inList = where === "list";
    if (!inList) el.removeAttribute("role");
    const addressed = c.status === "addressed";
    const collapsed = addressed && inList && !state.expanded.has(c.id);
    const anchorState = anchorStateOf(c);
    const isGeneral = anchorState === "general";
    const detached = anchorState === "missing";
    const replies = c.replies || [];
    const allReplies = [...replies, ...(c.pendingReplies || [])];
    el.dataset.id = c.id;
    el.classList.toggle("detached", detached);
    el.classList.toggle("addressed", addressed);
    el.classList.toggle("collapsed", collapsed);
    el.classList.toggle("failed", !!c.failed);
    el.classList.toggle("general", isGeneral);
    const by = el.querySelector(".pb-by");
    if (c.author) {
      by.hidden = false;
      by.append(authorBadge(c.author));
    }
    const tag = el.querySelector(".pb-tag");
    if (c.failed) {
      tag.hidden = false;
      tag.innerHTML = ICON_WARN + " Not saved \\u00b7 " + escapeHtml(c.error || "network error");
    } else if (addressed) {
      tag.hidden = false;
      tag.innerHTML = ICON_CHECK + " Resolved" + (replies.length ? " \\u00b7 " + repliesLabel(replies.length) : "");
    } else if (detached) {
      tag.hidden = false;
      tag.innerHTML =
        ICON_DETACHED +
        (c.anchor.hash && c.anchor.version === config.version
          ? " Text not found in " + escapeHtml(c.anchor.hash)
          : " Text not found in v" + config.version + " \\u00b7 made on v" + escapeHtml(c.anchor.version));
    } else if (anchorState === "elsewhere") {
      tag.hidden = false;
      tag.classList.add("neutral");
      tag.innerHTML = ICON_ROUTE + " " + escapeHtml(c.anchor.hash ? "In " + c.anchor.hash : "In another view");
    } else if (isGeneral) {
      tag.hidden = false;
      tag.classList.add("neutral");
      tag.innerHTML = ICON_GENERAL + " General";
    }
    const quote = el.querySelector(".pb-quote");
    quote.hidden = !inList || isGeneral;
    if (!isGeneral) quote.textContent = excerpt(c.anchor.quote, 140);
    quote.disabled = detached;
    quote.title = detached ? "Anchor not found in this version" : anchorState === "elsewhere" ? "Go to this text" : "Jump to this text";
    const bodyEl = el.querySelector(".body");
    bodyEl.textContent = c.body;
    bodyEl.hidden = collapsed;
    const madeOn = isGeneral ? (Number.isInteger(c.version) ? c.version : config.version) : c.anchor.version;
    el.querySelector(".when").textContent = "v" + madeOn + " \\u00b7 " + relTime(c.updatedAt) + (c.updatedAt !== c.createdAt && !addressed && !replies.length ? " (edited)" : "");
    const stateEl = el.querySelector(".state");
    stateEl.className = "state " + (c.saving ? "saving" : "saved");
    stateEl.innerHTML = c.saving ? "Saving\\u2026" : addressed || c.failed || isShared ? "" : ICON_CHECK + " Saved";
    const last = replies[replies.length - 1];
    const note = el.querySelector(".pb-resnote");
    if (collapsed && last && last.action === "addressed" && last.body.trim()) {
      note.hidden = false;
      note.textContent = (last.author ? last.author.name + ": " : "") + excerpt(singleLine(last.body), 140);
    }
    const repliesEl = el.querySelector(".pb-replies");
    repliesEl.hidden = collapsed || allReplies.length === 0;
    if (!repliesEl.hidden) for (const r of allReplies) repliesEl.append(replyEl(c, r, where));
    const slot = el.querySelector(".pb-slot");
    const replying = !!state.replying && state.replying.id === c.id && state.replying.where === where && !addressed;
    const reopening = !!state.reopening && state.reopening.id === c.id && state.reopening.where === where && addressed;
    if (replying) slot.append(inlineForm("reply", c));
    if (reopening) slot.append(inlineForm("reopen", c));
    const expand = el.querySelector('[data-act="expand"]');
    expand.hidden = !addressed || !inList;
    expand.textContent = collapsed ? "Show" : "Hide";
    const replyButton = el.querySelector('[data-act="reply"]');
    replyButton.hidden = addressed || !!c.local || !!c.failed || replying;
    replyButton.disabled = !!c.saving;
    const reopenButton = el.querySelector('[data-act="reopen"]');
    reopenButton.hidden = !addressed || reopening;
    reopenButton.disabled = !!c.saving;
    el.querySelector('[data-act="jump"]').hidden = !inList || isGeneral;
    el.querySelector('[data-act="jump"]').disabled = detached;
    el.querySelector('[data-act="retry"]').hidden = !c.failed;
    el.querySelector('[data-act="discard"]').hidden = !c.failed;
    el.querySelector('[data-act="edit"]').hidden = !canEdit(c);
    el.querySelector('[data-act="edit"]').disabled = !!c.saving;
    el.querySelector('[data-act="delete"]').hidden = !canDelete(c);
    el.querySelector('[data-act="delete"]').disabled = !!c.saving;
    if (state.editingId === c.id && state.editingIn === where) {
      bodyEl.hidden = true;
      const edit = el.querySelector(".edit");
      edit.hidden = false;
      const ta = edit.querySelector("textarea");
      const draft = state.editDraft && state.editDraft.id === c.id ? state.editDraft : null;
      ta.value = draft ? draft.value : c.body;
      if (draft && draft.focus) {
        draft.focus = false;
        queueMicrotask(() => {
          ta.focus();
          ta.setSelectionRange(draft.start, draft.end);
        });
      }
    }
    return el;
  }

  // Comments on another hash route carry their route, so the frame can navigate there first.
  function jumpTo(id) {
    const c = state.comments.find((x) => x.id === id);
    if (!c || !c.anchor) return;
    const message = { type: "pb:jump", id };
    if (anchorStateOf(c) !== "found" && c.anchor.hash) message.hash = c.anchor.hash;
    send(message);
    if (mobile()) setPanel(false);
  }

  // Prefers the popover's copy while focus is in the popover, so its actions keep focus there.
  function focusCard(id) {
    const hosts = popover.contains(document.activeElement) ? [popover, list] : [list, popover];
    const el = hosts.map((host) => [...host.querySelectorAll(".pb-card[data-id]")].find((node) => node.dataset.id === id)).find(Boolean);
    if (!el) return;
    el.scrollIntoView({ block: "nearest" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
    el.focus({ preventScroll: true });
  }

  // ---- comment mutations ----
  async function commitEdit(cardEl, c) {
    const body = cardEl.querySelector(".edit textarea").value.trim();
    state.editingId = state.editingIn = null;
    if (!body || body === c.body) {
      render();
      focusCard(c.id);
      return;
    }
    const previous = c.body;
    c.body = body;
    c.saving = true;
    render();
    focusCard(c.id);
    try {
      const payload = await api("PATCH", "/comments/" + encodeURIComponent(c.id), { body });
      if (payload && validComment(payload.comment)) applyServer(c, payload.comment);
    } catch (error) {
      c.body = previous;
      toast("Edit not saved: " + errorText(error));
    }
    c.saving = false;
    render();
  }

  // Shared reviews record who reopened a comment, and why, as a reply.
  async function reopen(c, reason) {
    c.saving = true;
    render();
    const body = { status: "open" };
    if (isShared) {
      body.authorName = authorName;
      if (reason) body.replyBody = reason;
    }
    try {
      const payload = await api("PATCH", "/comments/" + encodeURIComponent(c.id), body);
      if (payload && validComment(payload.comment)) {
        applyServer(c, payload.comment);
        const replies = payload.comment.replies || [];
        if (replies.length) rememberAuthor(replies[replies.length - 1].author);
      } else c.status = "open";
      state.expanded.delete(c.id);
      inputDrafts.delete("reopen-body:" + c.id);
      pushHighlights();
    } catch (error) {
      toast("Not reopened: " + errorText(error));
    }
    c.saving = false;
    render();
    focusCard(c.id);
  }

  async function sendReply(c, form, where) {
    const field = form.querySelector("[data-required]");
    const body = field ? field.value.trim() : "";
    if (!body || !takeName(form)) return;
    const key = "reply-body:" + c.id;
    state.replying = null;
    const now = new Date().toISOString();
    const pending = { id: "local-" + Math.random().toString(36).slice(2), body, createdAt: now, updatedAt: now, saving: true, local: true };
    if (isShared) pending.author = localAuthor();
    c.pendingReplies = [...(c.pendingReplies || []), pending];
    render();
    inputDrafts.delete(key);
    try {
      const payload = await api("POST", "/comments/" + encodeURIComponent(c.id) + "/replies", isShared ? { body, authorName } : { body });
      if (payload && validComment(payload.comment)) applyServer(c, payload.comment);
      if (payload && payload.reply) rememberAuthor(payload.reply.author);
    } catch (error) {
      state.replying = { id: c.id, where };
      inputDrafts.set(key, { value: body, start: body.length, end: body.length, focus: true });
      toast("Reply not sent: " + errorText(error));
    }
    c.pendingReplies = (c.pendingReplies || []).filter((r) => r !== pending);
    render();
  }

  async function saveReplyEdit(c, r, form) {
    const field = form.querySelector("[data-required]");
    const body = field ? field.value.trim() : "";
    state.editingReply = null;
    inputDrafts.delete("reply-edit:" + r.id);
    if (!body || body === r.body) {
      render();
      return;
    }
    const previous = r.body;
    r.body = body;
    c.saving = true;
    render();
    try {
      const payload = await api("PATCH", "/comments/" + encodeURIComponent(c.id) + "/replies/" + encodeURIComponent(r.id), { body });
      if (payload && validComment(payload.comment)) applyServer(c, payload.comment);
    } catch (error) {
      r.body = previous;
      toast("Reply not saved: " + errorText(error));
    }
    c.saving = false;
    render();
  }

  async function deleteReply(c, r) {
    c.saving = true;
    render();
    try {
      const payload = await api("DELETE", "/comments/" + encodeURIComponent(c.id) + "/replies/" + encodeURIComponent(r.id));
      if (payload && validComment(payload.comment)) applyServer(c, payload.comment);
      else c.replies = (c.replies || []).filter((x) => x.id !== r.id);
      toast("Reply deleted");
    } catch (error) {
      toast("Reply not deleted: " + errorText(error));
    }
    c.saving = false;
    render();
  }

  // Deletion waits out the undo window so Undo never has to recreate a comment.
  function deleteComment(id) {
    const index = state.comments.findIndex((c) => c.id === id);
    if (index === -1) return;
    const [removed] = state.comments.splice(index, 1);
    pushHighlights();
    render({ bump: true });
    const pending = { comment: removed, index, timer: 0 };
    pending.timer = setTimeout(() => commitDelete(pending, false), UNDO_MS);
    pendingDeletes.set(removed.id, pending);
    toast("Comment deleted", {
      action: "Undo",
      duration: UNDO_MS,
      onAction: () => {
        clearTimeout(pending.timer);
        pendingDeletes.delete(removed.id);
        state.comments.splice(Math.min(pending.index, state.comments.length), 0, removed);
        pushHighlights();
        render({ bump: true });
      },
    });
  }

  async function commitDelete(pending, keepalive) {
    pendingDeletes.delete(pending.comment.id);
    try {
      await api("DELETE", "/comments/" + encodeURIComponent(pending.comment.id), undefined, keepalive);
    } catch (error) {
      if (keepalive) return;
      state.comments.splice(Math.min(pending.index, state.comments.length), 0, pending.comment);
      pushHighlights();
      render({ bump: true });
      toast("Delete failed: " + errorText(error));
    }
  }

  // ---- toast ----
  let toastTimer = 0;
  function toast(text, options) {
    document.querySelector(".pb-toast")?.remove();
    const el = document.createElement("div");
    el.className = "pb-toast pb-review";
    el.setAttribute("role", "status");
    el.append(text);
    if (options && options.action) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = options.action;
      b.addEventListener("click", () => {
        options.onAction();
        el.remove();
      });
      el.append(b);
    }
    document.body.append(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), (options && options.duration) || 2200);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {}
      area.remove();
      return ok;
    }
  }

  // ---- messages from the frame ----
  window.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return;
    if (event.origin !== (config.frameOrigin || "null")) return;
    const msg = event.data;
    if (!msg || !isString(msg.type)) return;
    switch (msg.type) {
      case "pb:ready":
        state.frameReady = true;
        state.frameIsEntry = isString(msg.path) && samePath(msg.path, config.framePath);
        state.described = false;
        state.decisionDesc = [];
        state.jumpMissing.clear();
        if (!state.frameIsEntry) {
          hideAffordance();
          closeComposer(false);
          closePopover();
          for (const c of state.comments) {
            c.found = null;
            if (c.anchor) c.anchorState = undefined;
          }
        }
        syncFrame();
        render();
        break;
      case "pb:decisions":
        if (isShared || !state.frameIsEntry || !Array.isArray(msg.decisions)) break;
        state.decisionDesc = msg.decisions.filter((d) => d && isString(d.id) && isString(d.question) && Array.isArray(d.controls) && d.values && typeof d.values === "object");
        state.described = true;
        for (const d of state.decisionDesc) {
          const rec = state.decisions.get(d.id);
          if (rec) rec.notOffered = Array.isArray(d.notOffered) ? d.notOffered : [];
        }
        render();
        break;
      case "pb:decision-input": {
        if (isShared || !state.frameIsEntry || !msg.values || typeof msg.values !== "object") break;
        const view = decisionViews().find((v) => v.id === msg.id && !v.orphaned);
        if (!view) break;
        const rec = state.decisions.get(msg.id);
        const values = { ...view.values };
        for (const c of view.controls) if (c.name in msg.values) values[c.name] = msg.values[c.name];
        const kept = rec ? rec.notOffered : [];
        for (const name of kept) if (name !== msg.name && name in rec.values) values[name] = rec.values[name];
        // A text field's change event repeats its last input on blur. Re-rendering then would
        // replace the panel button the reader is clicking between mousedown and mouseup.
        if (rec && rec.interacted && view.controls.every((c) => sameValue(rec.values[c.name], values[c.name]))) break;
        const updated = recordFrom({ ...view, values }, kept.filter((name) => name !== msg.name));
        scheduleDecisionSave(updated, DECISION_SAVE_DELAY_MS);
        break;
      }
      case "pb:selection": {
        if (!state.frameIsEntry) break;
        const sel = parseSelection(msg);
        if (!composer.hidden) {
          if (sel && state.draft && sel.anchor.quote === state.draft.anchor.quote) {
            state.draft = { ...state.draft, rect: sel.rect, end: sel.end };
            positionFloating(composer, state.draft);
          }
          break;
        }
        if (sel) dismissPopover();
        state.selection = sel;
        if (sel) placeAffordance(sel);
        else hideAffordance();
        break;
      }
      case "pb:tab": {
        if (!state.frameIsEntry || !composer.hidden) break;
        const sel = parseSelection(msg);
        if (!sel) break;
        state.selection = sel;
        placeAffordance(sel);
        (selectViaFab() ? fab : affordance).focus({ preventScroll: true });
        break;
      }
      case "pb:resolved": {
        if (!state.frameIsEntry || !Array.isArray(msg.results)) break;
        let changed = false;
        for (const r of msg.results) {
          const c = state.comments.find((x) => r && x.id === r.id);
          if (!c || !c.anchor) continue;
          const next = r.state === "found" || r.state === "elsewhere" || r.state === "missing" ? r.state : r.found === true ? "found" : "missing";
          const start = next === "found" && Number.isFinite(r.start) ? r.start : null;
          if (next === "found") state.jumpMissing.delete(c.id);
          if (c.anchorState === next && c.start === start && c.found === (next === "found")) continue;
          c.anchorState = next;
          c.found = next === "found";
          c.start = start;
          changed = true;
        }
        if (changed) render();
        break;
      }
      case "pb:jump-result": {
        const c = state.comments.find((x) => x.id === msg.id);
        if (!c || !c.anchor) break;
        if (msg.ok === true) {
          state.jumpMissing.delete(c.id);
          break;
        }
        if (c.anchorState !== "found") state.jumpMissing.add(c.id);
        render();
        toast(c.anchor.hash ? "Text not found in " + c.anchor.hash : "Text not found in this view");
        break;
      }
      case "pb:highlight-click": {
        if (!state.frameIsEntry) break;
        const ids = Array.isArray(msg.ids) && msg.ids.length ? msg.ids.filter(isString) : isString(msg.id) ? [msg.id] : [];
        if (ids.length && msg.rect) openPopover(ids, msg.rect, msg.end || null);
        else dismissPopover();
        break;
      }
      case "pb:active-rect": {
        if (!state.popover || msg.id !== state.popover.id || !msg.rect || mobile()) break;
        if (msg.visible === false) {
          dismissPopover();
          break;
        }
        state.popover.rect = msg.rect;
        state.popover.end = msg.end || null;
        positionFloating(popover, state.popover);
        break;
      }
    }
  });

  frame.addEventListener("load", () => {
    state.frameReady = false;
    frame.contentWindow?.postMessage({ type: "pb:ping" }, FRAME_TARGET);
  });

  // ---- wiring ----
  affordance.addEventListener("click", () => state.selection && openComposer(state.selection, ""));
  composerText.addEventListener("input", writeDraft);
  composerSave.addEventListener("click", saveFromComposer);
  $("pb-composer-cancel").addEventListener("click", () => closeComposer(true));
  $("pb-general-btn").addEventListener("click", openGeneral);
  $("pb-general-save").addEventListener("click", saveGeneral);
  $("pb-general-cancel").addEventListener("click", () => {
    closeGeneral();
    $("pb-general-btn").focus();
  });
  document.addEventListener("input", (e) => {
    const form = e.target instanceof Element ? e.target.closest(".pb-form") : null;
    if (form && form.closest(".pb-review")) syncForm(form);
  });

  // Ctrl/Cmd+Enter submits a form and Escape cancels it. Enter in a name field moves on to the
  // body, or submits when the body is already written.
  function onFormKeydown(e) {
    const form = e.target instanceof Element ? e.target.closest(".pb-form") : null;
    if (!form || !e.target.matches("textarea, input")) return false;
    const submit = () => {
      const b = form.querySelector("[data-submit]");
      if (b && !b.disabled) b.click();
    };
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      form.querySelector("[data-cancel]")?.click();
      return true;
    }
    if (e.key !== "Enter" || e.shiftKey) return false;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      submit();
      return true;
    }
    if (e.target.tagName !== "INPUT") return false;
    e.preventDefault();
    const next = form.querySelector("textarea, input:not([data-name])");
    if (e.target.matches("[data-name]") && next && !next.value.trim()) next.focus();
    else submit();
    return true;
  }
  for (const host of [composer, general]) host.addEventListener("keydown", onFormKeydown);

  if (ident) {
    ident.addEventListener("click", (e) => {
      const act = e.target instanceof Element ? e.target.closest("[data-act]")?.dataset.act : null;
      if (act === "ident-edit") {
        state.editingName = true;
        inputDrafts.delete("ident-name");
        pendingFocus = "ident-name";
        renderIdent();
      } else if (act === "ident-save") {
        const input = ident.querySelector("[data-name]");
        if (!input || !setAuthorName(input.value)) return;
        state.editingName = false;
        inputDrafts.delete("ident-name");
        render();
        ident.querySelector(".pb-identbtn")?.focus();
      } else if (act === "ident-cancel") {
        state.editingName = false;
        inputDrafts.delete("ident-name");
        renderIdent();
        ident.querySelector(".pb-identbtn")?.focus();
      }
    });
    ident.addEventListener("keydown", onFormKeydown);
  }

  if (filters) {
    filters.addEventListener("click", (e) => {
      const chip = e.target instanceof Element ? e.target.closest("[data-filter]") : null;
      if (!chip || chip.dataset.filter === state.filter) return;
      state.filter = chip.dataset.filter;
      closePopover();
      pushHighlights();
      render();
      filters.querySelector('[data-filter="' + CSS.escape(state.filter) + '"]')?.focus();
    });
  }

  const panelToggle = () => (mobile() ? fab : $("pb-count-btn"));
  $("pb-count-btn").addEventListener("click", () => setPanel(!state.panelOpen));
  fab.addEventListener("click", () => {
    if (fab.classList.contains("selecting") && state.selection) openComposer(state.selection, "");
    else setPanel(true);
  });
  $("pb-panel-close").addEventListener("click", () => {
    setPanel(false);
    panelToggle().focus();
  });
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented && state.editingId === null && e.target.tagName !== "TEXTAREA" && e.target.tagName !== "INPUT") {
      setPanel(false);
      panelToggle().focus();
    }
  });
  $("pb-panel-count").addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target.closest("[data-sect]") : null;
    if (!target) return;
    if (state.view === "preview") $("pb-preview-back").click();
    const heading = list.querySelector('.pb-sect[data-sect="' + target.dataset.sect + '"]');
    if (!heading) {
      list.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion:reduce)").matches ? "auto" : "smooth" });
      return;
    }
    const top = heading === list.firstElementChild ? 0 : list.scrollTop + heading.getBoundingClientRect().top - list.getBoundingClientRect().top - 6;
    list.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion:reduce)").matches ? "auto" : "smooth" });
  });

  function onCardClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const row = target.closest(".pb-drow");
    const act = target.closest("[data-act]")?.dataset.act;
    if (row) {
      if (target.closest(".q") || act === "jump-decision") {
        send({ type: "pb:jump-decision", id: row.dataset.id });
        if (mobile()) setPanel(false);
      } else if (act === "keep") {
        keepRecommendation(row.dataset.id);
        focusCard(row.dataset.id);
      }
      return;
    }
    const cardEl = target.closest(".pb-card");
    if (!cardEl) return;
    const c = state.comments.find((x) => x.id === cardEl.dataset.id);
    if (!c) return;
    const where = cardEl.closest("#pb-popover") ? "popover" : "list";
    const form = target.closest(".pb-form");
    const rid = target.closest("[data-rid]")?.dataset.rid;
    const r = rid ? [...(c.replies || [])].find((x) => x.id === rid) : null;
    if (target.closest(".pb-quote")) return jumpTo(c.id);
    switch (act) {
      case "jump":
        jumpTo(c.id);
        break;
      case "edit":
        state.editingId = c.id;
        state.editingIn = where;
        state.editDraft = { id: c.id, value: c.body, start: c.body.length, end: c.body.length, focus: true };
        render();
        break;
      case "edit-cancel":
        state.editingId = state.editingIn = null;
        render();
        focusCard(c.id);
        break;
      case "edit-save":
        commitEdit(cardEl, c);
        break;
      case "delete":
        deleteComment(c.id);
        break;
      case "reply":
        openInline("reply", c, where);
        break;
      case "reply-cancel":
        state.replying = null;
        render();
        inputDrafts.delete("reply-body:" + c.id);
        focusCard(c.id);
        break;
      case "reply-send":
        if (form) sendReply(c, form, where);
        break;
      case "reopen":
        if (isShared) openInline("reopen", c, where);
        else reopen(c, "");
        break;
      case "reopen-cancel":
        state.reopening = null;
        render();
        inputDrafts.delete("reopen-body:" + c.id);
        focusCard(c.id);
        break;
      case "reopen-send": {
        if (!form || !takeName(form)) break;
        const reason = form.querySelector("input:not([data-name])")?.value.trim() || "";
        state.reopening = null;
        reopen(c, reason);
        break;
      }
      case "reply-edit":
        if (!r) break;
        state.editingReply = { cid: c.id, rid: r.id, where };
        inputDrafts.set("reply-edit:" + r.id, { value: r.body, start: r.body.length, end: r.body.length, focus: true });
        render();
        break;
      case "reply-edit-cancel":
        state.editingReply = null;
        if (rid) inputDrafts.delete("reply-edit:" + rid);
        render();
        break;
      case "reply-edit-save":
        if (r && form) saveReplyEdit(c, r, form);
        break;
      case "reply-delete":
        if (r) deleteReply(c, r);
        break;
      case "retry":
        Object.assign(c, { saving: true, failed: false });
        render();
        submitComment(c, null);
        break;
      case "discard":
        state.comments = state.comments.filter((x) => x !== c);
        pushHighlights();
        render({ bump: true });
        break;
      case "expand":
        if (state.expanded.has(c.id)) state.expanded.delete(c.id);
        else state.expanded.add(c.id);
        render();
        focusCard(c.id);
        break;
    }
  }
  function onCardKeydown(e) {
    if (onFormKeydown(e)) return;
    if (e.target.tagName !== "TEXTAREA" || !e.target.closest(".edit")) return;
    const cardEl = e.target.closest(".pb-card");
    const c = cardEl && state.comments.find((x) => x.id === cardEl.dataset.id);
    if (!c) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      commitEdit(cardEl, c);
    } else if (e.key === "Escape") {
      e.preventDefault();
      state.editingId = state.editingIn = null;
      render();
      focusCard(c.id);
    }
  }
  for (const host of [list, popover]) {
    host.addEventListener("click", onCardClick);
    host.addEventListener("keydown", onCardKeydown);
  }
  popover.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    closePopover();
    frame.focus();
  });
  document.addEventListener("pointerdown", (e) => {
    if (state.popover && !(e.target instanceof Node && popover.contains(e.target))) dismissPopover();
  });
  list.addEventListener("focusin", syncActive);
  list.addEventListener("focusout", () => setTimeout(syncActive));

  copyButton?.addEventListener("click", async () => {
    const ok = await copyText(responseMarkdown());
    const n = state.comments.filter(inResponse).length;
    const d = decisionViews().filter((v) => statusOf(v) !== "untouched").length;
    const parts = [d ? plural(d, "decision") : "", n ? plural(n, "comment") : ""].filter(Boolean).join(" and ");
    toast(ok ? "Copied " + parts + " as Markdown" : "Clipboard blocked \\u2014 copy from the preview");
    if (!ok) {
      state.view = "preview";
      previewButton.textContent = "Comments";
      render();
    }
  });
  previewButton?.addEventListener("click", () => {
    state.view = state.view === "preview" ? "list" : "preview";
    previewButton.textContent = state.view === "preview" ? "Comments" : "Preview";
    render();
    if (state.view === "preview") $("pb-preview-text").focus();
  });
  $("pb-preview-back").addEventListener("click", (e) => {
    const hadFocus = document.activeElement === e.currentTarget;
    state.view = "list";
    if (previewButton) previewButton.textContent = "Preview";
    render();
    if (hadFocus) previewButton?.focus();
  });

  window.addEventListener("resize", () => {
    if (state.draft) positionFloating(composer, state.draft);
    if (state.popover) positionFloating(popover, state.popover);
    if ((!affordance.hidden || fab.classList.contains("selecting")) && state.selection) placeAffordance(state.selection);
  });

  window.addEventListener("pagehide", () => {
    for (const pending of [...pendingDeletes.values()]) {
      clearTimeout(pending.timer);
      commitDelete(pending, true);
    }
    // dirty covers both a pending debounce and a change queued behind an in-flight save. The
    // keepalive write carries the highest sequence, so an older request landing later is ignored.
    for (const rec of state.decisions.values()) {
      if (!rec.dirty) continue;
      clearTimeout(rec.saveTimer);
      rec.saveTimer = 0;
      putDecision(rec, true);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!isShared) return;
    if (document.hidden) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    } else poll();
  });

  // ---- mobile keyboard docking ----
  // iOS Safari ignores interactive-widget and shrinks only the visual viewport, leaving
  // bottom-fixed sheets behind the keyboard. Pin the focused sheet to the visual viewport.
  const vv = window.visualViewport;
  let docked = null;
  const dockObserver = new MutationObserver(() => updateDock());
  function updateDock() {
    if (!docked) return;
    const field = document.activeElement;
    if (docked.hidden || !mobile() || !docked.contains(field) || !field.matches("textarea, input")) return undock();
    docked.style.bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop) + "px";
    if (docked === panel) docked.style.maxHeight = Math.min(window.innerHeight * 0.62, vv.height - 24) + "px";
    if (document.scrollingElement.scrollTop) document.scrollingElement.scrollTop = 0;
  }
  function undock() {
    if (!docked) return;
    docked.style.removeProperty("bottom");
    docked.style.removeProperty("max-height");
    docked = null;
    dockObserver.disconnect();
    vv.removeEventListener("resize", updateDock);
    vv.removeEventListener("scroll", updateDock);
  }
  document.addEventListener("focusin", (e) => {
    if (!vv || !mobile() || !(e.target instanceof Element) || !e.target.matches("textarea, input")) return;
    const sheet = e.target.closest("#pb-composer, #pb-panel, #pb-popover");
    if (!sheet) return;
    if (docked !== sheet) {
      undock();
      docked = sheet;
      dockObserver.observe(sheet, { attributes: true, attributeFilter: ["hidden"] });
      vv.addEventListener("resize", updateDock);
      vv.addEventListener("scroll", updateDock);
    }
    updateDock();
  });
  document.addEventListener("focusout", () => setTimeout(updateDock));

  // ---- desktop panel resize ----
  let panelWidthPref = Number(stored("session", PANEL_KEY)) || null;
  const panelMax = () => Math.max(PANEL_MIN, Math.min(640, Math.round(window.innerWidth * 0.5)));
  function applyPanelWidth() {
    const width = Math.round(Math.min(Math.max(panelWidthPref ?? PANEL_MIN, PANEL_MIN), panelMax()));
    if (panelWidthPref === null) panel.style.removeProperty("--pb-panel-w");
    else panel.style.setProperty("--pb-panel-w", width + "px");
    resizer.setAttribute("aria-valuemin", String(PANEL_MIN));
    resizer.setAttribute("aria-valuemax", String(panelMax()));
    resizer.setAttribute("aria-valuenow", String(width));
  }
  function setPanelWidth(width) {
    panelWidthPref = width === null ? null : Math.round(Math.min(Math.max(width, PANEL_MIN), panelMax()));
    store("session", PANEL_KEY, panelWidthPref === null ? null : String(panelWidthPref));
    applyPanelWidth();
  }
  resizer.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = Number(resizer.getAttribute("aria-valuenow"));
    const move = (ev) => setPanelWidth(startWidth + startX - ev.clientX);
    resizer.setPointerCapture(e.pointerId);
    document.body.classList.add("pb-resizing");
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener(
      "lostpointercapture",
      () => {
        resizer.removeEventListener("pointermove", move);
        document.body.classList.remove("pb-resizing");
      },
      { once: true },
    );
  });
  resizer.addEventListener("dblclick", () => setPanelWidth(null));
  resizer.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 64 : 16;
    const current = Number(resizer.getAttribute("aria-valuenow"));
    if (e.key === "ArrowLeft") setPanelWidth(current + step);
    else if (e.key === "ArrowRight") setPanelWidth(current - step);
    else if (e.key === "Home") setPanelWidth(null);
    else if (e.key === "End") setPanelWidth(panelMax());
    else return;
    e.preventDefault();
  });
  window.addEventListener("resize", applyPanelWidth);
  applyPanelWidth();

  if (isShared && savedAuthorKey()) {
    myAuthorId = stored("local", AUTHOR_ID_KEY);
    deriveAuthorId();
  }
  render();
  if (isShared) poll();
  else refresh(true);
  frame.contentWindow?.postMessage({ type: "pb:ping" }, FRAME_TARGET);
`;
