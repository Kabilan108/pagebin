import { describe, expect, test } from "bun:test";

import type { ContentKind } from "../shared/content";
import { dashboardHtml } from "../worker/dashboard";
import {
  countTags,
  type DashboardArtifact,
  dashboardTypeFilters,
  dashboardViews,
  matchesAllTags,
  matchesTypeFilter,
  resolveTypeFilter,
  suggestTags,
  tagEditDelta,
} from "../worker/dashboard-views";

const artifact = (
  kind: ContentKind,
  overrides: Partial<DashboardArtifact> = {},
): DashboardArtifact => ({
  kind,
  review: true,
  openCommentCount: 0,
  tags: [],
  archived: false,
  ...overrides,
});

const html = artifact("document");

const htmlWithComments = artifact("document", { openCommentCount: 2 });

const pdfWithComments = artifact("pdf", { openCommentCount: 2 });

const image = artifact("image");

const video = artifact("video");

const audio = artifact("audio");

const zip = artifact("file");

const all = [html, htmlWithComments, pdfWithComments, image, video, audio, zip];

const archivedHtml = artifact("document", { archived: true, openCommentCount: 3 });

const archivedPdf = artifact("pdf", { archived: true, tags: ["contract"] });

const archivedImage = artifact("image", { archived: true });

const archivedZip = artifact("file", { archived: true });

const archivedAll = [archivedHtml, archivedPdf, archivedImage, archivedZip];

function viewMembers(id: string, pool = all): DashboardArtifact[] {
  const view = dashboardViews().find((candidate) => candidate.id === id);

  if (!view) throw new Error(`missing view ${id}`);

  return pool.filter((candidate) => view.match(candidate));
}

describe("dashboard view registry", () => {
  test("ships the five views with their layouts, documents first and archived last", () => {
    expect(
      dashboardViews().map(({ id, layout, groupBy, icon }) => ({ id, layout, groupBy, icon })),
    ).toEqual([
      { id: "documents", layout: "doc-list", groupBy: "date", icon: "doc" },
      { id: "review", layout: "doc-list", groupBy: "date", icon: "review" },
      { id: "media", layout: "media-grid", groupBy: "none", icon: "media" },
      { id: "files", layout: "file-list", groupBy: "none", icon: "file" },
      { id: "archived", layout: "mixed-list", groupBy: "date", icon: "archive" },
    ]);
  });

  test("shows archived HTML, PDF, media, and files only in Archived", () => {
    const pool = [...all, ...archivedAll];

    expect(viewMembers("documents", pool)).toEqual([html, htmlWithComments, pdfWithComments]);
    expect(viewMembers("review", pool)).toEqual([htmlWithComments]);
    expect(viewMembers("media", pool)).toEqual([image, video, audio]);
    expect(viewMembers("files", pool)).toEqual([zip]);
    expect(viewMembers("archived", pool)).toEqual(archivedAll);
  });

  test("lets type: filters narrow Archived in place and switch away from active views", () => {
    const views = dashboardViews();

    expect(views.filter((view) => view.keepsTypeFilters).map((view) => view.id)).toEqual([
      "archived",
    ]);

    const filters = dashboardTypeFilters();
    const pdfs = archivedAll.filter((item) => matchesTypeFilter(filters, "pdf", item.kind));

    expect(pdfs).toEqual([archivedPdf]);
  });

  test("puts PDFs in Documents, never in Files or Needs review", () => {
    expect(viewMembers("documents")).toEqual([html, htmlWithComments, pdfWithComments]);
    expect(viewMembers("review")).toEqual([htmlWithComments]);
    expect(viewMembers("files")).toEqual([zip]);
    expect(viewMembers("media")).toEqual([image, video, audio]);
  });

  test("drives media sub-tabs from the registry", () => {
    const media = dashboardViews().find((view) => view.id === "media");
    const tabs = media?.subTabs ?? [];

    expect(tabs.map((tab) => tab.id)).toEqual(["all", "image", "video"]);
    expect(
      tabs.map((tab) => [image, video, audio].filter((item) => tab.match(item)).length),
    ).toEqual([3, 1, 1]);
  });
});

