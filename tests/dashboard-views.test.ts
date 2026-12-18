import { describe, expect, test } from "bun:test";

import type { ContentKind } from "../shared/content";
import { dashboardHtml } from "../worker/dashboard";
import {
  countTags,
  type DashboardArtifact,
  dashboardTypeFilters,
  dashboardViews,
  matchesAllTags,
  resolveTypeFilter,
} from "../worker/dashboard-views";

const artifact = (
  kind: ContentKind,
  overrides: Partial<DashboardArtifact> = {},
): DashboardArtifact => ({ kind, review: true, openCommentCount: 0, tags: [], ...overrides });

const html = artifact("document");

const htmlWithComments = artifact("document", { openCommentCount: 2 });

const pdfWithComments = artifact("pdf", { openCommentCount: 2 });

const image = artifact("image");

const video = artifact("video");

const audio = artifact("audio");

const zip = artifact("file");

const all = [html, htmlWithComments, pdfWithComments, image, video, audio, zip];

function viewMembers(id: string): DashboardArtifact[] {
  const view = dashboardViews().find((candidate) => candidate.id === id);

  if (!view) throw new Error(`missing view ${id}`);

  return all.filter((candidate) => view.match(candidate));
}

describe("dashboard view registry", () => {
  test("ships the four views with their layouts, documents first", () => {
    expect(
      dashboardViews().map(({ id, layout, groupBy, icon }) => ({ id, layout, groupBy, icon })),
    ).toEqual([
      { id: "documents", layout: "doc-list", groupBy: "date", icon: "doc" },
      { id: "review", layout: "doc-list", groupBy: "date", icon: "review" },
      { id: "media", layout: "media-grid", groupBy: "none", icon: "media" },
      { id: "files", layout: "file-list", groupBy: "none", icon: "file" },
    ]);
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

describe("dashboard script", () => {
  const markup = dashboardHtml();
  const script = /<script>([\s\S]*?)<\/script>/.exec(markup)?.[1] ?? "";

  test("emits parseable JavaScript with the tag editor wired in", () => {
    expect(() => new Function(script)).not.toThrow();
    expect(markup).toContain('id="rowMenuTags"');
    expect(markup).toContain('id="tagModal"');
    expect(markup).toContain("tag:");
    expect(script).not.toContain("artifactType");
    expect(script).toContain('mutateArtifact(a, "/tags", "PATCH"');
  });

  test("embeds view helpers that behave like their TypeScript sources", () => {
    const start = script.indexOf("const dashboardViews =");
    const end = script.indexOf("const VIEWS = dashboardViews();");

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const embedded = new Function(
      `${script.slice(start, end)}\nreturn { dashboardViews, dashboardTypeFilters, resolveTypeFilter, matchesAllTags, countTags };`,
    )() as {
      dashboardViews: typeof dashboardViews;
      dashboardTypeFilters: typeof dashboardTypeFilters;
      resolveTypeFilter: typeof resolveTypeFilter;
      matchesAllTags: typeof matchesAllTags;
      countTags: typeof countTags;
    };

    for (const view of embedded.dashboardViews()) {
      const source = dashboardViews().find((candidate) => candidate.id === view.id);

      expect(all.map((item) => view.match(item))).toEqual(all.map((item) => source!.match(item)));
    }

    expect(embedded.resolveTypeFilter(embedded.dashboardTypeFilters(), "docs")?.kinds).toEqual([
      "document",
      "pdf",
    ]);
    expect(embedded.matchesAllTags(["a"], ["a", "b"])).toBe(true);
    expect(embedded.countTags([artifact("pdf", { tags: ["x"] })])).toEqual([
      { tag: "x", count: 1 },
    ]);
  });

  test("scopes HTML-only behaviors to the document kind", () => {
    expect(script).toContain('const isDoc = a.kind === "document";');
    expect(script).toContain('return a.kind === "document" && Boolean(a.watchLeaseUntil');
    expect(script).toContain('const reviewable = a.kind === "document" && a.review === true;');
    expect(script).toContain('a.kind === "pdf" ? el("span", { class: "row-format"');
  });
});
