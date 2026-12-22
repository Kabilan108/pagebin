import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  formatReviewMarkdown,
  type ReviewAuthor,
  type ReviewFormatInput,
  type ReviewMode,
} from "../shared/review";
import worker from "../worker/index";
import {
  anchorStateFor,
  contextIsStrong,
  createReapplyBudget,
  embeddedFunction,
  frameScriptTag,
  locateQuote,
} from "../worker/review-frame";
import {
  assignAuthorColors,
  compareCommentOrder,
  createRevisionGate,
  createSerialSaver,
  embeddedFormatterSource,
  mergeLoaded,
  mergeRemoteComments,
  reviewStageHtml,
  reviewViewerScript,
  reviewerKey,
  withoutOtherCopies,
} from "../worker/review-ui";

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
}

interface PutOptions {
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
}

class MemoryBucket {
  private readonly objects = new Map<string, StoredObject>();
  private sequence = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options: PutOptions = {},
  ): Promise<{ etag: string } | null> {
    const current = this.objects.get(key);

    if (options.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;

    if (options.onlyIf?.etagDoesNotMatch === "*" && current) return null;

    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    const etag = `etag-${++this.sequence}`;

    this.objects.set(key, { bytes, etag });

    return { etag };
  }

  async head(key: string) {
    const object = this.objects.get(key);

    return object
      ? { size: object.bytes.byteLength, etag: object.etag, httpEtag: `"${object.etag}"` }
      : null;
  }

  async get(key: string) {
    const object = this.objects.get(key);

    if (!object) return null;

    return {
      body: new Response(object.bytes).body,
      etag: object.etag,
      httpEtag: `"${object.etag}"`,
      size: object.bytes.byteLength,
      text: async () => new TextDecoder().decode(object.bytes),
      arrayBuffer: async () => object.bytes.slice().buffer,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async list(options: { prefix?: string } = {}) {
    const objects = [...this.objects.keys()].flatMap((key) =>
      !options.prefix || key.startsWith(options.prefix) ? [{ key, uploaded: new Date() }] : [],
    );

    return { objects, truncated: false };
  }
}

interface TestEnv {
  ARTIFACTS: MemoryBucket;
  PAGEBIN_MAX_BYTES: string;
  PAGEBIN_PUBLISH_TOKEN: string;
  PAGEBIN_PUBLIC_ORIGIN: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
}

interface Published {
  id: string;
  url: string;
}

const ORIGIN = "https://pagebin.test";

const createEnv = (usercontent: boolean, origin = ORIGIN): TestEnv => ({
  ARTIFACTS: new MemoryBucket(),
  PAGEBIN_MAX_BYTES: "10485760",
  PAGEBIN_PUBLISH_TOKEN: "publish-secret",
  PAGEBIN_PUBLIC_ORIGIN: origin,
  ...(usercontent ? { PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.usercontent.test" } : {}),
});

const fetchWorker = (env: TestEnv, request: Request): Promise<Response> =>
  worker.fetch(request, env as never);

async function authorized(
  env: TestEnv,
  method: string,
  path: string,
  body: BodyInit | FormData,
): Promise<Response> {
  const draft = new Response(body);
  // Bun drops the generated multipart Content-Type once the body has been read.
  const contentType = draft.headers.get("Content-Type");
  const bytes = await draft.arrayBuffer();

  const headers = new Headers({
    Authorization: "Bearer publish-secret",
    "Content-Length": String(bytes.byteLength),
  });

  if (contentType) headers.set("Content-Type", contentType);

  return fetchWorker(
    env,
    new Request(`${env.PAGEBIN_PUBLIC_ORIGIN}${path}`, { method, headers, body: bytes }),
  );
}

const DOCUMENT =
  "<!doctype html><html><head><title>t</title></head><body><p>Hello</p></body></html>";

async function publishHtml(
  env: TestEnv,
  sandbox: "standard" | "strict" = "standard",
  document = DOCUMENT,
  mode: ReviewMode = "owner",
): Promise<Published> {
  const form = new FormData();

  form.set("sandbox", sandbox);
  form.set("reviewMode", mode);
  form.set("attributes", JSON.stringify({ title: "Plan </script> title" }));
  form.set("file", new File([document], "plan.html", { type: "text/html" }));

  const response = await authorized(env, "POST", "/api/publish", form);

  expect(response.status).toBe(201);

  return (await response.json()) as Published;
}

async function updateHtml(env: TestEnv, id: string): Promise<void> {
  const form = new FormData();

  form.set("file", new File([DOCUMENT.replace("Hello", "Hello again")], "plan.html"));

  expect((await authorized(env, "PUT", `/api/artifacts/${id}/content`, form)).status).toBe(200);
}

async function publishFile(env: TestEnv, path: string, data: string): Promise<Published> {
  const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const size = new TextEncoder().encode(data).byteLength;

  const begin = await authorized(
    env,
    "POST",
    "/api/uploads",
    JSON.stringify({ entrypoint: path, filename: path, files: [{ path, size, sha256 }] }),
  );

  expect(begin.status).toBe(201);
  const session = (await begin.json()) as { id: string; sessionId: string };
  const base = `/api/uploads/${session.id}/${session.sessionId}`;

  const put = await authorized(env, "PUT", `${base}/file?path=${encodeURIComponent(path)}`, data);

  expect(put.status).toBe(200);
  const commit = await authorized(env, "POST", `${base}/commit`, "");

  expect(commit.status).toBe(201);

  return (await commit.json()) as Published;
}

const viewerHtml = async (env: TestEnv, url: string): Promise<string> => {
  const response = await fetchWorker(env, new Request(url));

  expect(response.status).toBe(200);

  return response.text();
};

const tokenOf = (url: string): string => url.slice(url.lastIndexOf("/") + 1);

const REVIEW_MARKERS = [
  'id="pb-panel"',
  'id="pb-count-btn"',
  'id="pb-fab"',
  'id="pb-review-config"',
];

const reviewConfig = (
  html: string,
): { version: number; frameOrigin: string | null; title: string; mode: ReviewMode } => {
  const json = /<script type="application\/json" id="pb-review-config">([^<]*)<\/script>/.exec(
    html,
  );

  expect(json?.[1]).toBeDefined();

  return JSON.parse(json![1]!);
};

const fixture: ReviewFormatInput = {
  artifact: { id: "k7m2q9", title: "Plan", filename: "plan.html", version: 2 },
  listsUnanswered: true,
  decisions: [
    {
      id: "limit",
      question: "Page size?",
      controls: [
        { name: "limit", type: "select", default: "50" },
        { name: "limit:note", type: "textarea", default: "" },
      ],
      values: { limit: "100", "limit:note": 'keep it "small"' },
      interacted: true,
      answeredVersion: 1,
      updatedAt: "2026-10-06T00:00:00.000Z",
      orphaned: false,
      notOffered: true,
    },
  ],
  comments: [
    {
      id: "c1",
      anchor: { quote: "Hello", prefix: "", suffix: "", version: 2 },
      body: "why?",
      status: "open",
      createdAt: "2026-10-06T00:00:00.000Z",
      updatedAt: "2026-10-06T00:00:00.000Z",
      found: true,
    },
    {
      id: "c2",
      anchor: { quote: "gone", prefix: "", suffix: "", version: 1 },
      body: "old",
      status: "open",
      createdAt: "2026-10-06T00:00:00.000Z",
      updatedAt: "2026-10-06T00:00:00.000Z",
      found: false,
    },
  ],
};

describe("review layer in the viewer", () => {
  test("shows on current and pinned viewers of standard HTML documents", async () => {
    const env = createEnv(true);
    const published = await publishHtml(env);

    await updateHtml(env, published.id);

    const current = await viewerHtml(env, published.url);
    const pinned = await viewerHtml(env, `${published.url}/v/1`);

    for (const html of [current, pinned]) {
      for (const marker of REVIEW_MARKERS) expect(html).toContain(marker);
      expect(html).toContain("interactive-widget=resizes-content");
      expect(html).toContain("height:100dvh");
    }

    expect(reviewConfig(current).version).toBe(2);
    expect(reviewConfig(pinned).version).toBe(1);
    expect(reviewConfig(current).title).toBe("Plan </script> title");
    expect(current).not.toContain("Plan </script> title");
  });

  test("is absent for strict documents and for non-document files", async () => {
    const env = createEnv(true);

    const urls = [
      (await publishHtml(env, "strict")).url,
      (await publishFile(env, "report.pdf", "%PDF-1.7")).url,
      (await publishFile(env, "chart.png", "png-bytes")).url,
      (await publishFile(env, "clip.mp4", "mp4-bytes")).url,
      (await publishFile(env, "note.mp3", "mp3-bytes")).url,
      (await publishFile(env, "data.csv", "a,b")).url,
    ];

    for (const url of urls) {
      for (const html of [await viewerHtml(env, url), await viewerHtml(env, `${url}/v/1`)]) {
        for (const marker of REVIEW_MARKERS) expect(html).not.toContain(marker);
        expect(html).toContain("interactive-widget=resizes-content");
      }
    }
  });

  test("keeps the viewer CSP's connect-src on its own origin", async () => {
    const env = createEnv(true);
    const published = await publishHtml(env);
    const response = await fetchWorker(env, new Request(published.url));

    expect(response.headers.get("Content-Security-Policy")).toContain("connect-src 'self';");
  });

  test("passes the usercontent frame origin to the viewer, or null in fallback mode", async () => {
    const usercontent = createEnv(true);
    const fallback = createEnv(false);
    const isolated = await publishHtml(usercontent);
    const shared = await publishHtml(fallback);

    expect(reviewConfig(await viewerHtml(usercontent, isolated.url)).frameOrigin).toMatch(
      /^https:\/\/[0-9a-f]{32}\.usercontent\.test$/,
    );
    expect(reviewConfig(await viewerHtml(fallback, shared.url)).frameOrigin).toBeNull();
  });

  test("passes the review mode to the viewer and the frame", async () => {
    const env = createEnv(false);
    const shared = await publishHtml(env, "standard", DOCUMENT, "shared");
    const html = await viewerHtml(env, shared.url);

    expect(reviewConfig(html).mode).toBe("shared");

    const frame = await fetchWorker(
      env,
      new Request(`${ORIGIN}/frame/${shared.id}/${tokenOf(shared.url)}/v/1`),
    );

    expect(await frame.text()).toContain(frameScriptTag("*", true, "shared"));
  });
});

const stageConfig = (mode: ReviewMode) => ({
  id: "k7m2q9",
  token: "tok",
  title: "Plan",
  filename: "plan.html",
  version: 1,
  framePath: "/frame/k7m2q9/tok/v/1",
  frameOrigin: null,
  mode,
});

describe("viewer markup by review mode", () => {
  test("owner mode keeps the agent workflow and omits the general comment button", () => {
    const html = reviewStageHtml("<iframe></iframe>", stageConfig("owner"));

    expect(html).toContain("<h2>Review</h2>");
    expect(html).toContain('id="pb-copy-response"');
    expect(html).toContain('id="pb-preview-btn"');
    expect(html).toContain('placeholder="What should the agent change?"');
    expect(html).not.toContain('id="pb-general-btn"');
    expect(html).not.toContain('id="pb-general"');
    expect(html).toContain('id="pb-affordance"');
    expect([...html.matchAll(/role="tab" data-tab="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "all",
      "open",
      "addressed",
      "decisions",
    ]);
    expect(html).not.toContain('id="pb-ident"');
    expect(html).not.toContain('id="pb-filters"');
  });

  test("shared mode puts the general comment button next to Close and leaves the footer action-free", () => {
    const html = reviewStageHtml("<iframe></iframe>", stageConfig("shared"));

    expect(html).toContain("<h2>Comments</h2>");
    expect(html).toContain('aria-label="Comments"');
    expect(html).toContain('placeholder="Add a comment..."');
    expect(html).not.toContain("What should the agent change?");
    expect(html).not.toContain('id="pb-copy-response"');
    expect(html).not.toContain('id="pb-preview-btn"');
    expect(html).toContain('id="pb-ident"');
    expect(html).toContain('id="pb-filters"');
    expect(html).toMatch(
      /<div class="pb-panel-head">[^\n]*id="pb-general-btn"[^\n]*>Comment<\/button><button[^\n]*id="pb-panel-close"/,
    );
    expect(html.match(/<div class="pb-panel-foot">(.*?)<\/div>/)?.[1]).not.toContain("<button");
    expect([...html.matchAll(/role="tab" data-tab="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "all",
      "open",
      "addressed",
    ]);
    expect(html).toContain('id="pb-composer-name"');
  });

  test("never says the agent addressed a comment", () => {
    for (const mode of ["owner", "shared"] as const) {
      const html = reviewStageHtml("", stageConfig(mode));

      expect(html).not.toContain("Addressed by agent");
      expect(html).toContain(" Resolved");
    }
  });
});

describe("review frame script", () => {
  test("targets the viewer origin on a usercontent host and * in fallback mode", async () => {
    const usercontent = createEnv(true);
    const isolated = await publishHtml(usercontent);
    const frameOrigin = reviewConfig(await viewerHtml(usercontent, isolated.url)).frameOrigin;

    const isolatedFrame = await fetchWorker(
      usercontent,
      new Request(`${frameOrigin}/frame/${isolated.id}/${tokenOf(isolated.url)}/v/1`),
    );

    expect(await isolatedFrame.text()).toContain(frameScriptTag(ORIGIN));

    const fallback = createEnv(false);
    const shared = await publishHtml(fallback);

    const sharedFrame = await fetchWorker(
      fallback,
      new Request(`${ORIGIN}/frame/${shared.id}/${tokenOf(shared.url)}/v/1`),
    );

    expect(sharedFrame.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    expect(await sharedFrame.text()).toContain(frameScriptTag("*"));
  });

  test("is valid JavaScript that cannot close its own script element", () => {
    for (const origin of ["*", ORIGIN]) {
      for (const mode of ["owner", "shared"] as const) {
        const tag = frameScriptTag(origin, true, mode);
        const body = tag.slice(tag.indexOf(">") + 1, tag.lastIndexOf("</script>"));

        expect(body).not.toContain("</script");
        expect(() => new Function(body)).not.toThrow();
      }
    }
  });

  test("declares its mode and embeds the anchor helpers", () => {
    const tag = frameScriptTag("*", true, "shared");

    expect(tag).toContain('const REVIEW_MODE = "shared";');
    expect(frameScriptTag("*")).toContain('const REVIEW_MODE = "owner";');

    for (const [name, fn] of [
      ["locateQuote", locateQuote],
      ["contextIsStrong", contextIsStrong],
      ["anchorStateFor", anchorStateFor],
      ["createReapplyBudget", createReapplyBudget],
    ] as const) {
      expect(tag).toContain(embeddedFunction(name, fn));
    }
  });
});

describe("anchor location", () => {
  const nav = "SI-001.01.01 Pump controller SI-001.01.02 Valve actuator";
  const detail = "SI-001.01.02 The valve actuator closes within two seconds.";

  test("picks the occurrence whose context matches the anchor", () => {
    const norm = `${nav} ${detail}`;
    const at = norm.lastIndexOf("SI-001.01.02");
    const found = locateQuote(norm, "SI-001.01.02", "02 Valve actuator ", " The valve", 32);

    expect(found?.ns).toBe(at);
    expect(found?.ne).toBe(at + "SI-001.01.02".length);
    expect(found?.score).toBe("02 Valve actuator ".length + " The valve".length);
  });

  test("reports a weak score when only a navigation list repeats the quote", () => {
    const found = locateQuote(nav, "SI-001.01.02", "02 Valve actuator ", " The valve", 32);

    expect(found).not.toBeNull();
    expect(contextIsStrong(found!.score, 28)).toBe(false);
  });

  test("returns null for a missing or empty quote", () => {
    expect(locateQuote(nav, "absent", "", "", 32)).toBeNull();
    expect(locateQuote(nav, "", "", "", 32)).toBeNull();
  });

  test("needs context to trust a match on another hash route", () => {
    expect(contextIsStrong(0, 0)).toBe(false);
    expect(contextIsStrong(5, 5)).toBe(true);
    expect(contextIsStrong(11, 64)).toBe(false);
    expect(contextIsStrong(12, 64)).toBe(true);
  });

  test("classifies anchors as found, elsewhere, or missing", () => {
    expect(anchorStateFor(true, false, false)).toBe("found");
    // A closed <details> or inactive tab on the anchor's own route can be revealed by Jump.
    expect(anchorStateFor(true, false, true)).toBe("found");
    expect(anchorStateFor(true, true, false)).toBe("found");
    expect(anchorStateFor(true, true, true)).toBe("elsewhere");
    expect(anchorStateFor(false, true, false)).toBe("elsewhere");
    expect(anchorStateFor(false, false, false)).toBe("missing");
  });
});

describe("reapply budget", () => {
  test("backs off after too many rewrites in the window, doubling up to the cap", () => {
    const budget = createReapplyBudget(3, 1000, 3000);

    expect([0, 10, 20].map((now) => budget.record(now))).toEqual([false, false, false]);
    expect(budget.record(30)).toBe(true);
    expect(budget.wait(30)).toBe(1000);
    expect(budget.wait(1030)).toBe(0);

    for (const now of [1040, 1050, 1060]) budget.record(now);

    expect(budget.record(1070)).toBe(true);
    expect(budget.wait(1070)).toBe(2000);

    for (const now of [3100, 3110, 3120]) budget.record(now);
    budget.record(3130);

    expect(budget.wait(3130)).toBe(3000);
  });

  test("forgets rewrites outside the window", () => {
    const budget = createReapplyBudget(2, 100, 1000);

    expect([0, 150, 300, 450].some((now) => budget.record(now))).toBe(false);
  });

  test("reset lifts a backoff when the reader interacts", () => {
    const budget = createReapplyBudget(1, 1000, 8000);

    budget.record(0);
    budget.record(1);

    expect(budget.wait(1)).toBeGreaterThan(0);
    budget.reset();
    expect(budget.wait(1)).toBe(0);
  });
});

describe("embedded response formatter", () => {
  test("ships the shared formatter's source in the viewer page", async () => {
    const env = createEnv(true);
    const published = await publishHtml(env);

    expect(await viewerHtml(env, published.url)).toContain(formatReviewMarkdown.toString());
  });

  test("produces the same copy response as the shared function", () => {
    const embedded = new Function(
      `${embeddedFormatterSource()}\nreturn formatReviewMarkdown;`,
    )() as typeof formatReviewMarkdown;

    expect(embedded(fixture)).toBe(formatReviewMarkdown(fixture));
  });

  test("viewer script parses and cannot close its own script element", () => {
    const script = reviewViewerScript();

    expect(script).not.toContain("</script");
    expect(() => new Function(script)).not.toThrow();
  });
});

describe("serial decision saver", () => {
  test("keeps one save in flight and sends the latest answer last", async () => {
    let answer = "dark";
    let stored = "";
    const sent: string[] = [];
    const releases: (() => void)[] = [];
    let idle = 0;

    const saver = createSerialSaver(
      () => {
        const value = answer;

        sent.push(value);

        return new Promise<void>((resolve) => {
          releases.push(() => {
            stored = value;
            resolve();
          });
        });
      },
      () => {
        idle += 1;
      },
    );

    saver.request();
    answer = "light";
    saver.request();
    answer = "auto";
    saver.request();

    expect(sent).toEqual(["dark"]);
    expect(saver.busy()).toBe(true);

    releases[0]!();
    await Bun.sleep(0);

    expect(sent).toEqual(["dark", "auto"]);

    releases[1]!();
    await Bun.sleep(0);

    expect(stored).toBe("auto");
    expect(saver.busy()).toBe(false);
    expect(idle).toBe(1);
  });

  test("runs a queued save after a failed one", async () => {
    const calls: number[] = [];
    let release: () => void = () => {};

    const saver = createSerialSaver(
      () => {
        calls.push(calls.length);

        return calls.length === 1
          ? new Promise<void>((_, reject) => {
              release = () => reject(new Error("offline"));
            })
          : Promise.resolve();
      },
      () => {},
    );

    saver.request();
    saver.request();
    release();
    await Bun.sleep(0);

    expect(calls).toEqual([0, 1]);
    expect(saver.busy()).toBe(false);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(
      embeddedFunction("createSerialSaver", createSerialSaver),
    );
  });
});

describe("initial review load merge", () => {
  test("keeps comments saved while the load was pending and adds the rest", () => {
    const local = [
      { id: "saved-during-load", body: "new" },
      { id: "local-pending", body: "pending" },
    ];

    const loaded = [
      { id: "older", body: "from server" },
      { id: "saved-during-load", body: "stale copy" },
    ];

    expect(mergeLoaded(local, loaded)).toEqual([
      { id: "older", body: "from server" },
      { id: "saved-during-load", body: "new" },
      { id: "local-pending", body: "pending" },
    ]);
  });

  test("takes the server copy when nothing changed locally", () => {
    expect(mergeLoaded([], [{ id: "a" }, { id: "b" }])).toEqual([{ id: "a" }, { id: "b" }]);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(embeddedFunction("mergeLoaded", mergeLoaded));
  });
});

describe("withoutOtherCopies", () => {
  test("drops a loaded copy of a comment whose save returned after the load", () => {
    const saved = { id: "c1", body: "mine" };
    const loadedCopy = { id: "c1", body: "mine" };
    const other = { id: "c2", body: "other" };

    expect(withoutOtherCopies([loadedCopy, other, saved], saved)).toEqual([other, saved]);
    expect(withoutOtherCopies([loadedCopy, other, saved], saved)[1]).toBe(saved);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(
      embeddedFunction("withoutOtherCopies", withoutOtherCopies),
    );
  });
});

interface PolledComment {
  id: string;
  body?: string;
  status?: string;
  replies?: { id: string; body: string }[];
  addressedAt?: string | undefined;
  local?: boolean;
  saving?: boolean;
  failed?: boolean;
  found?: boolean | null;
}

const POLLED_FIELDS: (keyof PolledComment)[] = ["body", "status", "replies", "addressedAt"];

describe("polled review merge", () => {
  test("updates server comments in place and keeps local-only state", () => {
    const shown: PolledComment = { id: "a", body: "old", status: "addressed", found: true };
    shown.addressedAt = "2026-12-01T00:00:00.000Z";

    const merged = mergeRemoteComments(
      [shown],
      [{ id: "a", body: "new", status: "open", replies: [{ id: "r1", body: "why" }] }],
      [],
      POLLED_FIELDS,
    );

    expect(merged.changed).toBe(true);
    expect(merged.comments[0]).toBe(shown);
    expect(shown).toEqual({
      id: "a",
      body: "new",
      status: "open",
      replies: [{ id: "r1", body: "why" }],
      addressedAt: undefined,
      found: true,
    });
  });

  test("keeps unsaved, saving, and failed comments untouched", () => {
    const unsaved = { id: "local-1", body: "draft", local: true, saving: true };
    const editing = { id: "b", body: "my edit", saving: true };
    const failed = { id: "local-2", body: "offline", local: true, failed: true };

    const merged = mergeRemoteComments<PolledComment>(
      [unsaved, editing, failed],
      [{ id: "b", body: "server copy" }],
      [],
      POLLED_FIELDS,
    );

    expect(merged.comments).toEqual([unsaved, editing, failed]);
    expect(editing.body).toBe("my edit");
    expect(merged.changed).toBe(false);
  });

  test("adds new comments, drops deleted ones, and skips pending deletes", () => {
    const kept = { id: "a", body: "same" };

    const merged = mergeRemoteComments<PolledComment>(
      [kept, { id: "gone", body: "deleted elsewhere" }],
      [
        { id: "a", body: "same" },
        { id: "undo-window", body: "deleting here" },
        { id: "new", body: "from Mike" },
      ],
      ["undo-window"],
      POLLED_FIELDS,
    );

    expect(merged.changed).toBe(true);
    expect(merged.comments.map((comment) => comment.id)).toEqual(["a", "new"]);
    expect(merged.comments[0]).toBe(kept);
  });

  test("reports no change when the poll matches the screen", () => {
    const merged = mergeRemoteComments<PolledComment>(
      [{ id: "a", body: "same", status: "open" }],
      [{ id: "a", body: "same", status: "open" }],
      [],
      POLLED_FIELDS,
    );

    expect(merged.changed).toBe(false);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(
      embeddedFunction("mergeRemoteComments", mergeRemoteComments),
    );
  });
});

describe("review revision gate", () => {
  test("rejects a poll older than a write this page already saw", () => {
    const gate = createRevisionGate();

    expect(gate.accept(3)).toBe(true);
    gate.note(5);
    expect(gate.accept(4)).toBe(false);
    expect(gate.accept(5)).toBe(true);
    expect(gate.accept(6)).toBe(true);
    expect(gate.current()).toBe(6);
  });

  test("never lowers the revision from a late write response", () => {
    const gate = createRevisionGate();

    gate.note(8);
    gate.note(7);

    expect(gate.current()).toBe(8);
  });

  test("accepts a record that really went backwards after three sightings", () => {
    const gate = createRevisionGate();

    gate.note(9);

    expect([1, 1, 1].map((rev) => gate.accept(rev))).toEqual([false, false, true]);
    expect(gate.current()).toBe(1);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(
      embeddedFunction("createRevisionGate", createRevisionGate),
    );
  });
});

const reviewer = (id: string, name: string): ReviewAuthor => ({ kind: "reviewer", id, name });

const publisher: ReviewAuthor = { kind: "publisher", id: "publisher", name: "Agent" };

describe("author colours", () => {
  test("assigns palette slots by first appearance across comments and replies", () => {
    const colors = assignAuthorColors(
      [
        { author: reviewer("r_mike", "Mike"), replies: [{ author: reviewer("r_ana", "Ana") }] },
        { author: reviewer("r_sarah", "Sarah"), replies: [{ author: publisher }] },
        { author: reviewer("r_ana", "Ana") },
        { replies: [{ author: reviewer("reviewer", " Lee ") }] },
      ],
      8,
    );

    expect([...colors]).toEqual([
      ["r:r_mike", 0],
      ["r:r_ana", 1],
      ["r:r_sarah", 2],
      ["n:lee", 3],
    ]);
  });

  test("wraps around a palette smaller than the group", () => {
    const threads = ["a", "b", "c"].map((id) => ({ author: reviewer(`r_${id}`, id) }));

    expect([...assignAuthorColors(threads, 2).values()]).toEqual([0, 1, 0]);
  });

  test("keys authors the same way the colour assignment does", () => {
    expect(reviewerKey(reviewer("r_abc", "Sarah"))).toBe("r:r_abc");
    expect(reviewerKey(reviewer("reviewer", "  Sarah Chen "))).toBe("n:sarah chen");
    expect(reviewerKey(publisher)).toBe("p:publisher");
  });

  test("ship in the viewer script", () => {
    const script = reviewViewerScript();

    expect(script).toContain(embeddedFunction("assignAuthorColors", assignAuthorColors));
    expect(script).toContain(embeddedFunction("reviewerKey", reviewerKey));
  });
});

describe("panel comment order", () => {
  test("lists general, then on-screen by position, then other routes, then missing", () => {
    const keys = [
      { name: "missing", rank: 3, start: null, hash: "", createdAt: "2026-01-01" },
      { name: "elsewhere-b", rank: 2, start: null, hash: "#B", createdAt: "2026-01-01" },
      { name: "found-late", rank: 1, start: 90, hash: "", createdAt: "2026-01-01" },
      { name: "general-new", rank: 0, start: null, hash: "", createdAt: "2026-02-01" },
      { name: "elsewhere-a", rank: 2, start: null, hash: "#A", createdAt: "2026-03-01" },
      { name: "found-early", rank: 1, start: 10, hash: "", createdAt: "2026-05-01" },
      { name: "general-old", rank: 0, start: null, hash: "", createdAt: "2026-01-01" },
    ];

    expect(keys.sort(compareCommentOrder).map((key) => key.name)).toEqual([
      "general-old",
      "general-new",
      "found-early",
      "found-late",
      "elsewhere-a",
      "elsewhere-b",
      "missing",
    ]);
  });

  test("ships in the viewer script", () => {
    expect(reviewViewerScript()).toContain(
      embeddedFunction("compareCommentOrder", compareCommentOrder),
    );
  });
});

// The browser suite drives the real worker, viewer, and frame scripts in headless Chromium over
// the DevTools protocol. It runs when PAGEBIN_TEST_CHROME names a Chromium binary.
const CHROME = process.env.PAGEBIN_TEST_CHROME ?? "";

interface CdpReply {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message: string };
}

class Browser {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();

  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    private readonly socket: WebSocket,
    private readonly dir: string,
  ) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as CdpReply;

      if (message.id === undefined) return;

      const waiter = this.pending.get(message.id);

      this.pending.delete(message.id);

      if (message.error) waiter?.reject(new Error(message.error.message));
      else waiter?.resolve(message.result ?? {});
    });
  }

  static async launch(binary: string): Promise<Browser> {
    const dir = mkdtempSync(join(tmpdir(), "pb-chrome-"));

    const proc = Bun.spawn(
      [
        binary,
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-extensions",
        // Keeps the sandboxed document frame in the viewer's process, where the page's frame
        // tree can reach it.
        "--disable-features=IsolateSandboxedIframes",
        "--disable-site-isolation-trials",
        "--window-size=1280,900",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "pipe" },
    );

    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    let log = "";
    let url = "";

    while (!url) {
      const chunk = await reader.read();

      if (chunk.done) throw new Error(`Chromium exited before DevTools started:\n${log}`);

      log += decoder.decode(chunk.value);
      url = /DevTools listening on (ws:\/\/\S+)/.exec(log)?.[1] ?? "";
    }

    // Keep draining stderr so Chromium never blocks on a full pipe.
    void (async () => {
      while (!(await reader.read()).done);
    })();

    const socket = new WebSocket(url);

    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });

    return new Browser(proc, socket, dir);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    const caller = new Error(`CDP ${method} failed`);

    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject: (error) => {
          error.stack = `${error.message}\n${caller.stack ?? ""}`;
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async open(url: string): Promise<Page> {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const attached = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, String(attached.sessionId));

    await page.call("Page.enable");
    await page.call("Runtime.enable");
    await page.call("Page.navigate", { url });
    await page.waitFor(
      "document.readyState === 'complete' && !!document.getElementById('pb-panel')",
    );

    return page;
  }

  async close(): Promise<void> {
    this.socket.close();
    this.proc.kill();
    await this.proc.exited;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

interface EvaluateResult {
  result?: { value?: unknown };
  exceptionDetails?: { text: string; exception?: { description?: string } };
}

class Page {
  constructor(
    private readonly browser: Browser,
    private readonly sessionId: string,
  ) {}

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.browser.send(method, params, this.sessionId);
  }

  // Runs expression in the viewer page, or with world set, in an isolated world of the frame:
  // it shares the artifact's DOM, events, and location but none of its scripts' variables.
  async evaluate<T>(expression: string, world?: number): Promise<T> {
    const reply = (await this.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      ...(world === undefined ? {} : { contextId: world }),
    })) as EvaluateResult;

    if (reply.exceptionDetails) {
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    }

    return reply.result?.value as T;
  }

  waitFor<T>(predicate: string, world?: number, timeoutMs = 5000): Promise<T> {
    return this.evaluate<T>(
      `new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          let value;
          try { value = (${predicate}); } catch {}
          if (value) return resolve(value);
          if (Date.now() - started > ${timeoutMs}) return reject(new Error(${JSON.stringify(`timed out waiting for ${predicate}`)}));
          setTimeout(tick, 25);
        };
        tick();
      })`,
      world,
    );
  }

  async frameWorld(): Promise<number> {
    const tree = (await this.call("Page.getFrameTree")) as {
      frameTree: { childFrames?: { frame: { id: string } }[] };
    };

    const frameId = tree.frameTree.childFrames?.[0]?.frame.id;

    if (!frameId) throw new Error("viewer has no document frame");

    const world = await this.call("Page.createIsolatedWorld", {
      frameId,
      worldName: "pagebin-test",
    });

    return Number(world.executionContextId);
  }

  async reload(): Promise<void> {
    await this.call("Page.reload");
    await Bun.sleep(100);
    await this.waitFor(
      "document.readyState === 'complete' && !!document.getElementById('pb-panel')",
    );
  }

  close(): Promise<Record<string, unknown>> {
    return this.call("Page.close");
  }
}