describe("type: and tag: filters", () => {
  const filters = dashboardTypeFilters();

  const kindsOf = (value: string): ContentKind[] | undefined =>
    resolveTypeFilter(filters, value)?.kinds;

  test("maps each type name strictly onto format kinds", () => {
    expect(kindsOf("docs")).toEqual(["document", "pdf"]);
    expect(kindsOf("html")).toEqual(["document"]);
    expect(kindsOf("pdf")).toEqual(["pdf"]);
    expect(kindsOf("media")).toEqual(["image", "video", "audio"]);
    expect(kindsOf("image")).toEqual(["image"]);
    expect(kindsOf("video")).toEqual(["video"]);
    expect(kindsOf("audio")).toEqual(["audio"]);
    expect(kindsOf("files")).toEqual(["file"]);
    expect(kindsOf(" PDF ")).toEqual(["pdf"]);
    expect(kindsOf("document")).toEqual(["document", "pdf"]);
    expect(kindsOf("file")).toEqual(["file"]);
  });

  test("leaves retired artifact types unmatched instead of matching everything", () => {
    for (const legacy of ["plan", "report", "review", "other"]) {
      expect(resolveTypeFilter(filters, legacy)).toBeNull();
    }
  });

  test("switches to the view that holds the filtered kinds", () => {
    expect(resolveTypeFilter(filters, "pdf")).toMatchObject({ view: "documents" });
    expect(resolveTypeFilter(filters, "video")).toMatchObject({ view: "media", subTab: "video" });
    expect(resolveTypeFilter(filters, "files")).toMatchObject({ view: "files" });
  });

  test("requires every tag token (AND) and counts tags for autocomplete", () => {
    expect(matchesAllTags(["work", "Q3"], ["work", "q3", "plan"])).toBe(true);
    expect(matchesAllTags(["work", "q4"], ["work", "q3"])).toBe(false);
    expect(matchesAllTags([], [])).toBe(true);
    expect(
      countTags([
        artifact("document", { tags: ["work", "plan"] }),
        artifact("pdf", { tags: ["work"] }),
        artifact("file", { tags: ["archive"] }),
      ]),
    ).toEqual([
      { tag: "work", count: 2 },
      { tag: "archive", count: 1 },
      { tag: "plan", count: 1 },
    ]);
  });
});

describe("tag autocomplete and editor deltas", () => {
  const popular = [
    ...Array.from({ length: 13 }, (_, i) => ({ tag: `work-${i}`, count: 20 - i })),
    { tag: "work", count: 1 },
  ];

  test("puts an exact tag match first so the limit cannot drop it", () => {
    const suggestions = suggestTags(popular, "Work", [], 12);

    expect(suggestions).toHaveLength(12);
    expect(suggestions[0]).toEqual({ tag: "work", count: 1 });
    expect(suggestions[1]?.tag).toBe("work-0");
  });

  test("keeps popularity order without an exact match and skips excluded tags", () => {
    expect(suggestTags(popular, "work-1", ["work-1"], 3).map(({ tag }) => tag)).toEqual([
      "work-10",
      "work-11",
      "work-12",
    ]);
    expect(suggestTags(popular, "", ["work-0"], 2).map(({ tag }) => tag)).toEqual([
      "work-1",
      "work-2",
    ]);
  });

  test("sends only what the editor changed since it opened", () => {
    expect(tagEditDelta(["a", "b"], ["b", "c"])).toEqual({ addTags: ["c"], removeTags: ["a"] });
    expect(tagEditDelta(["a"], ["a"])).toEqual({ addTags: [], removeTags: [] });
  });
});

