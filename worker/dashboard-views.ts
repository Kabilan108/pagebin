import type { ContentKind } from "../shared/content.ts";

// The dashboard script embeds these functions through their source text (embeddedFunctions), so
// each one must stay self-contained: no imports or module-level values at runtime.

export interface DashboardArtifact {
  kind: ContentKind;
  review: boolean;
  openCommentCount: number;
  tags: string[];
  archived: boolean;
}

// "mixed-list" renders documents as document rows and everything else as file rows.
export type DashboardViewLayout = "doc-list" | "media-grid" | "file-list" | "mixed-list";

export interface DashboardSubTab {
  id: string;
  label: string;
  match: (artifact: DashboardArtifact) => boolean;
}

export interface DashboardView {
  id: string;
  label: string;
  icon: "doc" | "review" | "media" | "file" | "archive";
  layout: DashboardViewLayout;
  groupBy: "date" | "none";
  match: (artifact: DashboardArtifact) => boolean;
  subTabs?: DashboardSubTab[];
  // A `type:` filter narrows this view in place instead of switching to the filter's own view.
  keepsTypeFilters?: boolean;
}

// Adding a view, such as one backed by a tag, is adding one entry here. The first is the default.
// Archived artifacts appear only in the Archived view.
export function dashboardViews(): DashboardView[] {
  const isDocument = (kind: ContentKind): boolean => kind === "document" || kind === "pdf";

  const isMedia = (kind: ContentKind): boolean =>
    kind === "image" || kind === "video" || kind === "audio";

  const isActive = (artifact: DashboardArtifact): boolean => artifact.archived !== true;

  return [
    {
      id: "documents",
      label: "Documents",
      icon: "doc",
      layout: "doc-list",
      groupBy: "date",
      match: (artifact) => isActive(artifact) && isDocument(artifact.kind),
    },
    {
      id: "review",
      label: "Needs review",
      icon: "review",
      layout: "doc-list",
      groupBy: "date",
      match: (artifact) =>
        isActive(artifact) &&
        artifact.kind === "document" &&
        artifact.review &&
        artifact.openCommentCount > 0,
    },
    {
      id: "media",
      label: "Media gallery",
      icon: "media",
      layout: "media-grid",
      groupBy: "none",
      match: (artifact) => isActive(artifact) && isMedia(artifact.kind),
      subTabs: [
        { id: "all", label: "All", match: () => true },
        { id: "image", label: "Images", match: (artifact) => artifact.kind === "image" },
        { id: "video", label: "Videos", match: (artifact) => artifact.kind === "video" },
      ],
    },
    {
      id: "files",
      label: "Files",
      icon: "file",
      layout: "file-list",
      groupBy: "none",
      match: (artifact) => isActive(artifact) && artifact.kind === "file",
    },
    {
      id: "archived",
      label: "Archived",
      icon: "archive",
      layout: "mixed-list",
      groupBy: "date",
      match: (artifact) => artifact.archived === true,
      keepsTypeFilters: true,
    },
  ];
}

export interface DashboardTypeFilter {
  name: string;
  description: string;
  kinds: ContentKind[];
  view: string;
  subTab?: string;
}

// `type:` filters by format kind only. Aliases map common spellings onto these names.
export function dashboardTypeFilters(): DashboardTypeFilter[] {
  return [
    {
      name: "docs",
      description: "HTML and PDF documents",
      kinds: ["document", "pdf"],
      view: "documents",
    },
    { name: "html", description: "HTML documents", kinds: ["document"], view: "documents" },
    { name: "pdf", description: "PDF documents", kinds: ["pdf"], view: "documents" },
    {
      name: "media",
      description: "Images, video, and audio",
      kinds: ["image", "video", "audio"],
      view: "media",
    },
    { name: "image", description: "Images", kinds: ["image"], view: "media", subTab: "image" },
    { name: "video", description: "Videos", kinds: ["video"], view: "media", subTab: "video" },
    { name: "audio", description: "Audio", kinds: ["audio"], view: "media" },
    { name: "files", description: "Other files", kinds: ["file"], view: "files" },
  ];
}

export function resolveTypeFilter(
  filters: DashboardTypeFilter[],
  value: string,
): DashboardTypeFilter | null {
  const aliases = new Map([
    ["doc", "docs"],
    ["document", "docs"],
    ["documents", "docs"],
    ["images", "image"],
    ["videos", "video"],
    ["file", "files"],
  ]);

  const name = value.trim().toLowerCase();
  const target = aliases.get(name) ?? name;

  return filters.find((filter) => filter.name === target) ?? null;
}

// An unknown type matches nothing, so a stale `type:plan` filter shows an empty list, not everything.
export function matchesTypeFilter(
  filters: DashboardTypeFilter[],
  value: string,
  kind: ContentKind,
): boolean {
  return resolveTypeFilter(filters, value)?.kinds.includes(kind) ?? false;
}

// Every requested tag must be present (AND).
export function matchesAllTags(required: string[], tags: string[]): boolean {
  return required.every((tag) => tags.includes(tag.toLowerCase()));
}

export interface TagCount {
  tag: string;
  count: number;
}

export function countTags(artifacts: DashboardArtifact[]): TagCount[] {
  const counts = new Map<string, number>();

  for (const artifact of artifacts) {
    for (const tag of artifact.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }

  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
}

// Autocomplete for tag names. An exact match leads the list so it survives the limit and Enter
// picks it, even when more popular tags merely contain the query.
export function suggestTags(
  counts: TagCount[],
  query: string,
  exclude: string[],
  limit: number,
): TagCount[] {
  const needle = query.trim().toLowerCase();
  const matches = counts.filter(({ tag }) => !exclude.includes(tag) && tag.includes(needle));
  const exact = matches.filter(({ tag }) => tag === needle);

  return [...exact, ...matches.filter(({ tag }) => tag !== needle)].slice(0, limit);
}

export interface TagEditDelta {
  addTags: string[];
  removeTags: string[];
}

// What the tag editor changed since it opened. Sending only this lets a concurrent edit to other
// tags survive instead of being overwritten by the editor's stale snapshot.
export function tagEditDelta(initial: string[], current: string[]): TagEditDelta {
  return {
    addTags: current.filter((tag) => !initial.includes(tag)),
    removeTags: initial.filter((tag) => !current.includes(tag)),
  };
}