interface ServedWorker {
  env: TestEnv;
  origin: string;
  stop: () => void;
}

function serveWorker(): ServedWorker {
  const env = createEnv(false, "http://127.0.0.1");

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => fetchWorker(env, request),
  });

  const origin = `http://127.0.0.1:${server.port}`;

  env.PAGEBIN_PUBLIC_ORIGIN = origin;

  return { env, origin, stop: () => server.stop(true) };
}

interface SeedAnchor {
  quote: string;
  prefix?: string;
  suffix?: string;
  hash?: string;
}

interface StoredComment {
  id: string;
  anchor: (SeedAnchor & { version: number }) | null;
  body: string;
  status: string;
  author?: ReviewAuthor;
  replies?: { id: string; body: string; author?: ReviewAuthor; action?: string }[];
  version?: number;
}

async function reviewerRequest(
  env: TestEnv,
  published: Published,
  method: string,
  path: string,
  key: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const payload = body === undefined ? "" : JSON.stringify(body);

  const headers = new Headers({
    "X-PageBin-Author-Key": key,
    "Content-Length": String(payload.length),
  });

  if (body !== undefined) headers.set("Content-Type", "application/json");

  const base = `${env.PAGEBIN_PUBLIC_ORIGIN}/api/artifacts/${published.id}/review/${tokenOf(published.url)}`;

  return fetchWorker(
    env,
    new Request(`${base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: payload }),
    }),
  );
}

async function seedComment(
  env: TestEnv,
  published: Published,
  key: string,
  authorName: string,
  anchor: SeedAnchor | null,
  body: string,
): Promise<StoredComment> {
  const response = await reviewerRequest(env, published, "POST", "/comments", key, {
    anchor: anchor && { prefix: "", suffix: "", ...anchor, version: 1 },
    body,
    authorName,
  });

  expect(response.status).toBe(201);

  return ((await response.json()) as { comment: StoredComment }).comment;
}

async function storedComments(env: TestEnv, published: Published): Promise<StoredComment[]> {
  const response = await reviewerRequest(env, published, "GET", "", "unused-key-0123456789");

  return ((await response.json()) as { review: { comments: StoredComment[] } }).review.comments;
}

const SARAH_KEY = "sarah-key-0123456789abcdef";

const MIKE_KEY = "mike-key-0123456789abcdefgh";

const REGISTER = `<!doctype html><html><head><title>Register</title><style>
body{font:15px/1.5 sans-serif;display:flex;gap:24px;margin:16px}nav{width:220px}main{flex:1}
</style></head><body>
<nav id="explorer"><ul>
<li><a href="#SI-001.01.01">SI-001.01.01</a> Pump controller</li>
<li><a href="#SI-001.01.02">SI-001.01.02</a> Valve actuator</li>
</ul></nav>
<main><div id="detail"></div>
<section><div role="tablist"><button role="tab" id="tab-a" aria-controls="panel-a" aria-selected="true">Overview</button><button role="tab" id="tab-b" aria-controls="panel-b" aria-selected="false">History</button></div>
<div role="tabpanel" id="panel-a">Overview text for the whole register, with more words after it.</div>
<div role="tabpanel" id="panel-b" hidden>History notes: the calibration drift was traced to firmware.</div></section>
<p id="para">Alpha beta gamma delta.</p><p id="other">Unrelated closing paragraph.</p></main>
<script>
const items = {
  "SI-001.01.01": "The pump controller regulates inlet pressure within tolerance.",
  "SI-001.01.02": "The valve actuator closes within two seconds of a trip signal.",
};
function show() {
  const id = location.hash.slice(1) || "SI-001.01.01";
  const body = items[id];
  document.getElementById("detail").innerHTML = body ? "<h2>" + id + "</h2><p>" + body + "</p>" : "<p>Nothing registered under " + id + ".</p>";
}
addEventListener("hashchange", show);
show();
for (const tab of document.querySelectorAll("[role=tab]")) {
  tab.addEventListener("click", () => {
    for (const other of document.querySelectorAll("[role=tab]")) other.setAttribute("aria-selected", String(other === tab));
    for (const panel of document.querySelectorAll("[role=tabpanel]")) panel.hidden = panel.id !== tab.getAttribute("aria-controls");
  });
}
</script></body></html>`;

const text = (selector: string): string =>
  `(document.querySelector(${JSON.stringify(selector)})?.textContent ?? "")`;

const cardOf = (id: string): string =>
  `document.querySelector('#pb-list .pb-card[data-id="${id}"]')`;

const tabCounts =
  "[...document.querySelectorAll('#pb-tabs [data-tab]')].map((b) => [b.dataset.tab, Number(b.querySelector('.n').textContent)])";

const selectTab = (tab: string): string => `document.querySelector('#pb-tab-${tab}').click(); true`;

const setInput = (selector: string, value: string): string =>
  `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`;

const poke = "document.dispatchEvent(new Event('visibilitychange')); true";

describe.skipIf(!CHROME)("review in a browser", () => {
  let browser: Browser;
  let served: ServedWorker;

  beforeAll(async () => {
    browser = await Browser.launch(CHROME);
    served = serveWorker();
  });

  afterAll(async () => {
    served?.stop();
    await browser?.close();
  });

  test("captures the hash route, asks for a name inline, and follows the route on Jump", async () => {
    const published = await publishHtml(served.env, "standard", REGISTER, "shared");
    const page = await browser.open(published.url);
    let frame = await page.frameWorld();

    await page.waitFor(text("#detail h2") + ' === "SI-001.01.01"', frame);
    await page.evaluate('location.hash = "#SI-001.01.02"; true', frame);
    await page.waitFor(text("#detail h2") + ' === "SI-001.01.02"', frame);

    await page.evaluate(
      `(() => {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector("#detail h2"));
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          return true;
        })()`,
      frame,
    );
    await page.waitFor("!document.getElementById('pb-affordance').hidden");
    await page.evaluate("document.getElementById('pb-affordance').click(); true");

    expect(
      await page.evaluate<boolean>(
        "!document.getElementById('pb-composer-name').hidden && document.activeElement.id === 'pb-composer-name' && document.getElementById('pb-composer-save').disabled",
      ),
    ).toBe(true);

    await page.evaluate(setInput("#pb-composer-text", "Is this the right valve?"));

    expect(
      await page.evaluate<boolean>("document.getElementById('pb-composer-save').disabled"),
    ).toBe(true);

    await page.evaluate(setInput("#pb-composer-name", "  Sarah   Chen "));
    await page.evaluate("document.getElementById('pb-composer-save').click(); true");
    expect(await page.waitFor<string>(text(".pb-toast"))).toBe("Comment saved");

    const [saved] = await storedComments(served.env, published);

    expect(saved?.anchor?.hash).toBe("#SI-001.01.02");
    expect(saved?.anchor?.quote).toBe("SI-001.01.02");
    expect(saved?.author?.name).toBe("Sarah Chen");
    expect(saved?.author?.id).toMatch(/^r_[0-9a-f]{12}$/);

    const storedIdentity = await page.evaluate<string[]>(
      `[localStorage.getItem("pagebin:review-author-name"), localStorage.getItem("pagebin:review-author-key:${published.id}"), localStorage.getItem("pagebin:review-author-id:${published.id}")]`,
    );

    expect(storedIdentity[0]).toBe("Sarah Chen");
    expect(storedIdentity[1]).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(storedIdentity[2]).toBe(saved!.author!.id);

    // Highlighted in the detail pane, not in the explorer that repeats the id.
    await page.waitFor("!!document.querySelector('#detail h2 mark[data-pb-id]')", frame);
    expect(await page.evaluate<number>("document.querySelectorAll('nav mark').length", frame)).toBe(
      0,
    );

    // On another route only the explorer has the id, with the wrong context: not highlighted.
    await page.evaluate('location.hash = "#SI-001.01.01"; true', frame);
    await page.waitFor(text("#detail h2") + ' === "SI-001.01.01"', frame);
    await Bun.sleep(400);
    expect(
      await page.evaluate<number>("document.querySelectorAll('mark[data-pb-id]').length", frame),
    ).toBe(0);

    await page.evaluate("document.getElementById('pb-count-btn').click(); true");

    const elsewhereTag = await page.waitFor<string>(
      `${cardOf(saved!.id)}?.querySelector('.pb-tag:not([hidden])')?.textContent`,
    );

    expect(elsewhereTag.trim()).toBe("In #SI-001.01.02");
    expect(
      await page.evaluate<boolean>(
        `${cardOf(saved!.id)}.querySelector('[data-act="jump"]').disabled`,
      ),
    ).toBe(false);
    expect(
      await page.evaluate<string>(
        `${cardOf(saved!.id)}.querySelector('.pb-author .nm').textContent`,
      ),
    ).toBe("Sarah Chen");
    expect(await page.evaluate<string>(text("#pb-ident"))).toContain("Commenting as");

    const historyBefore = await page.evaluate<number>("history.length", frame);

    await page.evaluate(`${cardOf(saved!.id)}.querySelector('[data-act="jump"]').click(); true`);
    await page.waitFor(
      "location.hash === '#SI-001.01.02' && !!document.querySelector('#detail h2 mark[data-pb-id]')",
      frame,
    );
    expect(await page.evaluate<number>("history.length", frame)).toBe(historyBefore);
    await page.waitFor(`!${cardOf(saved!.id)}.querySelector('.pb-tag:not([hidden])')`);

    // A comment in an inactive ARIA tab is on this route, so Jump opens the tab.
    const hidden = await seedComment(
      served.env,
      published,
      MIKE_KEY,
      "Mike",
      { quote: "calibration drift was traced" },
      "Which firmware?",
    );

    await page.evaluate(poke);
    await page.waitFor(`!!${cardOf(hidden.id)}`);
    expect(
      await page.evaluate<boolean>(`!${cardOf(hidden.id)}.querySelector('.pb-tag:not([hidden])')`),
    ).toBe(true);
    await page.evaluate(`${cardOf(hidden.id)}.querySelector('[data-act="jump"]').click(); true`);
    frame = await page.frameWorld();
    await page.waitFor(
      "!document.getElementById('panel-b').hidden && document.getElementById('tab-b').getAttribute('aria-selected') === 'true'",
      frame,
    );
    await page.waitFor(
      "document.querySelector('#panel-b mark[data-pb-id]')?.getClientRects().length > 0",
      frame,
    );

    // A route that never shows the text: Jump reports it missing.
    const ghost = await seedComment(
      served.env,
      published,
      MIKE_KEY,
      "Mike",
      { quote: "ghost text", hash: "#SI-009" },
      "Where did this go?",
    );

    await page.evaluate(poke);

    const ghostTag = await page.waitFor<string>(
      `${cardOf(ghost.id)}?.querySelector('.pb-tag:not([hidden])')?.textContent`,
    );

    expect(ghostTag.trim()).toBe("In #SI-009");
    await page.evaluate(`${cardOf(ghost.id)}.querySelector('[data-act="jump"]').click(); true`);
    await page.waitFor(
      `${cardOf(ghost.id)}?.querySelector('.pb-tag:not([hidden])')?.textContent.includes("Text not found in #SI-009")`,
    );
    expect(
      await page.evaluate<boolean>(
        `${cardOf(ghost.id)}.querySelector('[data-act="jump"]').disabled`,
      ),
    ).toBe(true);
    expect(await page.evaluate<string>(text(".pb-toast"))).toBe("Text not found in #SI-009");

    await page.close();
  }, 60000);

  test("re-highlights after the artifact re-renders, waits out selections, and backs off when fought", async () => {
    const published = await publishHtml(served.env, "standard", REGISTER, "shared");

    await seedComment(
      served.env,
      published,
      SARAH_KEY,
      "Sarah",
      { quote: "beta gamma" },
      "Rename?",
    );

    const page = await browser.open(published.url);
    const frame = await page.frameWorld();
    const mark = "document.querySelector('#para mark[data-pb-id]')";

    await page.waitFor(`${mark}?.textContent === "beta gamma"`, frame);

    // The artifact replaces its own markup: the observer restores the mark.
    await page.evaluate(
      `document.getElementById("para").outerHTML = '<p id="para">Alpha beta gamma delta.</p>'; true`,
      frame,
    );
    await page.waitFor(`${mark}?.textContent === "beta gamma"`, frame, 2000);

    // Text changing elsewhere leaves matching marks alone.
    await page.evaluate(`${mark}.pbTestTag = "kept"; true`, frame);
    await page.evaluate(`document.getElementById("other").append(" More."); true`, frame);
    await Bun.sleep(400);
    expect(await page.evaluate<string>(`${mark}?.pbTestTag`, frame)).toBe("kept");

    // A rewrite waits while the reader holds a selection.
    await page.evaluate(
      `(() => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById("other"));
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          const m = ${mark};
          m.replaceWith(...m.childNodes);
          return true;
        })()`,
      frame,
    );
    await Bun.sleep(500);
    expect(await page.evaluate<boolean>(`!${mark}`, frame)).toBe(true);
    await page.evaluate("getSelection().removeAllRanges(); true", frame);
    await page.waitFor(`${mark}?.textContent === "beta gamma"`, frame, 2000);

    // An artifact that strips every mark it sees: the observer gives up after its budget.
    const strips = await page.evaluate<number>(
      `new Promise((resolve) => {
          let count = 0;
          const strip = () => {
            for (const m of document.querySelectorAll("mark[data-pb-id]")) {
              m.replaceWith(...m.childNodes);
              count += 1;
            }
          };
          const fighter = new MutationObserver(strip);
          fighter.observe(document.body, { childList: true, subtree: true });
          strip();
          setTimeout(() => {
            fighter.disconnect();
            resolve(count);
          }, 3000);
        })`,
      frame,
    );

    expect(strips).toBeGreaterThan(2);
    expect(strips).toBeLessThanOrEqual(10);

    await page.evaluate("document.dispatchEvent(new PointerEvent('pointerdown')); true", frame);
    await page.waitFor(`${mark}?.textContent === "beta gamma"`, frame, 9000);

    await page.close();
  }, 60000);

  test("stacks overlapping comments, colours authors, filters, polls, replies, and enforces ownership", async () => {
    const published = await publishHtml(served.env, "standard", REGISTER, "shared");

    const sarahs = await seedComment(
      served.env,
      published,
      SARAH_KEY,
      "Sarah",
      { quote: "Overview text for the", suffix: " whole register" },
      "Too vague.",
    );

    const mikes = await seedComment(
      served.env,
      published,
      MIKE_KEY,
      "Mike",
      { quote: "for the whole register", prefix: "Overview text " },
      "Agree, needs scope.",
    );

    const page = await browser.open(published.url);

    await page.evaluate(
      `localStorage.setItem("pagebin:review-author-name", "Sarah"); localStorage.setItem("pagebin:review-author-key:${published.id}", ${JSON.stringify(SARAH_KEY)}); true`,
    );
    await page.reload();

    const frame = await page.frameWorld();

    await page.waitFor("!!document.querySelector('mark[data-pb-id] mark[data-pb-id]')", frame);
    await page.evaluate(
      "document.querySelector('mark[data-pb-id] mark[data-pb-id]').click(); true",
      frame,
    );

    const stacked = await page.waitFor<string[]>(
      "(() => { const ids = [...document.querySelectorAll('#pb-popover .pb-card')].map((c) => c.dataset.id); return ids.length === 2 && document.querySelectorAll('#pb-popover hr.pb-sep').length === 1 ? ids : null; })()",
    );

    // Sarah's quote is shorter, so its mark is the inner one.
    expect(stacked).toEqual([sarahs.id, mikes.id]);

    const avatarColor = (id: string): string =>
      `document.querySelector('#pb-popover .pb-card[data-id="${id}"] .pb-avatar').style.getPropertyValue("--a")`;

    expect(await page.evaluate<string>(avatarColor(sarahs.id))).toBe("var(--pb-a0)");
    expect(await page.evaluate<string>(avatarColor(mikes.id))).toBe("var(--pb-a1)");

    await page.evaluate(
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); document.getElementById('pb-popover').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true",
    );
    await page.evaluate("document.getElementById('pb-count-btn').click(); true");
    await page.waitFor(`!!${cardOf(mikes.id)}`);

    const visibleActions = (id: string): string =>
      `[...${cardOf(id)}.querySelectorAll('.meta [data-act]')].filter((b) => !b.hidden).map((b) => b.dataset.act)`;

    // crypto.subtle derives the reader's id from the stored key, so Sarah owns her comment.
    await page.waitFor(`${visibleActions(sarahs.id)}.includes("delete")`);
    expect(await page.evaluate<string[]>(visibleActions(sarahs.id))).toEqual([
      "reply",
      "jump",
      "edit",
      "delete",
    ]);
    expect(await page.evaluate<string[]>(visibleActions(mikes.id))).toEqual(["reply", "jump"]);

    const chips =
      "[...document.querySelectorAll('#pb-filters .pb-fchip')].map((c) => c.querySelector('.lbl').textContent + ' ' + c.querySelector('.ct').textContent)";

    expect(await page.evaluate<string[]>(chips)).toEqual(["All 2", "Mine 1", "Sarah 1", "Mike 1"]);

    // Mike replies on Sarah's thread; a poll brings it in and Sarah can no longer delete.
    const reply = await reviewerRequest(
      served.env,
      published,
      "POST",
      `/comments/${sarahs.id}/replies`,
      MIKE_KEY,
      { body: "Seconded.", authorName: "Mike" },
    );

    expect(reply.status).toBe(201);
    await page.evaluate(poke);
    await page.waitFor(
      `${cardOf(sarahs.id)}?.querySelector('.pb-reply .body')?.textContent === "Seconded."`,
    );

    // Below the replies, the comment's own Edit button would read as the last reply's.
    expect(
      await page.evaluate<boolean>(
        `${cardOf(sarahs.id)}.querySelector('.meta').getBoundingClientRect().bottom <= ${cardOf(sarahs.id)}.querySelector('.pb-replies').getBoundingClientRect().top`,
      ),
    ).toBe(true);
    expect(await page.evaluate<string[]>(visibleActions(sarahs.id))).toEqual([
      "reply",
      "jump",
      "edit",
    ]);
    expect(await page.evaluate<string[]>(chips)).toEqual(["All 2", "Mine 1", "Sarah 1", "Mike 2"]);

    // Mine filters the list and the document's highlights together.
    await page.evaluate(
      "document.querySelector('#pb-filters [data-filter=\"mine\"]').click(); true",
    );
    await page.waitFor(`!${cardOf(mikes.id)} && !!${cardOf(sarahs.id)}`);
    await page.waitFor(
      `[...new Set([...document.querySelectorAll('mark[data-pb-id]')].map((m) => m.dataset.pbId))].join() === ${JSON.stringify(sarahs.id)}`,
      frame,
    );
    await page.evaluate(
      "document.querySelector('#pb-filters [data-filter=\"all\"]').click(); true",
    );
    await page.waitFor(`!!${cardOf(mikes.id)}`);

    // Sarah replies to Mike from the panel; the saved reply carries her identity.
    await page.evaluate(`(() => {
      window.__pbReviewGets = [];
      const origFetch = window.fetch;
      window.fetch = (input, init) => {
        if ((!init || !init.method || init.method === "GET") && String(input).includes("/review/")) {
          window.__pbReviewGets.push(Boolean(init && init.headers && init.headers["If-None-Match"]));
        }
        return origFetch(input, init);
      };
      return true;
    })()`);
    await page.evaluate(`${cardOf(mikes.id)}.querySelector('[data-act="reply"]').click(); true`);
    await page.waitFor(`document.activeElement?.dataset.keep === "reply-body:${mikes.id}"`);
    await page.evaluate(setInput(`[data-keep="reply-body:${mikes.id}"]`, "Will scope it."));
    await page.evaluate(
      `${cardOf(mikes.id)}.querySelector('[data-act="reply-send"]').click(); true`,
    );
    await page.waitFor(
      `${cardOf(mikes.id)}?.querySelector('.pb-reply:not([data-rid^="local-"]) .body')?.textContent === "Will scope it."`,
    );

    // Settling a mutation clears the cached ETag so the next poll is unconditional.
    await page.evaluate(poke);
    await page.waitFor("window.__pbReviewGets.length >= 1");
    expect(await page.evaluate<boolean>("window.__pbReviewGets[0]")).toBe(false);

    // Reopening Reply after send or cancel starts with a cleared input.
    await page.evaluate(`${cardOf(mikes.id)}.querySelector('[data-act="reply"]').click(); true`);
    await page.waitFor(`document.activeElement?.dataset.keep === "reply-body:${mikes.id}"`);
    expect(
      await page.evaluate<string>(
        `document.querySelector('[data-keep="reply-body:${mikes.id}"]').value`,
      ),
    ).toBe("");
    await page.evaluate(setInput(`[data-keep="reply-body:${mikes.id}"]`, "Discard this draft."));
    await page.evaluate(
      `${cardOf(mikes.id)}.querySelector('[data-act="reply-cancel"]').click(); true`,
    );
    await page.evaluate(`${cardOf(mikes.id)}.querySelector('[data-act="reply"]').click(); true`);
    await page.waitFor(`document.activeElement?.dataset.keep === "reply-body:${mikes.id}"`);
    expect(
      await page.evaluate<string>(
        `document.querySelector('[data-keep="reply-body:${mikes.id}"]').value`,
      ),
    ).toBe("");
    await page.evaluate(
      `${cardOf(mikes.id)}.querySelector('[data-act="reply-cancel"]').click(); true`,
    );

    const afterReply = (await storedComments(served.env, published)).find((c) => c.id === mikes.id);

    expect(afterReply?.replies?.[0]?.author?.name).toBe("Sarah");
    expect(afterReply?.replies?.[0]?.author?.id).toBe(
      `r_${new Bun.CryptoHasher("sha256").update(SARAH_KEY).digest("hex").slice(0, 12)}`,
    );

    // A general comment has no quote and sorts first.
    await page.evaluate("document.getElementById('pb-general-btn').click(); true");
    await page.evaluate(setInput("#pb-general-text", "Overall this reads well."));
    await page.evaluate("document.getElementById('pb-general-save').click(); true");
    expect(await page.waitFor<string>(text(".pb-toast"))).toBe("Comment saved");

    const general = (await storedComments(served.env, published)).find((c) => c.anchor === null);

    expect(general?.body).toBe("Overall this reads well.");
    expect(general?.version).toBe(1);

    const firstCard = "document.querySelector('#pb-list .pb-card')";

    await page.waitFor(`${firstCard}?.dataset.id === ${JSON.stringify(general!.id)}`);
    expect(
      await page.evaluate<string>(`${firstCard}.querySelector('.pb-tag').textContent.trim()`),
    ).toBe("General");
    expect(await page.evaluate<boolean>(`${firstCard}.querySelector('.pb-quote').hidden`)).toBe(
      true,
    );

    // Mike's chip includes Sarah's anchored thread because he replied there.
    await page.evaluate(
      "[...document.querySelectorAll('#pb-filters [data-filter]')].find((b) => b.querySelector('.lbl').textContent === 'Mike').click(); true",
    );
    expect(
      await page.evaluate<boolean>(
        `!!${cardOf(sarahs.id)} && !!${cardOf(mikes.id)} && !${cardOf(general!.id)}`,
      ),
    ).toBe(true);
    expect(await page.evaluate(tabCounts)).toEqual([
      ["all", 2],
      ["open", 2],
      ["addressed", 0],
    ]);
    await page.evaluate(
      "document.querySelector('#pb-filters [data-filter=\"all\"]').click(); true",
    );

    // The publisher resolves Mike's comment with a note; the collapsed card says so.
    const resolved = await authorized(
      served.env,
      "POST",
      `/api/artifacts/${published.id}/review/resolve`,
      new Blob([JSON.stringify({ commentIds: [mikes.id], reply: "Scoped in v2." })], {
        type: "application/json",
      }),
    );

    expect(resolved.status).toBe(200);
    await page.evaluate(poke);

    const resolvedTag = await page.waitFor<string>(
      `${cardOf(mikes.id)}?.classList.contains("collapsed") && ${cardOf(mikes.id)}.querySelector('.pb-tag').textContent`,
    );

    expect(resolvedTag.trim()).toBe("Resolved · 2 replies");
    expect(
      await page.evaluate<string>(`${cardOf(mikes.id)}.querySelector('.pb-resnote').textContent`),
    ).toBe("Agent: Scoped in v2.");
    expect(
      await page.evaluate<string>(text('#pb-filters [data-filter="a:p:publisher"] .lbl')),
    ).toBe("Agent");
    expect(
      await page.evaluate<boolean>(
        `!!document.querySelector('#pb-filters [data-filter="a:p:publisher"] .pb-avatar svg')`,
      ),
    ).toBe(true);
    const mikeCard = cardOf(mikes.id);
    const collapse = `${mikeCard}.querySelector('[data-act="collapse"]')`;

    expect(
      await page.evaluate<string>(`${mikeCard}.querySelector('.pb-by .pb-avatar').textContent`),
    ).toBe("MI");
    expect(await page.evaluate<boolean>(`${collapse}.hidden`)).toBe(true);
    expect(await page.evaluate<string>(`${mikeCard}.querySelector('.pb-snippet').innerText`)).toBe(
      "Agree, needs scope.",
    );
    await page.evaluate(`${mikeCard}.querySelector('.pb-resnote').click(); true`);
    expect(
      await page.evaluate<string>(
        `${cardOf(mikes.id)}.querySelector('.status-addressed .pb-author').innerText`,
      ),
    ).toBe("Agent");
    expect(
      await page.evaluate<boolean>(
        `!!${mikeCard}.querySelector('.status-addressed .pb-avatar svg')`,
      ),
    ).toBe(true);
    expect(await page.evaluate<boolean>(`${collapse}.hidden`)).toBe(false);
    await page.evaluate(`${collapse}.click(); true`);
    expect(await page.evaluate<boolean>(`${mikeCard}.classList.contains('collapsed')`)).toBe(true);
    await page.evaluate(`${mikeCard}.querySelector('.pb-summary .pb-quote').click(); true`);
    expect(
      await page.evaluate<boolean>(`${mikeCard}.querySelector('button.pb-quote').hidden`),
    ).toBe(false);
    await page.evaluate(`${collapse}.click(); true`);
    await page.evaluate(`${mikeCard}.querySelector('.pb-snippet').click(); true`);
    expect(await page.evaluate<boolean>(`${mikeCard}.querySelector('.pb-replies').hidden`)).toBe(
      false,
    );
    expect(await page.evaluate<string>(text("#pb-foot-note"))).toBe("2 open · 3 threads");
    expect(await page.evaluate<string>(text("#pb-count"))).toBe("2");
    expect(
      await page.evaluate<boolean>(
        "document.getElementById('pb-count-btn').classList.contains('has-open')",
      ),
    ).toBe(true);
    expect(await page.evaluate(tabCounts)).toEqual([
      ["all", 3],
      ["open", 2],
      ["addressed", 1],
    ]);
    await page.evaluate(selectTab("open"));
    expect(await page.evaluate<boolean>(`!${cardOf(mikes.id)} && !!${cardOf(sarahs.id)}`)).toBe(
      true,
    );
    await page.evaluate(selectTab("addressed"));
    expect(await page.evaluate<boolean>(`!!${cardOf(mikes.id)} && !${cardOf(sarahs.id)}`)).toBe(
      true,
    );
    await page.evaluate(selectTab("all"));

    // Canceling Reopen clears its draft before reopening asks for a reason.
    await page.evaluate(`${cardOf(mikes.id)}.querySelector('[data-act="reopen"]').click(); true`);
    await page.evaluate(setInput(`[data-keep="reopen-body:${mikes.id}"]`, "Never mind."));
    await page.evaluate(
      `${cardOf(mikes.id)}.querySelector('[data-act="reopen-cancel"]').click(); true`,
    );
    await page.evaluate(`${cardOf(mikes.id)}.querySelector('[data-act="reopen"]').click(); true`);
    expect(
      await page.evaluate<string>(
        `document.querySelector('[data-keep="reopen-body:${mikes.id}"]').value`,
      ),
    ).toBe("");
    await page.evaluate(setInput(`[data-keep="reopen-body:${mikes.id}"]`, "Still unclear."));
    await page.evaluate(
      `${cardOf(mikes.id)}.querySelector('[data-act="reopen-send"]').click(); true`,
    );
    await page.waitFor(`!${cardOf(mikes.id)}?.classList.contains("addressed")`);

    const reopened = (await storedComments(served.env, published)).find((c) => c.id === mikes.id);
    const last = reopened?.replies?.at(-1);

    expect(reopened?.status).toBe("open");
    expect(last?.action).toBe("reopened");
    expect(last?.body).toBe("Still unclear.");
    expect(last?.author?.name).toBe("Sarah");

    await page.close();
  }, 60000);

  test("keeps a growing composer and reply box on screen beside the anchored text", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `<p id="p${i}">Paragraph ${i} text.</p>`);

    const published = await publishHtml(
      served.env,
      "standard",
      `<!doctype html><html><head><style>body{margin:0}p{height:60px;margin:0}</style></head><body>${lines.join("")}</body></html>`,
      "owner",
    );

    const page = await browser.open(published.url);
    const frame = await page.frameWorld();
    const longText = Array.from({ length: 80 }, (_, i) => `Line ${i}`).join("\n");

    const layoutOf = (host: string, field: string): string => `(() => {
      const box = document.querySelector(${JSON.stringify(host)}).getBoundingClientRect();
      const area = document.querySelector(${JSON.stringify(field)});
      const foot = area.parentElement.querySelector("[data-submit]").getBoundingClientRect();
      return {
        top: box.top,
        bottom: box.bottom,
        submitBottom: foot.bottom,
        viewport: innerHeight,
        frameTop: document.querySelector("iframe").getBoundingClientRect().top,
        areaHeight: area.clientHeight,
        scrolls: area.scrollHeight > area.clientHeight,
      };
    })()`;

    interface Layout {
      top: number;
      bottom: number;
      submitBottom: number;
      viewport: number;
      frameTop: number;
      areaHeight: number;
      scrolls: boolean;
    }

    const composerLayout = layoutOf("#pb-composer", "#pb-composer-text");

    for (const index of [0, 6, 11]) {
      await page.evaluate(
        `(() => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById("p${index}"));
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          return true;
        })()`,
        frame,
      );
      await page.waitFor("!document.getElementById('pb-affordance').hidden");
      await page.evaluate("document.getElementById('pb-affordance').click(); true");
      await page.evaluate(setInput("#pb-composer-text", longText));

      const layout = await page.evaluate<Layout>(composerLayout);

      const quote = await page.evaluate<{ top: number; bottom: number }>(
        "(() => { const r = document.querySelector('mark[data-pb-draft]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()",
        frame,
      );

      expect(layout.top).toBeGreaterThanOrEqual(44);
      expect(layout.bottom).toBeLessThanOrEqual(layout.viewport);
      expect(layout.submitBottom).toBeLessThanOrEqual(layout.bottom);
      expect(layout.scrolls).toBe(true);
      expect(layout.areaHeight).toBeGreaterThan(100);
      expect(
        layout.top >= layout.frameTop + quote.bottom ||
          layout.bottom <= layout.frameTop + quote.top,
      ).toBe(true);

      if (index < 11) {
        await page.evaluate("document.getElementById('pb-composer-cancel').click(); true");
      }
    }

    await page.evaluate(setInput("#pb-composer-text", "Short note."));
    await page.evaluate("document.getElementById('pb-composer-save').click(); true");
    await page.waitFor(`${text(".pb-toast")} === "Comment saved"`);
    await page.waitFor("!!document.querySelector('mark[data-pb-id]')", frame);
    await page.evaluate("document.querySelector('mark[data-pb-id]').click(); true", frame);
    await page.waitFor("!document.getElementById('pb-popover').hidden");
    await page.evaluate("document.querySelector('#pb-popover [data-act=\"edit\"]').click(); true");
    await page.evaluate(setInput("#pb-popover .edit textarea", longText));

    const popover = await page.evaluate<{ top: number; bottom: number; viewport: number }>(
      "(() => { const r = document.getElementById('pb-popover').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, viewport: innerHeight }; })()",
    );

    expect(popover.top).toBeGreaterThanOrEqual(44);
    expect(popover.bottom).toBeLessThanOrEqual(popover.viewport);

    await page.close();
  }, 60000);

  test("moves the composer with its text and holds it at the screen edge when the text leaves", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `<p id="p${i}">Paragraph ${i} text.</p>`);

    const published = await publishHtml(
      served.env,
      "standard",
      `<!doctype html><html><head><style>body{margin:0}p{height:60px;margin:0}</style></head><body>${lines.join("")}</body></html>`,
      "owner",
    );

    const page = await browser.open(published.url);
    const frame = await page.frameWorld();

    await page.evaluate(
      `(() => {
        scrollTo(0, 1200);
        const range = document.createRange();
        range.selectNodeContents(document.getElementById("p25"));
        getSelection().addRange(range);
        return true;
      })()`,
      frame,
    );
    await page.waitFor("!document.getElementById('pb-affordance').hidden");
    await page.evaluate("document.getElementById('pb-affordance').click(); true");
    await page.evaluate(setInput("#pb-composer-text", "Half-written"));
    await page.waitFor("document.getElementById('pb-composer').getAnimations().length === 0");

    const composerBox =
      "(() => { const r = document.getElementById('pb-composer').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, viewport: innerHeight }; })()";

    const scrollTo = async (
      y: number,
    ): Promise<{ top: number; bottom: number; viewport: number }> => {
      await page.evaluate(
        `new Promise((resolve) => { scrollTo(0, ${y}); requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50))); })`,
        frame,
      );

      return page.evaluate(composerBox);
    };

    const start = await scrollTo(1201);
    const moved = await scrollTo(1301);

    expect(Math.round(start.top - moved.top)).toBe(100);

    const textAbove = await scrollTo(2600);

    expect(textAbove.top).toBe(44);

    const textBelow = await scrollTo(0);

    expect(textBelow.bottom).toBeCloseTo(textBelow.viewport - 12, 0);

    const back = await scrollTo(1301);

    expect(back.top).toBeGreaterThan(44);
    expect(back.bottom).toBeLessThan(back.viewport - 12);
    expect(await page.evaluate<string>("document.getElementById('pb-composer-text').value")).toBe(
      "Half-written",
    );

    await page.close();
  }, 60000);

  test("owner mode filters decisions and comments, exits preview, and posts an anchored comment without a name", async () => {
    const document = `<!doctype html><html><body><p>Plan body text.</p><section data-pb-decision="size"><h3>Page size?</h3><label><input type="radio" name="size" value="50" checked>50</label><label><input type="radio" name="size" value="100">100</label></section></body></html>`;
    const published = await publishHtml(served.env, "standard", document, "owner");

    // General comments created by an older viewer still render and count.
    const legacy = await seedComment(
      served.env,
      published,
      SARAH_KEY,
      "Sarah",
      null,
      "Earlier feedback",
    );

    const resolved = await authorized(
      served.env,
      "POST",
      `/api/artifacts/${published.id}/review/resolve`,
      new Blob([JSON.stringify({ commentIds: [legacy.id] })], { type: "application/json" }),
    );

    expect(resolved.status).toBe(200);

    const page = await browser.open(published.url);
    const frame = await page.frameWorld();

    await page.evaluate("document.getElementById('pb-count-btn').click(); true");
    await page.waitFor(`!!document.querySelector('#pb-list .pb-drow') && !!${cardOf(legacy.id)}`);
    // Without a quote or resolution note, the comment itself still opens the thread.
    const summary = `${cardOf(legacy.id)}.querySelector('button.pb-summary')`;

    expect(await page.evaluate<string>(`${summary}.innerText`)).toBe("Earlier feedback");
    await page.evaluate(`${summary}.focus(); true`);
    await page.call("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      text: "\r",
      windowsVirtualKeyCode: 13,
    });
    await page.call("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    expect(await page.evaluate<boolean>(`${cardOf(legacy.id)}.querySelector('.body').hidden`)).toBe(
      false,
    );
    expect(
      await page.evaluate<boolean>(
        "!!document.getElementById('pb-copy-response') && !document.getElementById('pb-ident') && !document.getElementById('pb-general-btn')",
      ),
    ).toBe(true);
    expect(await page.evaluate<string>(text("#pb-count"))).toBe("1");
    expect(
      await page.evaluate<boolean>(
        "document.getElementById('pb-count-btn').classList.contains('has-open')",
      ),
    ).toBe(false);

    await page.evaluate(
      `(() => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector("p"));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        return true;
      })()`,
      frame,
    );
    await page.waitFor("!document.getElementById('pb-affordance').hidden");
    await page.evaluate("document.getElementById('pb-affordance').click(); true");
    expect(await page.evaluate<boolean>("document.getElementById('pb-composer-name').hidden")).toBe(
      true,
    );
    await page.evaluate(setInput("#pb-composer-text", "Ship it."));
    await page.evaluate("document.getElementById('pb-composer-save').click(); true");
    expect(await page.waitFor<string>(text(".pb-toast"))).toBe("Comment saved");

    const anchored = (await storedComments(served.env, published)).find((c) => c.id !== legacy.id)!;

    expect(anchored.anchor?.quote).toBe("Plan body text.");
    expect(anchored.author).toBeUndefined();
    expect(await page.evaluate(tabCounts)).toEqual([
      ["all", 3],
      ["open", 1],
      ["addressed", 1],
      ["decisions", 1],
    ]);
    await page.evaluate("document.getElementById('pb-preview-btn').click(); true");
    expect(await page.evaluate<string>(text("#pb-preview-text"))).toContain("Ship it.");
    await page.evaluate(selectTab("open"));
    expect(
      await page.evaluate<boolean>(
        `document.getElementById('pb-preview').hidden && !!${cardOf(anchored.id)} && !${cardOf(legacy.id)} && !document.querySelector('#pb-list .pb-drow')`,
      ),
    ).toBe(true);
    await page.evaluate(selectTab("addressed"));
    expect(await page.evaluate<boolean>(`!!${cardOf(legacy.id)} && !${cardOf(anchored.id)}`)).toBe(
      true,
    );
    await page.evaluate(
      "document.getElementById('pb-tab-addressed').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); true",
    );
    expect(
      await page.evaluate<boolean>(
        "document.activeElement.id === 'pb-tab-decisions' && document.activeElement.getAttribute('aria-selected') === 'true' && !!document.querySelector('#pb-list .pb-drow') && !document.querySelector('#pb-list .pb-card')",
      ),
    ).toBe(true);
    await page.evaluate(selectTab("all"));
    expect(
      await page.evaluate<number>(
        "document.querySelectorAll('#pb-list .pb-card, #pb-list .pb-drow').length",
      ),
    ).toBe(3);

    await page.close();
  }, 60000);
});
