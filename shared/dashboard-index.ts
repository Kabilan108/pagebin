// v2 entries carry the "pdf" kind and structured attributes with tags.
export const DASHBOARD_INDEX_KEY = "_index/dashboard-v2.json";

// Indexes older Workers wrote; the tag migration deletes them so no stale snapshot lingers.
export const LEGACY_DASHBOARD_INDEX_KEYS = ["_index/dashboard-v1.json"] as const;
