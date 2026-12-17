// Runs inside the same-origin PDF.js viewer iframe (/pdfjs/web/viewer.html).
// Receives citation activation commands from the PageBin viewer shell, resolves
// text or region excerpts against PDF.js pages, renders highlight overlays, and
// reports user text selections for one-click citation link copying.
// oxlint-disable anti-slop/no-runtime-typeof
import { CITATION_LIMITS } from "../shared/citations.ts";
import { locatePdfQuote, locatePdfQuoteAcrossPages } from "../shared/pdf-match.ts";

if (window.parent !== window) {
  const ORIGIN = window.location.origin;
  const SCANNED_MIN_ALNUM = 10;
  const SELECTION_CONTEXT = 48;
  const SELECTION_DEBOUNCE_MS = 120;

  let app = null;
  let documentReady = false;
  let activationSeq = 0;
  let activeCitation = null;
  // Map<pageNumber, Array<{ kind: "text" | "region", quote?: string, prefix?: string, suffix?: string, rect?: { x, y, w, h } }>>
  let pageTargets = new Map();
  let pendingScrollPage = null;
  let pendingScrollSmooth = false;
  let pageTextCache = new Map();
  let selectionTimer = null;

  function post(message) {
    window.parent.postMessage(message, ORIGIN);
  }

  function clampPage(page, numPages) {
    if (typeof page !== "number" || !Number.isFinite(page)) return 1;

    return Math.min(numPages, Math.max(1, Math.trunc(page)));
  }

  function buildTextFromContentItems(items) {
    let out = "";

    for (const item of items) {
      if (item && typeof item.str === "string") {
        out += item.str;

        if (item.hasEOL) out += "\n";
      }
    }

    return out;
  }

  async function getPageText(pdfDocument, pageNumber) {
    if (pageTextCache.has(pageNumber)) return pageTextCache.get(pageNumber);

    const page = await pdfDocument.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = buildTextFromContentItems(content.items);

    pageTextCache.set(pageNumber, text);

    return text;
  }

  function countAlnum(text) {
    const matches = text.match(/[\p{L}\p{N}]/gu);

    return matches ? matches.length : 0;
  }

  function clearAllLayers() {
    for (const layer of document.querySelectorAll(".pb-cite-layer")) {
      layer.remove();
    }
  }

  function getPageDiv(pageNumber) {
    return document.querySelector(`.page[data-page-number="${pageNumber}"]`);
  }

  function ensureLayer(pageDiv) {
    let layer = pageDiv.querySelector(":scope > .pb-cite-layer");

    if (!layer) {
      layer = document.createElement("div");
      layer.className = "pb-cite-layer";
      layer.setAttribute("aria-hidden", "true");
      pageDiv.appendChild(layer);
    }

    layer.textContent = "";

    return layer;
  }

  function walkTextLayer(textLayerDiv) {
    const segments = [];
    let raw = "";

    const visit = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue || "";

        if (value.length > 0) {
          const start = raw.length;

          raw += value;
          segments.push({ node, start, end: raw.length });
        }

        return;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName;

      if (tag === "BR") {
        raw += "\n";

        return;
      }

      for (let child = node.firstChild; child; child = child.nextSibling) {
        visit(child);
      }

      if (tag === "DIV" || tag === "P") {
        if (raw.length > 0 && !raw.endsWith("\n")) raw += "\n";
      }
    };

    visit(textLayerDiv);

    return { raw, segments };
  }

  function mergeLineRects(rects) {
    const valid = rects.filter((rect) => rect.width >= 1 && rect.height >= 1);

    if (valid.length <= 1) return valid;

    valid.sort((a, b) => (Math.abs(a.top - b.top) > 3 ? a.top - b.top : a.left - b.left));

    const merged = [];

    for (const rect of valid) {
      const prev = merged[merged.length - 1];

      if (
        prev &&
        Math.abs(rect.top - prev.top) <= Math.max(4, prev.height * 0.45) &&
        Math.abs(rect.bottom - prev.bottom) <= Math.max(4, prev.height * 0.45) &&
        rect.left <= prev.right + 6
      ) {
        const left = Math.min(prev.left, rect.left);
        const top = Math.min(prev.top, rect.top);
        const right = Math.max(prev.right, rect.right);
        const bottom = Math.max(prev.bottom, rect.bottom);

        merged[merged.length - 1] = {
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top,
        };
      } else {
        merged.push({
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        });
      }
    }

    return merged;
  }

  function computeTextHighlightRects(pageDiv, target) {
    const textLayerDiv = pageDiv.querySelector(".textLayer");

    if (!textLayerDiv) return null;

    const { raw, segments } = walkTextLayer(textLayerDiv);

    if (segments.length === 0) return [];

    const match = locatePdfQuote(raw, target.quote, target.prefix || "", target.suffix || "");

    if (!match) return [];

    const pageRect = pageDiv.getBoundingClientRect();

    if (pageRect.width <= 0 || pageRect.height <= 0) return [];

    const clientRects = [];

    for (const seg of segments) {
      if (seg.end <= match.start || seg.start >= match.end) continue;

      const localStart = Math.max(0, match.start - seg.start);
      const localEnd = Math.min(seg.node.nodeValue.length, match.end - seg.start);

      if (localEnd <= localStart) continue;

      const range = document.createRange();

      range.setStart(seg.node, localStart);
      range.setEnd(seg.node, localEnd);

      for (const rect of range.getClientRects()) {
        clientRects.push(rect);
      }
    }

    const merged = mergeLineRects(clientRects);
    const padY = 1.5;
    const padX = 2;

    return merged.map((rect) => {
      const left = Math.max(0, rect.left - pageRect.left - padX);
      const top = Math.max(0, rect.top - pageRect.top - padY);
      const width = Math.min(pageRect.width - left, rect.width + padX * 2);
      const height = Math.min(pageRect.height - top, rect.height + padY * 2);

      return {
        x: left / pageRect.width,
        y: top / pageRect.height,
        w: width / pageRect.width,
        h: height / pageRect.height,
      };
    });
  }

  function appendMark(layer, rect, isRegion, pulse) {
    const el = document.createElement("div");

    el.className = isRegion ? "pb-cite-mark pb-cite-region" : "pb-cite-mark";

    if (pulse) el.classList.add("pb-cite-pulse");

    el.style.left = `${(rect.x * 100).toFixed(4)}%`;
    el.style.top = `${(rect.y * 100).toFixed(4)}%`;
    el.style.width = `${(rect.w * 100).toFixed(4)}%`;
    el.style.height = `${(rect.h * 100).toFixed(4)}%`;
    layer.appendChild(el);

    return el;
  }

  function scrollHighlightIntoView(pageDiv, smooth) {
    const container = document.getElementById("viewerContainer");
    const firstMark = pageDiv.querySelector(".pb-cite-layer .pb-cite-mark");

    if (!container || !firstMark) return false;

    const containerRect = container.getBoundingClientRect();
    const markRect = firstMark.getBoundingClientRect();

    if (markRect.width === 0 && markRect.height === 0) return false;

    const desiredOffset = Math.min(containerRect.height * 0.28, 220);
    const targetTop = container.scrollTop + (markRect.top - containerRect.top) - desiredOffset;

    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: smooth ? "smooth" : "auto",
    });

    return true;
  }

  function renderPageHighlights(pageNumber, pulse = false) {
    const targets = pageTargets.get(pageNumber);
    const pageDiv = getPageDiv(pageNumber);

    if (!pageDiv) return false;

    if (!targets || targets.length === 0) {
      const existing = pageDiv.querySelector(":scope > .pb-cite-layer");

      if (existing) existing.remove();

      return false;
    }

    const layer = ensureLayer(pageDiv);
    let renderedCount = 0;

    for (const target of targets) {
      if (target.kind === "region") {
        appendMark(layer, target.rect, true, pulse);
        renderedCount += 1;
        continue;
      }

      const rects = computeTextHighlightRects(pageDiv, target);

      if (rects && rects.length > 0) {
        for (const rect of rects) {
          appendMark(layer, rect, false, pulse);
          renderedCount += 1;
        }
      }
    }

    if (renderedCount === 0) {
      layer.remove();

      return false;
    }

    if (pendingScrollPage === pageNumber) {
      const smooth = pendingScrollSmooth;

      pendingScrollPage = null;
      pendingScrollSmooth = false;
      requestAnimationFrame(() => {
        scrollHighlightIntoView(pageDiv, smooth);
      });
    }

    return true;
  }

  function pulseActiveHighlight(smooth = true) {
    if (pageTargets.size === 0) {
      if (activeCitation && typeof activeCitation.resolvedPage === "number") {
        app.pdfViewer.scrollPageIntoView({ pageNumber: activeCitation.resolvedPage });
      }

      return;
    }

    const firstPage = Math.min(...pageTargets.keys());
    const pageDiv = getPageDiv(firstPage);

    pendingScrollPage = firstPage;
    pendingScrollSmooth = smooth;

    if (pageDiv && renderPageHighlights(firstPage, true)) {
      return;
    }

    app.pdfViewer.scrollPageIntoView({ pageNumber: firstPage });
  }

  function addPageTarget(pageNumber, target) {
    const list = pageTargets.get(pageNumber) ?? [];

    list.push(target);
    pageTargets.set(pageNumber, list);
  }

  async function resolveAndActivate(citation, smooth = false) {
    const seq = ++activationSeq;

    activeCitation = null;
    pageTargets = new Map();
    pendingScrollPage = null;
    pendingScrollSmooth = false;
    clearAllLayers();

    if (!app?.pdfDocument || !citation) return;

    const pdfDocument = app.pdfDocument;
    const numPages = pdfDocument.numPages;

    const citedPage =
      typeof citation.page === "number" && Number.isFinite(citation.page)
        ? clampPage(citation.page, numPages)
        : undefined;

    const hasRects = Array.isArray(citation.rects) && citation.rects.length > 0;
    const hasQuote = typeof citation.quote === "string" && citation.quote.trim().length > 0;

    if (hasRects) {
      for (const rect of citation.rects) {
        const pageNum = clampPage(rect.page, numPages);

        addPageTarget(pageNum, { kind: "region", rect });
      }
    }

    let status = hasRects ? "region" : "page-only";
    let matchedPage = citedPage ?? (hasRects ? clampPage(citation.rects[0].page, numPages) : 1);

    let matchedEndPage =
      typeof citation.endPage === "number" && citation.endPage > matchedPage
        ? clampPage(citation.endPage, numPages)
        : matchedPage;

    let relocated = false;
    let strategy = null;
    let scannedPage = false;

    if (hasQuote) {
      const quote = citation.quote.trim();
      const prefix = typeof citation.prefix === "string" ? citation.prefix : "";
      const suffix = typeof citation.suffix === "string" ? citation.suffix : "";

      let docMatch = null;

      // Fast path: check citedPage (and citedPage + 1) first before scanning the whole PDF.
      if (citedPage !== undefined) {
        const firstText = await getPageText(pdfDocument, citedPage);

        if (seq !== activationSeq) return;

        const quickPages = [{ page: citedPage, text: firstText }];

        if (citedPage < numPages) {
          const nextText = await getPageText(pdfDocument, citedPage + 1);

          if (seq !== activationSeq) return;
          quickPages.push({ page: citedPage + 1, text: nextText });
        }

        docMatch = locatePdfQuoteAcrossPages(quickPages, quote, prefix, suffix, citedPage);
      }

      if (!docMatch) {
        const allPages = [];

        for (let pageNum = 1; pageNum <= numPages; pageNum += 1) {
          const text = await getPageText(pdfDocument, pageNum);

          if (seq !== activationSeq) return;
          allPages.push({ page: pageNum, text });
        }

        docMatch = locatePdfQuoteAcrossPages(allPages, quote, prefix, suffix, citedPage);
      }

      if (docMatch) {
        status = hasRects ? "matched-with-region" : "matched";
        matchedPage = docMatch.startPage;
        matchedEndPage = docMatch.endPage;
        relocated = citedPage !== undefined && docMatch.startPage !== citedPage;
        strategy = docMatch.strategy;

        for (const span of docMatch.spans) {
          const pageText = await getPageText(pdfDocument, span.page);

          if (seq !== activationSeq) return;

          const slice = pageText.slice(span.start, span.end).trim();

          const spanPrefix =
            span.page === docMatch.startPage
              ? prefix || pageText.slice(Math.max(0, span.start - 40), span.start)
              : "";

          const spanSuffix =
            span.page === docMatch.endPage ? suffix || pageText.slice(span.end, span.end + 40) : "";

          if (slice) {
            addPageTarget(span.page, {
              kind: "text",
              quote: slice,
              prefix: spanPrefix,
              suffix: spanSuffix,
            });
          }
        }
      } else if (!hasRects) {
        const checkPage = citedPage ?? 1;
        const pageText = await getPageText(pdfDocument, checkPage);

        if (seq !== activationSeq) return;

        scannedPage = countAlnum(pageText) < SCANNED_MIN_ALNUM;
        status = scannedPage ? "scanned" : "not-found";
        matchedPage = checkPage;
        matchedEndPage =
          typeof citation.endPage === "number" && citation.endPage > checkPage
            ? clampPage(citation.endPage, numPages)
            : checkPage;
      }
    }

    activeCitation = {
      id: citation.id ?? null,
      resolvedPage: matchedPage,
    };

    pendingScrollPage = pageTargets.has(matchedPage) ? matchedPage : null;
    pendingScrollSmooth = smooth;

    app.pdfViewer.scrollPageIntoView({ pageNumber: matchedPage });

    for (const pageNum of pageTargets.keys()) {
      renderPageHighlights(pageNum, pageNum === matchedPage);
    }

    post({
      type: "pb-pdf:resolved",
      id: citation.id ?? null,
      status,
      matchedPage,
      matchedEndPage: matchedEndPage > matchedPage ? matchedEndPage : undefined,
      citedPage,
      relocated,
      strategy,
      scannedPage,
      numPages,
    });
  }

  function emitSelection() {
    const selection = window.getSelection();

    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      post({ type: "pb-pdf:selection", selection: null });

      return;
    }

    const range = selection.getRangeAt(0);

    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;

    const textLayer = startEl?.closest(".textLayer");
    const pageDiv = textLayer?.closest(".page[data-page-number]");

    if (!textLayer || !pageDiv) {
      post({ type: "pb-pdf:selection", selection: null });

      return;
    }

    const page = Number(pageDiv.dataset.pageNumber);

    if (!Number.isSafeInteger(page) || page < 1) {
      post({ type: "pb-pdf:selection", selection: null });

      return;
    }

    const rawSelection = selection.toString().replace(/\s+/g, " ").trim();

    if (!rawSelection) {
      post({ type: "pb-pdf:selection", selection: null });

      return;
    }

    const quote = rawSelection.slice(0, CITATION_LIMITS.quote);
    const { raw, segments } = walkTextLayer(textLayer);
    let selStart = -1;
    let selEnd = -1;

    for (const seg of segments) {
      if (seg.node === range.startContainer) selStart = seg.start + range.startOffset;

      if (seg.node === range.endContainer) selEnd = seg.start + range.endOffset;
    }

    let prefix = "";
    let suffix = "";

    if (selStart >= 0 && selEnd >= selStart) {
      prefix = raw
        .slice(Math.max(0, selStart - SELECTION_CONTEXT), selStart)
        .replace(/\s+/g, " ")
        .trim();
      suffix = raw
        .slice(selEnd, selEnd + SELECTION_CONTEXT)
        .replace(/\s+/g, " ")
        .trim();
    }

    const rect = range.getBoundingClientRect();

    if (rect.width === 0 && rect.height === 0) {
      post({ type: "pb-pdf:selection", selection: null });

      return;
    }

    post({
      type: "pb-pdf:selection",
      selection: {
        page,
        quote,
        prefix: prefix || undefined,
        suffix: suffix || undefined,
        rect: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
      },
    });
  }

  function scheduleSelectionEmit() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(emitSelection, SELECTION_DEBOUNCE_MS);
  }

  async function notifyReady() {
    if (!app?.pdfDocument) return;

    documentReady = true;
    const labels = await app.pdfDocument.getPageLabels().catch(() => null);

    post({
      type: "pb-pdf:ready",
      numPages: app.pdfDocument.numPages,
      pageLabels: Array.isArray(labels) ? labels : null,
    });
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== ORIGIN || event.source !== window.parent) return;

    const data = event.data;

    if (!data || typeof data.type !== "string") return;

    switch (data.type) {
      case "pb-pdf:ping":
        if (documentReady) void notifyReady();
        break;
      case "pb-pdf:activate":
        void resolveAndActivate(data.citation, Boolean(data.smooth));
        break;
      case "pb-pdf:jump":
        pulseActiveHighlight(true);
        break;
      case "pb-pdf:clear":
        activationSeq += 1;
        activeCitation = null;
        pageTargets = new Map();
        pendingScrollPage = null;
        clearAllLayers();
        break;
      case "pb-pdf:clear-selection":
        window.getSelection()?.removeAllRanges();
        break;
    }
  });

  document.addEventListener("selectionchange", scheduleSelectionEmit);
  document.addEventListener("mouseup", scheduleSelectionEmit);
  document.addEventListener("keyup", scheduleSelectionEmit);

  async function boot() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (window.PDFViewerApplication) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    app = window.PDFViewerApplication;

    if (!app) return;

    if (app.initializedPromise) await app.initializedPromise;

    const eventBus = app.eventBus;

    if (!eventBus) return;

    eventBus.on("pagesloaded", () => {
      pageTextCache = new Map();
      void notifyReady();
    });

    eventBus.on("textlayerrendered", (evt) => {
      if (evt && typeof evt.pageNumber === "number" && pageTargets.has(evt.pageNumber)) {
        renderPageHighlights(evt.pageNumber, pendingScrollPage === evt.pageNumber);
      }
    });

    eventBus.on("pagerendered", (evt) => {
      if (evt && typeof evt.pageNumber === "number" && pageTargets.has(evt.pageNumber)) {
        renderPageHighlights(evt.pageNumber, pendingScrollPage === evt.pageNumber);
      }
    });

    if (app.pdfDocument) {
      void notifyReady();
    }
  }

  void boot();
}