describe("dashboard script", () => {
  const markup = dashboardHtml();
  const script = /<script>([\s\S]*?)<\/script>/.exec(markup)?.[1] ?? "";

  test("emits parseable JavaScript with the tag editor wired in", () => {
    expect(() => new Function(script)).not.toThrow();
    expect(markup).toContain('id="rowMenuTags"');
    expect(markup).toContain('id="tagModal"');
    expect(markup).toContain("tag:");
    expect(script).not.toContain("artifactType");
    expect(script).toContain('mutateArtifact(a, "/tags", "PATCH", "Unable to update tags", delta)');
    expect(script).toContain("tagEditDelta(tagEditor.initialTags, tagEditor.tags)");
    expect(script).not.toContain("{ tags: tagEditor.tags }");
  });

  test("keeps the tag editor's Save button outside the scrolling body", () => {
    const dialog =
      /<div class="keys-dialog tag-dialog">([\s\S]*?)<div class="toast"/.exec(markup)?.[1] ?? "";

    const body =
      /<div class="tag-body">([\s\S]*?)<div class="tag-actions">/.exec(dialog)?.[1] ?? "";

    const bodyCss = /\.tag-body \{([^}]*)\}/.exec(markup)?.[1] ?? "";

    expect(dialog).toContain('id="tagSave"');
    expect(body).toContain('id="tagSuggestList"');
    expect(body).not.toContain('id="tagSave"');
    expect(bodyCss).toContain("min-height: 0;");
    expect(bodyCss).toContain("overflow-y: auto;");
    expect(/\.tag-body > \* \{([^}]*)\}/.exec(markup)?.[1]).toContain("flex-shrink: 0;");
    expect(script).toContain('$tagModalError.scrollIntoView?.({ block: "nearest" })');
    expect(/\.tag-actions \{([^}]*)\}/.exec(markup)?.[1]).toContain("flex-shrink: 0;");
  });

  test("embeds view helpers that behave like their TypeScript sources", () => {
    const start = script.indexOf("const dashboardViews =");
    const end = script.indexOf("const VIEWS = dashboardViews();");

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const embedded = new Function(
      `${script.slice(start, end)}\nreturn { dashboardViews, dashboardTypeFilters, resolveTypeFilter, matchesAllTags, countTags, suggestTags, tagEditDelta };`,
    )() as {
      suggestTags: typeof suggestTags;
      tagEditDelta: typeof tagEditDelta;
      dashboardViews: typeof dashboardViews;
      dashboardTypeFilters: typeof dashboardTypeFilters;
      resolveTypeFilter: typeof resolveTypeFilter;
      matchesAllTags: typeof matchesAllTags;
      countTags: typeof countTags;
    };

    for (const view of embedded.dashboardViews()) {
      const source = dashboardViews().find((candidate) => candidate.id === view.id);

      const pool = [...all, ...archivedAll];

      expect(pool.map((item) => view.match(item))).toEqual(pool.map((item) => source!.match(item)));
    }

    expect(embedded.resolveTypeFilter(embedded.dashboardTypeFilters(), "docs")?.kinds).toEqual([
      "document",
      "pdf",
    ]);
    expect(embedded.matchesAllTags(["a"], ["a", "b"])).toBe(true);
    expect(embedded.countTags([artifact("pdf", { tags: ["x"] })])).toEqual([
      { tag: "x", count: 1 },
    ]);
    expect(
      embedded.suggestTags(
        [
          { tag: "work-0", count: 2 },
          { tag: "work", count: 1 },
        ],
        "work",
        [],
        1,
      ),
    ).toEqual([{ tag: "work", count: 1 }]);
    expect(embedded.tagEditDelta(["a"], ["b"])).toEqual({ addTags: ["b"], removeTags: ["a"] });
  });

  test("reuses rows while typing and rebuilds them on a full render", () => {
    const start = script.indexOf("const rowCache =");
    const end = script.indexOf("function renderList()");

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const { cachedRow, rowCache } = new Function(
      `${script.slice(start, end)}\nreturn { cachedRow, rowCache };`,
    )() as {
      cachedRow: (a: { id: string }, build: () => { built: number }) => { built: number };
      rowCache: Map<string, { built: number }>;
    };

    let built = 0;
    const build = () => ({ built: ++built });
    const first = cachedRow({ id: "a" }, build);

    expect(cachedRow({ id: "a" }, build)).toBe(first);
    expect(cachedRow({ id: "b" }, build)).not.toBe(first);

    rowCache.clear();

    expect(cachedRow({ id: "a" }, build)).not.toBe(first);
    expect(script).toMatch(/function renderAll\(\) \{\s*rowCache\.clear\(\);/);
    expect(script.match(/\bcachedRow\(a, buildRow\)\)/g)).toHaveLength(2);
    expect(script).not.toContain("(buildRow(a))");
  });

  test("wires Archived, visibility, and tag actions through one row menu", () => {
    for (const id of [
      "rowMenuLink",
      "rowMenuLinkTimed",
      "rowMenuOwnerOnly",
      "rowMenuTags",
      "rowMenuReissue",
      "rowMenuArchive",
      "rowMenuDelete",
    ]) {
      expect(markup).toContain(`id="${id}"`);
    }

    expect(script).toContain("$rowMenuTags, $rowMenuReissue, $rowMenuArchive, $rowMenuDelete");
    expect(script).toContain("if (filter && !currentView().keepsTypeFilters) {");
    expect(script).toContain('view.layout === "mixed-list"');
    expect(script).not.toContain('state.view === "archived"');
    expect(script).toMatch(
      /\$rowMenuTags\.addEventListener\("click", \(\) => \{[\s\S]*?if \(!rowMenuMatchesLightbox\(menu\)\) return;[\s\S]*?openTagModal/,
    );
  });

  test("scopes HTML-only behaviors to the document kind", () => {
    expect(script).toContain('const isDoc = a.kind === "document";');
    expect(script).toContain('return a.kind === "document" && Boolean(a.watchLeaseUntil');
    expect(script).toContain('const reviewable = a.kind === "document" && a.review === true;');
    expect(script).toContain('a.kind === "pdf" ? el("span", { class: "row-format"');
  });
});
