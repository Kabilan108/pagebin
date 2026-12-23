import { describe, expect, test } from "bun:test";

import { dashboardHtml } from "../worker/dashboard";
import worker from "../worker/index";
import {
  FRAME_GRANT_TTL_SECONDS,
  LOGIN_FRAGMENT_SCRIPT,
  mintFrameGrant,
  mintSessionCookie,
  sanitizeNextPath,
} from "../worker/auth";
import { type ReviewRecord, REVIEW_LIMITS } from "../shared/review";
import {
  DASHBOARD_INDEX_KEY,
  EMPTY_REVIEW_COUNTS,
  removeDashboardIndexEntry,
  updateDashboardIndexReviewCounts,
  upsertDashboardIndexEntry,
  type DashboardIndexEntry,
} from "../worker/dashboard-index";

interface StoredObject {
  bytes: ArrayBuffer;
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType?: string };
  etag: string;
  uploaded: Date;
}

interface BucketPause {
  release: Promise<void>;
  started: () => void;
}

interface BucketPausePair {
  bucketPause: BucketPause;
  control: ReviewGetPause;
}

class MemoryR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  failHtmlDelete = false;
  failMetadataPut = false;
  throwAfterMetadataPut = false;
  failDashboardIndexPut = false;
  invalidateNextConditionalPut = false;
  invalidateConditionalPuts = 0;
  maxMetadataGets = 0;
  metadataGetDelayMs = 0;
  pauseBeforeNextMetadataPut: BucketPause | null = null;
  pauseBeforeNextReviewPut: BucketPause | null = null;
  pauseBeforeNextThumbnailHead: BucketPause | null = null;
  pauseBeforeNextThumbnailPut: BucketPause | null = null;
  pauseNextMetadataGetAfterRead: BucketPause | null = null;
  reviewObjectsFirstOnNextList = false;
  listPageSize = Number.POSITIVE_INFINITY;
  listRequestCount = 0;
  headRequestCount = 0;
  private activeMetadataGets = 0;
  private etagSequence = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options: {
      customMetadata?: Record<string, string>;
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      sha256?: string;
    } = {},
  ): Promise<{ etag: string } | null> {
    if (this.failDashboardIndexPut && key === DASHBOARD_INDEX_KEY) {
      throw new Error("dashboard index put failed");
    }

    if (this.failMetadataPut && key.endsWith("/metadata.json")) {
      throw new Error("metadata put failed");
    }

    if (options.onlyIf && key.endsWith("/metadata.json") && this.pauseBeforeNextMetadataPut) {
      const pause = this.pauseBeforeNextMetadataPut;
      this.pauseBeforeNextMetadataPut = null;
      pause.started();
      await pause.release;
    }

    if (options.onlyIf && key.endsWith("/review.json") && this.pauseBeforeNextReviewPut) {
      const pause = this.pauseBeforeNextReviewPut;
      this.pauseBeforeNextReviewPut = null;
      pause.started();
      await pause.release;
    }

    if (key.endsWith("/thumbnail") && this.pauseBeforeNextThumbnailPut) {
      const pause = this.pauseBeforeNextThumbnailPut;
      this.pauseBeforeNextThumbnailPut = null;
      pause.started();
      await pause.release;
    }

    if (
      (this.invalidateNextConditionalPut || this.invalidateConditionalPuts > 0) &&
      options.onlyIf?.etagMatches
    ) {
      this.invalidateNextConditionalPut = false;

      if (this.invalidateConditionalPuts > 0) this.invalidateConditionalPuts -= 1;
      const current = this.objects.get(key);

      if (current) {
        this.objects.set(key, { ...current, etag: this.nextEtag() });
      }
    }

    if (options.onlyIf?.etagMatches && this.objects.get(key)?.etag !== options.onlyIf.etagMatches) {
      return null;
    }

    if (options.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;

    if (value instanceof ReadableStream) value = await new Response(value).arrayBuffer();

    if (options.sha256) {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

      if (hash !== options.sha256) throw new Error("Checksum mismatch");
    }

    if (typeof value === "string") {
      const bytes = copyArrayBuffer(new TextEncoder().encode(value));
      const etag = contentEtag(bytes);

      this.objects.set(key, {
        bytes,
        ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
        ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
        etag,
        uploaded: new Date(),
      });

      if (this.throwAfterMetadataPut && key.endsWith("/metadata.json")) {
        throw new Error("metadata put committed but response was lost");
      }

      return { etag };
    }

    if (ArrayBuffer.isView(value)) {
      const bytes = copyArrayBuffer(value);
      const etag = contentEtag(bytes);

      this.objects.set(key, {
        bytes,
        ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
        ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
        etag,
        uploaded: new Date(),
      });

      return { etag };
    }

    const etag = contentEtag(value);

    this.objects.set(key, {
      bytes: value,
      ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
      ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
      etag,
      uploaded: new Date(),
    });

    return { etag };
  }

  async head(key: string) {
    this.headRequestCount += 1;

    if (key.endsWith("/thumbnail") && this.pauseBeforeNextThumbnailHead) {
      const pause = this.pauseBeforeNextThumbnailHead;
      this.pauseBeforeNextThumbnailHead = null;
      pause.started();
      await pause.release;
    }

    const object = this.objects.get(key);

    return object
      ? {
          size: object.bytes.byteLength,
          etag: object.etag,
          httpEtag: `"${object.etag}"`,
          ...(object.customMetadata ? { customMetadata: object.customMetadata } : {}),
          ...(object.httpMetadata ? { httpMetadata: object.httpMetadata } : {}),
        }
      : null;
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<{
    body: ReadableStream<Uint8Array> | null;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
    etag: string;
    httpEtag: string;
    size: number;
    customMetadata?: Record<string, string>;
    httpMetadata?: { contentType?: string };
  } | null> {
    const tracksConcurrency = key.endsWith("/metadata.json");

    if (tracksConcurrency) {
      this.activeMetadataGets += 1;
      this.maxMetadataGets = Math.max(this.maxMetadataGets, this.activeMetadataGets);

      if (this.metadataGetDelayMs > 0) {
        await Bun.sleep(this.metadataGetDelayMs);
      }
    }

    const object = this.objects.get(key);

    if (tracksConcurrency && this.pauseNextMetadataGetAfterRead) {
      const pause = this.pauseNextMetadataGetAfterRead;
      this.pauseNextMetadataGetAfterRead = null;
      pause.started();
      await pause.release;
    }

    if (tracksConcurrency) {
      this.activeMetadataGets -= 1;
    }

    if (!object) {
      return null;
    }

    return {
      arrayBuffer: async () => object.bytes,
      body: new Response(
        options?.range
          ? object.bytes.slice(options.range.offset, options.range.offset + options.range.length)
          : object.bytes,
      ).body,
      ...(object.customMetadata ? { customMetadata: object.customMetadata } : {}),
      ...(object.httpMetadata ? { httpMetadata: object.httpMetadata } : {}),
      etag: object.etag,
      httpEtag: `"${object.etag}"`,
      size: object.bytes.byteLength,
      text: async () => new TextDecoder().decode(object.bytes),
    };
  }

  async delete(key: string): Promise<void> {
    if (this.failHtmlDelete && (key.endsWith("/index.html") || key.includes("/content/"))) {
      throw new Error("html delete failed");
    }

    this.objects.delete(key);
  }

  async list(options: { cursor?: string; prefix?: string } = {}): Promise<{
    cursor?: string;
    objects: { key: string; uploaded: Date; etag: string }[];
    truncated: boolean;
  }> {
    this.listRequestCount += 1;
    const offset = Number(options.cursor ?? "0");

    const reviewObjectsFirst = this.reviewObjectsFirstOnNextList;
    this.reviewObjectsFirstOnNextList = false;

    const objects = [...this.objects.keys()]
      .filter((key) => !options.prefix || key.startsWith(options.prefix))
      .sort((left, right) => {
        if (!reviewObjectsFirst) return left.localeCompare(right);

        const leftReview = left.endsWith("/review.json");
        const rightReview = right.endsWith("/review.json");

        if (leftReview !== rightReview) return leftReview ? -1 : 1;

        return left.localeCompare(right);
      })
      .map((key) => ({
        key,
        uploaded: this.objects.get(key)?.uploaded ?? new Date(0),
        etag: this.objects.get(key)?.etag ?? "",
      }));

    const page = objects.slice(offset, offset + this.listPageSize);
    const nextOffset = offset + page.length;
    const truncated = nextOffset < objects.length;

    return {
      ...(truncated ? { cursor: String(nextOffset) } : {}),
      objects: page,
      truncated,
    };
  }

  private nextEtag(): string {
    this.etagSequence += 1;

    return `etag-${this.etagSequence}`;
  }
}

interface TestEnv {
  ARTIFACTS: MemoryR2Bucket;
  PAGEBIN_MAX_BYTES: string;
  PAGEBIN_PUBLISH_TOKEN: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
  PAGEBIN_CAPABILITY_KEY?: string;
  PAGEBIN_CAPABILITY_KEY_VERSION?: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
  PAGEBIN_SESSION_SECRET?: string;
  PAGEBIN_SESSION_COOKIE_DOMAIN?: string;
  PAGEBIN_ADMIN_GOOGLE_EMAILS?: string;
  PAGEBIN_ADMIN_ORIGIN?: string;
  PAGEBIN_STAGE_ADMIN?: string;
}

describe("worker", () => {
  test("rejects legacy Access credentials without a session cookie", async () => {
    const env = createEnv();

    for (const headers of [
      { "Cf-Access-Jwt-Assertion": "legacy-access-jwt" },
      { Cookie: "CF_Authorization=legacy-access-jwt" },
    ]) {
      const response = await worker.fetch(
        new Request("https://admin.page-bin.com/api/dashboard/artifacts", { headers }),
        env as never,
      );

      expect(response.status).toBe(401);
    }
  });

  test("publishes, serves, rejects wrong tokens, and deletes artifacts", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const viewerResponse = await worker.fetch(new Request(published.url), env as never);
    const viewerHtml = await viewerResponse.text();

    expect(viewerResponse.status).toBe(200);
    expect(viewerHtml).toContain(
      'sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"',
    );
    expect(viewerHtml).toContain('allow="clipboard-write; fullscreen" allowfullscreen');
    expect(viewerHtml).toContain('class="pagebin-bar"');
    expect(viewerHtml).toContain('id="pagebin-vnum">1<');
    expect(viewerHtml).not.toContain('class="pb-agent ');
    expect(viewerHtml).not.toContain('class="pb-agent-name"');
    expect(viewerHtml).toContain("/version/");
    expect(viewerHtml).not.toContain("setInterval(");
    expect(viewerHtml).toContain("setTimeout(pagebinPoll, pagebinDelayMs)");
    expect(viewerHtml).toContain('document.addEventListener("visibilitychange"');
    expect(viewerResponse.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");

    const rawUrl = published.url.replace("/p/", "/raw/");
    const rawResponse = await worker.fetch(new Request(rawUrl), env as never);

    expect(rawResponse.status).toBe(200);
    expect(await rawResponse.text()).toContain("<script>");
    expect(rawResponse.headers.get("Cache-Control")).toContain("no-transform");
    expect(rawResponse.headers.get("Content-Security-Policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals",
    );

    const wrongTokenResponse = await worker.fetch(
      new Request(`${published.url.slice(0, published.url.lastIndexOf("/") + 1)}wrong`),
      env as never,
    );

    expect(wrongTokenResponse.status).toBe(404);

    const deleteResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(deleteResponse.status).toBe(200);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(404);
  });

  test("defaults review on and accepts review off for multipart publishes", async () => {
    const env = createEnv();
    const defaulted = await publishFixture(env);
    const disabled = await publishFixture(env, { review: false });

    expect(defaulted.review).toBe(true);
    expect(disabled.review).toBe(false);
    expect((await readMetadataFixture(env, defaulted.id)).review).toBe(true);
    expect((await readMetadataFixture(env, disabled.id)).review).toBe(false);

    const list = await worker.fetch(
      new Request("https://pagebin.test/api/artifacts", {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const artifacts = (await list.json()) as { artifacts: Array<{ id: string; review: boolean }> };

    expect(artifacts.artifacts.find((artifact) => artifact.id === defaulted.id)?.review).toBe(true);
    expect(artifacts.artifacts.find((artifact) => artifact.id === disabled.id)?.review).toBe(false);
  });

  test("rejects non-boolean review settings at every metadata boundary", async () => {
    const env = createEnv();

    const invalidMultipart = createMultipartBody({
      fields: { sandbox: "standard", review: "off" },
      file: { contents: "<!doctype html><p>invalid</p>", filename: "plan.html" },
    });

    const multipartResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(invalidMultipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${invalidMultipart.boundary}`,
        },
        body: invalidMultipart.body,
      }),
      env as never,
    );

    const published = await publishFixture(env);

    const patchResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ review: "false" }),
      }),
      env as never,
    );

    const bundleResponse = await uploadRequest(env, "/api/uploads", {
      entrypoint: "plan.html",
      filename: "plan.html",
      files: [
        {
          path: "plan.html",
          size: 0,
          sha256: new Bun.CryptoHasher("sha256").update("").digest("hex"),
        },
      ],
      review: "false",
    });

    expect(multipartResponse.status).toBe(400);
    expect(patchResponse.status).toBe(400);
    expect(bundleResponse.status).toBe(400);
  });

  test("shows known agents as icons and falls back to an escaped name", async () => {
    const env = createEnv();

    const knownAgents = [
      ["amp", "amp", "Amp"],
      ["claude-code", "claudecode", "Claude Code"],
      ["codex", "codex", "Codex"],
      ["opencode", "opencode", "OpenCode"],
    ] as const;

    const customArtifact = await publishFixture(env, { attributes: { agent: "custom <agent>" } });

    for (const [agent, icon, label] of knownAgents) {
      const artifact = await publishFixture(env, { attributes: { agent } });
      const liveHtml = await (await worker.fetch(new Request(artifact.url), env as never)).text();

      const pinnedHtml = await (
        await worker.fetch(new Request(`${artifact.url}/v/1`), env as never)
      ).text();

      for (const html of [liveHtml, pinnedHtml]) {
        expect(html).toContain(`class="pb-agent" title="Published by ${label}"`);
        expect(html).toContain(`src="/icons/${icon}.svg" alt="${label}"`);
      }
    }

    const customHtml = await (
      await worker.fetch(new Request(customArtifact.url), env as never)
    ).text();

    expect(customHtml).toContain(
      '<span class="pb-agent-name" title="Publishing agent">custom &lt;agent&gt;</span>',
    );
  });

  test("updates artifact content while preserving the existing viewer URL", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const updateResponse = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>updated</h1>",
      filename: "updated-plan.html",
    });

    const payload = (await updateResponse.json()) as {
      contentSha256: string;
      filename: string;
      id: string;
      revision: number;
      version: number;
      updatedAt: string;
      size: number;
    };

    const rawResponse = await worker.fetch(
      new Request(published.url.replace("/p/", "/raw/")),
      env as never,
    );

    const versionResponse = await worker.fetch(
      new Request(
        published.url.replace("/p/", "/api/artifacts/").replace(/\/([^/]+)$/, "/version/$1"),
      ),
      env as never,
    );

    const versionPayload = (await versionResponse.json()) as {
      id: string;
      contentSha256: string;
      revision: number;
      version: number;
      updatedAt: string;
      size: number;
    };

    expect(updateResponse.status).toBe(200);
    expect(payload.id).toBe(published.id);
    expect(payload.filename).toBe("updated-plan.html");
    expect(typeof payload.updatedAt).toBe("string");
    expect(payload.size).toBe(31);
    expect(payload.revision).toBe(2);
    expect(payload.version).toBe(2);
    expect(payload.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(rawResponse.status).toBe(200);
    expect(await rawResponse.text()).toBe("<!doctype html><h1>updated</h1>");
    expect(versionResponse.status).toBe(200);
    expect(versionPayload).toEqual({
      id: published.id,
      contentSha256: payload.contentSha256,
      revision: 2,
      version: 2,
      updatedAt: payload.updatedAt,
      size: 31,
      watchLeaseUntil: null,
      ownerOnly: false,
    });
  });

  test("seeds content history on publish and appends it on update", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const initial = await readMetadataFixture(env, published.id);

    expect(published.version).toBe(1);
    expect(initial.versions).toHaveLength(1);
    expect(initial.versions[0]).toMatchObject({
      version: 1,
      contentKey: initial.contentKey,
      contentSha256: initial.contentSha256,
      size: initial.size,
      createdAt: initial.updatedAt,
    });

    const response = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>second</h1>",
      filename: "second.html",
    });

    const payload = (await response.json()) as { version: number };
    const updated = await readMetadataFixture(env, published.id);

    expect(payload.version).toBe(2);
    expect(updated.versions.map((entry) => entry.version)).toEqual([1, 2]);
    expect(updated.versions.at(-1)).toMatchObject({
      version: 2,
      contentKey: updated.contentKey,
      contentSha256: updated.contentSha256,
      size: updated.size,
    });
  });

  test("deduplicates identical content without creating version noise", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const before = env.ARTIFACTS.objects.get(metadataKey);
    const objectCount = env.ARTIFACTS.objects.size;
    const contents = "<!doctype html><script>globalThis.ok = true</script>";

    const noOpResponse = await updateFixtureResponse(env, published.id, {
      contents,
      filename: "plan.html",
    });

    const noOp = (await noOpResponse.json()) as { revision: number; version: number };

    expect(noOpResponse.status).toBe(200);
    expect(noOp).toMatchObject({ revision: 1, version: 1 });
    expect(env.ARTIFACTS.objects.get(metadataKey)?.etag).toBe(before?.etag);
    expect(env.ARTIFACTS.objects.size).toBe(objectCount);

    const metadataOnlyResponse = await updateFixtureResponse(
      env,
      published.id,
      { contents, filename: "plan.html" },
      {
        attributes: JSON.stringify({ title: "Renamed" }),
        ttlSeconds: "604800",
      },
    );

    const metadataOnly = (await metadataOnlyResponse.json()) as {
      expiresAt: string | null;
      revision: number;
      version: number;
    };

    const stored = await readMetadataFixture(env, published.id);

    expect(metadataOnlyResponse.status).toBe(200);
    expect(metadataOnly.revision).toBe(2);
    expect(metadataOnly.version).toBe(1);
    expect(metadataOnly.expiresAt).not.toBeNull();
    expect(stored.versions).toHaveLength(1);
    expect(stored.attributes).toEqual({ title: "Renamed" });
    expect(env.ARTIFACTS.objects.size).toBe(objectCount);
  });

  test("reconciles stale version history before deduplicating an update", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const metadataObject = await env.ARTIFACTS.get(metadataKey);

    if (!metadataObject) {
      throw new Error("Missing published metadata.");
    }

    const staleMetadata = JSON.parse(await metadataObject.text()) as Record<string, unknown>;
    const currentContents = "<!doctype html><h1>out-of-band content</h1>";
    const currentContentKey = `artifacts/${published.id}/content/2-old-worker.html`;
    const currentContentSha256 = await sha256ForTest(currentContents);
    const updatedAt = new Date(Date.now() + 1000).toISOString();

    await env.ARTIFACTS.put(currentContentKey, currentContents);
    await env.ARTIFACTS.put(
      metadataKey,
      JSON.stringify({
        ...staleMetadata,
        contentKey: currentContentKey,
        contentSha256: currentContentSha256,
        size: new TextEncoder().encode(currentContents).byteLength,
        revision: 2,
        updatedAt,
      }),
    );

    const token = new URL(published.url).pathname.split("/").at(-1) ?? "";

    const versionsResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/versions/${token}`),
      env as never,
    );

    const versionsPayload = (await versionsResponse.json()) as {
      version: number;
      versions: Array<{ version: number; contentSha256: string | null; current: boolean }>;
    };

    expect(versionsResponse.status).toBe(200);
    expect(versionsPayload.version).toBe(2);
    expect(versionsPayload.versions).toEqual([
      expect.objectContaining({ version: 1, current: false }),
      expect.objectContaining({
        version: 2,
        contentSha256: currentContentSha256,
        current: true,
      }),
    ]);

    const updateResponse = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><script>globalThis.ok = true</script>",
      filename: "plan.html",
    });

    const updatePayload = (await updateResponse.json()) as {
      contentSha256: string;
      revision: number;
      version: number;
    };

    const reconciled = await readMetadataFixture(env, published.id);

    expect(updateResponse.status).toBe(200);
    expect(updatePayload).toMatchObject({
      contentSha256: await sha256ForTest("<!doctype html><script>globalThis.ok = true</script>"),
      revision: 3,
      version: 3,
    });
    expect(reconciled.versions.map((entry) => entry.version)).toEqual([1, 2, 3]);
    expect(reconciled.versions[1]).toMatchObject({
      version: 2,
      contentKey: currentContentKey,
      contentSha256: currentContentSha256,
      createdAt: updatedAt,
    });
    expect(reconciled.versions.at(-1)).toMatchObject({
      version: 3,
      contentKey: reconciled.contentKey,
      contentSha256: reconciled.contentSha256,
      size: reconciled.size,
    });
  });

  test("caps retained history while keeping content version numbers monotonic", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    for (let version = 2; version <= 12; version += 1) {
      const response = await updateFixtureResponse(env, published.id, {
        contents: `<!doctype html><h1>version ${version}</h1>`,
        filename: "plan.html",
      });

      expect(response.status).toBe(200);
    }

    const metadata = await readMetadataFixture(env, published.id);

    expect(metadata.versions).toHaveLength(10);
    expect(metadata.versions.map((entry) => entry.version)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(metadata.versions.at(-1)).toMatchObject({
      version: 12,
      contentKey: metadata.contentKey,
      contentSha256: metadata.contentSha256,
      size: metadata.size,
    });
  });

  test("marks a retained version as current without appending on rollback", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>second</h1>",
      filename: "second.html",
    });
    const before = await readMetadataFixture(env, published.id);
    const originalKey = before.versions[0]?.contentKey;
    const response = await rollbackFixtureResponse(env, published.id, 1);
    const payload = (await response.json()) as { revision: number; version: number };
    const after = await readMetadataFixture(env, published.id);

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ revision: 3, version: 1 });
    expect(after.contentKey).toBe(originalKey);
    expect(after.currentVersion).toBe(1);
    expect(after.versions.map((entry) => entry.version)).toEqual([1, 2]);
    expect(
      await (
        await worker.fetch(new Request(published.url.replace("/p/", "/raw/")), env as never)
      ).text(),
    ).toContain("globalThis.ok");

    const updateAfterRollback = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>third</h1>",
      filename: "third.html",
    });

    const updatePayload = (await updateAfterRollback.json()) as { version: number };
    const resumed = await readMetadataFixture(env, published.id);

    expect(updatePayload.version).toBe(3);
    expect(resumed.currentVersion).toBe(3);
    expect(resumed.versions.map((entry) => entry.version)).toEqual([1, 2, 3]);

    expect((await rollbackFixtureResponse(env, published.id, 99)).status).toBe(400);
    expect(
      (
        await worker.fetch(
          new Request(`https://pagebin.test/api/artifacts/${published.id}/rollback`, {
            method: "POST",
            headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
            body: JSON.stringify({ version: 1 }),
          }),
          env as never,
        )
      ).status,
    ).toBe(401);
  });

  test("lets only dashboard owners restore a version from the viewer", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const token = viewerToken(published.url);
    expect(
      (
        await updateFixtureResponse(env, published.id, {
          contents: "<!doctype html><h1>second</h1>",
          filename: "second.html",
        })
      ).status,
    ).toBe(200);

    const publicOrigin = "https://page-bin.com";
    const ownerOrigin = "http://localhost";

    for (const suffix of ["", "/v/1"]) {
      const path = `/p/${published.id}/${token}${suffix}`;
      const publicViewer = await worker.fetch(new Request(publicOrigin + path), env as never);
      const ownerViewer = await worker.fetch(new Request(ownerOrigin + path), env as never);

      expect(publicViewer.status).toBe(200);
      expect(ownerViewer.status).toBe(200);
      expect(await publicViewer.text()).not.toContain('<button class="pb-restore"');
      expect(await ownerViewer.text()).toContain('aria-label="Restore v1 as Latest"');
    }

    const restore = (origin: string, capability: string, mutationHeader: boolean) =>
      worker.fetch(
        new Request(`${origin}/api/artifacts/${published.id}/rollback/${capability}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(mutationHeader ? { "X-PageBin-Dashboard": "1" } : {}),
          },
          body: JSON.stringify({ version: 1 }),
        }),
        env as never,
      );

    expect((await restore(publicOrigin, token, true)).status).toBe(401);
    expect((await restore(ownerOrigin, "wrong-token", true)).status).toBe(404);
    expect((await restore(ownerOrigin, token, false)).status).toBe(403);
    expect((await readMetadataFixture(env, published.id)).currentVersion).toBe(2);

    const restored = await restore(ownerOrigin, token, true);

    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ version: 1, revision: 3 });
  });

  test("sets and clears the live watch indicator without changing the revision or update time", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const initial = await readMetadataFixture(env, published.id);
    const leasePath = `/api/artifacts/${published.id}/watch-lease`;
    const versionPath = `https://page-bin.com/api/artifacts/${published.id}/version/${viewerToken(published.url)}`;
    const liveDot = '<span id="pagebin-live"';

    const viewerHtml = async (suffix = "") =>
      (await worker.fetch(new Request(published.url + suffix), env as never)).text();

    expect(await viewerHtml()).not.toContain(liveDot);
    expect(
      (
        await worker.fetch(
          new Request(`https://page-bin.com${leasePath}`, { method: "POST" }),
          env as never,
        )
      ).status,
    ).toBe(421);
    expect(
      (
        await worker.fetch(
          new Request(`https://api.page-bin.com${leasePath}`, { method: "POST" }),
          env as never,
        )
      ).status,
    ).toBe(401);

    for (const ttlSeconds of [14, 301, 30.5, "90", null]) {
      expect((await uploadRequest(env, leasePath, { ttlSeconds })).status).toBe(400);
    }

    const now = Date.now;
    const start = now();
    Date.now = () => start;

    try {
      env.ARTIFACTS.invalidateConditionalPuts = 2;

      const lease = await uploadRequest(env, leasePath);
      const watchLeaseUntil = new Date(start + 90_000).toISOString();

      expect(lease.status).toBe(200);
      expect(await lease.json()).toEqual({ id: published.id, watchLeaseUntil });
      expect(
        await (await worker.fetch(new Request(versionPath), env as never)).json(),
      ).toMatchObject({
        revision: initial.revision,
        updatedAt: initial.updatedAt,
        watchLeaseUntil,
      });
      expect(await viewerHtml()).toContain(liveDot);
      expect(await viewerHtml("/v/1")).not.toContain(liveDot);

      Date.now = () => start + 90_001;
      expect(await viewerHtml()).not.toContain(liveDot);
      expect((await uploadRequest(env, leasePath, { ttlSeconds: 15 })).status).toBe(200);
      expect(await viewerHtml()).toContain(liveDot);

      const cleared = await uploadRequest(env, leasePath, undefined, "DELETE");

      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toEqual({ id: published.id, watchLeaseUntil: null });
      expect(
        await (await worker.fetch(new Request(versionPath), env as never)).json(),
      ).toMatchObject({
        revision: initial.revision,
        updatedAt: initial.updatedAt,
        watchLeaseUntil: null,
      });
      expect(await viewerHtml()).not.toContain(liveDot);
    } finally {
      Date.now = now;
    }
  });

  test("treats a retried rollback to the current content as a no-op", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>second</h1>",
      filename: "second.html",
    });
    const firstRollback = await rollbackFixtureResponse(env, published.id, 1);
    const firstPayload = (await firstRollback.json()) as { revision: number; version: number };
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const beforeRetry = await readMetadataFixture(env, published.id);
    const etagBeforeRetry = env.ARTIFACTS.objects.get(metadataKey)?.etag;

    expect(firstPayload).toMatchObject({ revision: 3, version: 1 });

    for (let retry = 0; retry < 3; retry += 1) {
      const retryResponse = await rollbackFixtureResponse(env, published.id, 1);
      const retryPayload = (await retryResponse.json()) as { revision: number; version: number };

      expect(retryResponse.status).toBe(200);
      expect(retryPayload).toMatchObject({ revision: 3, version: 1 });
    }

    const afterRetries = await readMetadataFixture(env, published.id);

    expect(afterRetries).toEqual(beforeRetry);
    expect(afterRetries.versions.map((entry) => entry.version)).toEqual([1, 2]);
    expect(env.ARTIFACTS.objects.get(metadataKey)?.etag).toBe(etagBeforeRetry);
  });

  test("serves pinned raw content and polls revisions from the pinned viewer URL", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>second</h1>",
      filename: "second.html",
    });

    const pinnedRaw = await worker.fetch(
      new Request(`${published.url.replace("/p/", "/raw/")}/v/1`),
      env as never,
    );

    const pinnedViewer = await worker.fetch(new Request(`${published.url}/v/1`), env as never);
    const viewerHtml = await pinnedViewer.text();

    expect(pinnedRaw.status).toBe(200);
    expect(await pinnedRaw.text()).toContain("globalThis.ok");
    expect(pinnedViewer.status).toBe(200);
    expect(viewerHtml).toContain('allow="clipboard-write; fullscreen" allowfullscreen');
    expect(viewerHtml).toContain('id="pagebin-vnum">1<');
    expect(viewerHtml).toContain(`href="/p/${published.id}/`);
    expect(viewerHtml).toContain('id="pagebin-dd"');
    expect(viewerHtml).toContain("pagebinPoll");
    expect(viewerHtml).toContain(`/api/artifacts/${published.id}/version/`);
    expect(viewerHtml).toContain("location.reload()");
    expect(viewerHtml).not.toContain("location.href = pagebinCopyPath");
    expect((await worker.fetch(new Request(`${published.url}/v/0`), env as never)).status).toBe(
      404,
    );
    expect((await worker.fetch(new Request(`${published.url}/v/99`), env as never)).status).toBe(
      404,
    );

    const wrongTokenUrl = `${published.url.slice(0, published.url.lastIndexOf("/") + 1)}wrong/v/1`;
    expect((await worker.fetch(new Request(wrongTokenUrl), env as never)).status).toBe(404);

    const expiring = await publishFixture(env, { ttlSeconds: "1" });
    const originalDateNow = Date.now;

    try {
      Date.now = () => originalDateNow() + 2000;
      expect((await worker.fetch(new Request(`${expiring.url}/v/1`), env as never)).status).toBe(
        404,
      );
      expect(
        (
          await worker.fetch(
            new Request(`${expiring.url.replace("/p/", "/raw/")}/v/1`),
            env as never,
          )
        ).status,
      ).toBe(404);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("lists token-authorized versions on the public origin without exposing content keys", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>second</h1>",
      filename: "second.html",
    });
    const token = new URL(published.url).pathname.split("/").at(-1) ?? "";

    const response = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${published.id}/versions/${token}`),
      env as never,
    );

    const responseBody = await response.text();

    const payload = JSON.parse(responseBody) as {
      id: string;
      version: number;
      versions: Array<{ version: number; current: boolean }>;
    };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ id: published.id, version: 2 });
    expect(payload.versions).toEqual([
      expect.objectContaining({ version: 1, current: false }),
      expect.objectContaining({ version: 2, current: true }),
    ]);
    expect(responseBody).not.toContain("contentKey");
    expect(
      (
        await worker.fetch(
          new Request(`https://page-bin.com/api/artifacts/${published.id}/versions/wrong`),
          env as never,
        )
      ).status,
    ).toBe(404);

    const detail = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const detailBody = await detail.text();

    expect(detailBody).not.toContain("contentKey");
    expect(JSON.parse(detailBody)).toMatchObject({ version: 2 });
  });

  test("changes or removes TTL without uploading content", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const expiringResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ ttlSeconds: 604800 }),
      }),
      env as never,
    );

    const expiring = (await expiringResponse.json()) as {
      expiresAt: string | null;
      revision: number;
    };

    expect(expiringResponse.status).toBe(200);
    expect(expiring.expiresAt).not.toBeNull();
    expect(expiring.revision).toBe(2);

    const permanentResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ ttlSeconds: null }),
      }),
      env as never,
    );

    const permanent = (await permanentResponse.json()) as {
      expiresAt: string | null;
      revision: number;
    };

    expect(permanentResponse.status).toBe(200);
    expect(permanent.expiresAt).toBeNull();
    expect(permanent.revision).toBe(3);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(200);
  });

  test("commits content and TTL as one conditional metadata update", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><h1>expiring update</h1>", filename: "updated.html" },
      { ttlSeconds: "604800" },
    );

    const payload = (await response.json()) as { expiresAt: string | null; revision: number };

    expect(response.status).toBe(200);
    expect(payload.expiresAt).not.toBeNull();
    expect(payload.revision).toBe(2);
  });

  test("preserves expiration when a content update omits TTL", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { ttlSeconds: "604800" });

    const beforeResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const before = (await beforeResponse.json()) as { expiresAt: string | null };

    const updateResponse = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>still expiring</h1>",
      filename: "updated.html",
    });

    const updated = (await updateResponse.json()) as { expiresAt: string | null };

    expect(updateResponse.status).toBe(200);
    expect(before.expiresAt).not.toBeNull();
    expect(updated.expiresAt).toBe(before.expiresAt);
  });

  test("requires publisher authorization to update artifacts", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const multipart = createMultipartBody({
      fields: {},
      file: {
        contents: "<!doctype html><h1>updated</h1>",
        filename: "updated-plan.html",
      },
    });

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/content`, {
        body: multipart.body,
        headers: {
          "Content-Length": String(multipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
        },
        method: "PUT",
      }),
      env as never,
    );

    expect(response.status).toBe(401);
  });

  test("requires publisher authorization", async () => {
    const env: TestEnv = {
      ARTIFACTS: new MemoryR2Bucket(),
      PAGEBIN_MAX_BYTES: "10485760",
      PAGEBIN_PUBLISH_TOKEN: "publish-secret",
    };

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        body: new FormData(),
      }),
      env as never,
    );

    expect(response.status).toBe(401);
  });

  test("lists stored artifact metadata without view tokens", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/artifacts", {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const payload = (await response.json()) as {
      artifacts: Array<{
        createdAt: string;
        expiresAt: string | null;
        filename: string;
        id: string;
        review: boolean;
        sandbox: string;
        size: number;
        revision: number;
        contentSha256: string;
      }>;
    };

    const token = new URL(published.url).pathname.split("/").at(-1);

    expect(response.status).toBe(200);
    expect(payload.artifacts).toHaveLength(1);
    expect(typeof payload.artifacts[0]?.createdAt).toBe("string");
    expect(payload.artifacts[0]).toEqual({
      attributes: {},
      createdAt: payload.artifacts[0]?.createdAt,
      expiresAt: null,
      filename: "plan.html",
      id: published.id,
      review: true,
      reviewMode: "owner",
      sandbox: "standard",
      visibility: "link",
      shareExpiresAt: null,
      archived: false,
      size: 52,
      revision: 1,
      contentSha256: payload.artifacts[0]?.contentSha256,
    });
    expect(payload.artifacts[0]?.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(payload)).not.toContain(token ?? "");
  });

  test("returns one artifact's verification metadata to authorized clients", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const payload = (await response.json()) as {
      id: string;
      revision: number;
      contentSha256: string;
    };

    expect(response.status).toBe(200);
    expect(payload.id).toBe(published.id);
    expect(payload.revision).toBe(1);
    expect(payload.contentSha256).toMatch(/^[a-f0-9]{64}$/);

    const unauthorized = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`),
      env as never,
    );

    expect(unauthorized.status).toBe(401);
  });

  test("uses the display filename multipart field for stored metadata", async () => {
    const env = createEnv();

    const multipart = createMultipartBody({
      fields: {
        filename: "agent-report.md",
        sandbox: "standard",
      },
      file: {
        contents: "<!doctype html><h1>rendered markdown</h1>",
        filename: "agent-report.html",
      },
    });

    const publishResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(multipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
        },
        body: multipart.body,
      }),
      env as never,
    );

    const listResponse = await worker.fetch(
      new Request("https://pagebin.test/api/artifacts", {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const payload = (await listResponse.json()) as {
      artifacts: Array<{ filename: string }>;
    };

    expect(publishResponse.status).toBe(201);
    expect(payload.artifacts[0]?.filename).toBe("agent-report.md");
  });

  test("stores validated artifact attributes and merges them on update", async () => {
    const env = createEnv();

    const multipart = createMultipartBody({
      fields: {
        attributes: JSON.stringify({
          title: "Dashboard plan",
          project: "pagebin",
          sourceHost: "sietch",
          artifactType: "plan",
        }),
      },
      file: { contents: "<!doctype html><h1>plan</h1>", filename: "plan.html" },
    });

    const publishResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(multipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
        },
        body: multipart.body,
      }),
      env as never,
    );

    const published = (await publishResponse.json()) as PublishedArtifact & {
      attributes: Record<string, string>;
    };

    expect(published.attributes).toEqual({
      title: "Dashboard plan",
      project: "pagebin",
      sourceHost: "sietch",
      tags: ["plan"],
    });

    const updateResponse = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><h1>done</h1>", filename: "plan.html" },
      { attributes: JSON.stringify({ gitCommit: "abc123", artifactType: "report" }) },
    );

    const updated = (await updateResponse.json()) as { attributes: Record<string, string> };

    expect(updated.attributes).toEqual({
      title: "Dashboard plan",
      project: "pagebin",
      sourceHost: "sietch",
      gitCommit: "abc123",
      tags: ["plan"],
    });
  });

  test("rejects invalid artifact tags on publish", async () => {
    const env = createEnv();

    for (const tags of [["Has Space"], "work", Array.from({ length: 21 }, (_, i) => `t${i}`)]) {
      const multipart = createMultipartBody({
        fields: { attributes: JSON.stringify({ tags }) },
        file: { contents: "<!doctype html><h1>plan</h1>", filename: "plan.html" },
      });

      const response = await worker.fetch(
        new Request("https://pagebin.test/api/publish", {
          method: "POST",
          headers: {
            Authorization: "Bearer publish-secret",
            "Content-Length": String(multipart.byteLength),
            "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
          },
          body: multipart.body,
        }),
        env as never,
      );

      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("tags");
    }
  });

  test("rejects invalid artifact attributes on update with a client error", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><h1>updated</h1>", filename: "plan.html" },
      { attributes: JSON.stringify({ tags: ["not a tag"] }) },
    );

    expect(response.status).toBe(400);
  });

  test("rejects unknown artifact attributes", async () => {
    const env = createEnv();

    const multipart = createMultipartBody({
      fields: { attributes: JSON.stringify({ secretViewerToken: "nope" }) },
      file: { contents: "<!doctype html><h1>plan</h1>", filename: "plan.html" },
    });

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(multipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
        },
        body: multipart.body,
      }),
      env as never,
    );

    expect(response.status).toBe(400);
  });

  test("accepts and discards legacy status attributes", async () => {
    const env = createEnv();

    const multipart = createMultipartBody({
      fields: { attributes: JSON.stringify({ title: "Legacy client", status: "active" }) },
      file: { contents: "<!doctype html><h1>legacy</h1>", filename: "legacy.html" },
    });

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(multipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
        },
        body: multipart.body,
      }),
      env as never,
    );

    const payload = (await response.json()) as { attributes: Record<string, string> };

    expect(response.status).toBe(201);
    expect(payload.attributes).toEqual({ title: "Legacy client" });
  });

  test("uses the display filename multipart field when updating metadata", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const updateResponse = await updateFixtureResponse(
      env,
      published.id,
      {
        contents: "<!doctype html><h1>rendered markdown update</h1>",
        filename: "agent-report.html",
      },
      { filename: "agent-report.md" },
    );

    const updatePayload = (await updateResponse.json()) as { filename: string };

    const listResponse = await worker.fetch(
      new Request("https://pagebin.test/api/artifacts", {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const listPayload = (await listResponse.json()) as {
      artifacts: Array<{ filename: string }>;
    };

    expect(updateResponse.status).toBe(200);
    expect(updatePayload.filename).toBe("agent-report.md");
    expect(listPayload.artifacts[0]?.filename).toBe("agent-report.md");
  });

  test("requires publisher authorization to list artifacts", async () => {
    const env = createEnv();

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/artifacts"),
      env as never,
    );

    expect(response.status).toBe(401);
  });

  test("reissues a viewer URL and revokes the old token", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    const payload = (await response.json()) as {
      expiresAt: string | null;
      id: string;
      sandbox: string;
      url: string;
      revision: number;
    };

    expect(response.status).toBe(200);
    expect(payload.id).toBe(published.id);
    expect(payload.url).toStartWith(`https://pagebin.test/p/${published.id}/`);
    expect(payload.url).not.toBe(published.url);
    expect(payload.expiresAt).toBeNull();
    expect(payload.sandbox).toBe("standard");
    expect(payload.revision).toBe(2);
    expect((await worker.fetch(new Request(payload.url), env as never)).status).toBe(200);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(404);
  });

  test("requires publisher authorization to reissue artifacts", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
        method: "POST",
      }),
      env as never,
    );

    expect(response.status).toBe(401);
  });

  test("does not reissue expired artifacts", async () => {
    const env = createEnv();
    const originalDateNow = Date.now;
    const published = await publishFixture(env, { ttlSeconds: "1" });

    try {
      Date.now = () => originalDateNow() + 2000;

      const response = await worker.fetch(
        new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
          method: "POST",
          headers: { Authorization: "Bearer publish-secret" },
        }),
        env as never,
      );

      expect(response.status).toBe(410);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("strict sandbox disables iframe permissions and raw CSP allowances", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { sandbox: "strict" });
    const viewerResponse = await worker.fetch(new Request(published.url), env as never);
    const viewerHtml = await viewerResponse.text();

    const rawResponse = await worker.fetch(
      new Request(published.url.replace("/p/", "/raw/")),
      env as never,
    );

    expect(viewerHtml).toContain(" sandbox ");
    expect(viewerHtml).not.toContain("allow-scripts");
    expect(viewerHtml).not.toContain("clipboard-write");
    expect(viewerHtml).not.toContain("fullscreen");
    expect(viewerHtml).not.toContain("allow-modals");
    expect(rawResponse.headers.get("Content-Security-Policy")).toBe("sandbox");

    const readerBase = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const readerResponses = [
      await worker.fetch(new Request(readerBase), env as never),
      await reviewJsonRequest(
        `${readerBase}/comments`,
        "POST",
        {
          anchor: { quote: "strict", prefix: "", suffix: "", version: 1 },
          body: "Hidden",
        },
        env,
      ),
      await reviewJsonRequest(
        `${readerBase}/comments/hidden-comment`,
        "PATCH",
        { body: "Hidden edit" },
        env,
      ),
      await worker.fetch(
        new Request(`${readerBase}/comments/hidden-comment`, { method: "DELETE" }),
        env as never,
      ),
      await reviewJsonRequest(
        `${readerBase}/decisions/hidden-decision`,
        "PUT",
        {
          id: "hidden-decision",
          question: "Hidden?",
          controls: [{ name: "hidden", type: "select", default: "yes" }],
          values: { hidden: "yes" },
          interacted: true,
          answeredVersion: 1,
          clientSeq: { page: "strict-page", n: 1 },
        },
        env,
      ),
    ];

    for (const response of readerResponses) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Artifact not found." });
    }
  });

  test("expired and unknown artifacts return 404", async () => {
    const env = createEnv();
    const originalDateNow = Date.now;
    const published = await publishFixture(env, { ttlSeconds: "1" });

    try {
      Date.now = () => originalDateNow() + 2000;
      const expiredResponse = await worker.fetch(new Request(published.url), env as never);

      const unknownResponse = await worker.fetch(
        new Request("https://pagebin.test/p/unknownunknownunknown/t"),
        env as never,
      );

      expect(expiredResponse.status).toBe(404);
      expect(expiredResponse.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(expiredResponse.headers.get("Content-Security-Policy")).toContain(
        "default-src 'none'",
      );
      expect(await expiredResponse.text()).toContain("Artifact not found");
      expect(unknownResponse.status).toBe(404);
      expect(await unknownResponse.text()).toContain("Artifact not found");
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("site routes use the branded 404 while API routes keep plain errors", async () => {
    const env = createEnv();

    const siteResponse = await worker.fetch(
      new Request("https://pagebin.test/missing"),
      env as never,
    );

    const apiResponse = await worker.fetch(
      new Request("https://pagebin.test/api/missing"),
      env as never,
    );

    expect(siteResponse.status).toBe(404);
    expect(siteResponse.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(siteResponse.headers.get("X-Robots-Tag")).toContain("noindex");
    expect(await siteResponse.text()).toContain("<title>Artifact not found · PageBin</title>");
    expect(apiResponse.status).toBe(404);
    expect(apiResponse.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await apiResponse.text()).toBe("Not found.\n");
  });

  test("scheduled cleanup deletes expired artifacts and keeps active artifacts", async () => {
    const env = createEnv();
    const originalDateNow = Date.now;
    const expired = await publishFixture(env, { ttlSeconds: "1" });
    const active = await publishFixture(env, { ttlSeconds: "1209600" });

    try {
      Date.now = () => originalDateNow() + 2000;

      await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);

      expect(await env.ARTIFACTS.get(`artifacts/${expired.id}/metadata.json`)).toBeNull();
      expect(await env.ARTIFACTS.get(`artifacts/${expired.id}/index.html`)).toBeNull();
      expect(await env.ARTIFACTS.get(`artifacts/${active.id}/metadata.json`)).not.toBeNull();
      expect(await env.ARTIFACTS.get(`artifacts/${active.id}/index.html`)).not.toBeNull();
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("scheduled cleanup keeps metadata for retry if HTML deletion fails", async () => {
    const env = createEnv();
    const originalDateNow = Date.now;
    const expired = await publishFixture(env, { ttlSeconds: "1" });

    env.ARTIFACTS.failHtmlDelete = true;

    try {
      Date.now = () => originalDateNow() + 2000;

      await withSuppressedConsoleError(() =>
        worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext),
      );

      expect(await env.ARTIFACTS.get(`artifacts/${expired.id}/metadata.json`)).not.toBeNull();
      expect(await env.ARTIFACTS.get(`artifacts/${expired.id}/index.html`)).not.toBeNull();
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("metadata stores only the token hash", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const metadata = await env.ARTIFACTS.get(`artifacts/${published.id}/metadata.json`);
    const token = new URL(published.url).pathname.split("/").at(-1);
    const metadataText = await metadata?.text();

    expect(metadataText).toContain("tokenHash");
    expect(metadataText).not.toContain(token ?? "");
  });

  test("encrypts viewer-token recovery and exposes it only through the authorized dashboard", async () => {
    const env = createEnv({
      PAGEBIN_CAPABILITY_KEY: base64UrlForTest(new TextEncoder().encode("k".repeat(32))),
      PAGEBIN_CAPABILITY_KEY_VERSION: "test-v1",
      PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
    });

    const published = await publishFixture(env);
    const token = new URL(published.url).pathname.split("/").at(-1) ?? "";
    const metadata = await env.ARTIFACTS.get(`artifacts/${published.id}/metadata.json`);
    const metadataText = await metadata?.text();

    expect(published.url).toStartWith("https://page-bin.com/p/");
    expect(metadataText).toContain("encryptedToken");
    expect(metadataText).not.toContain(token);

    const dashboard = await worker.fetch(new Request("http://localhost/"), env as never);
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain("PageBin artifacts");

    const listResponse = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts"),
      env as never,
    );

    const list = (await listResponse.json()) as {
      artifacts: Array<{ id: string; linkRecoverable: boolean }>;
    };

    expect(list.artifacts[0]).toMatchObject({ id: published.id, linkRecoverable: true });

    const linkResponse = await worker.fetch(
      new Request(`http://localhost/api/dashboard/artifacts/${published.id}/link`),
      env as never,
    );

    const link = (await linkResponse.json()) as { url: string };
    expect(link.url).toBe(published.url);

    const openResponse = await worker.fetch(
      new Request(`http://localhost/api/dashboard/artifacts/${published.id}/open`),
      env as never,
    );

    expect(openResponse.status).toBe(303);
    expect(openResponse.headers.get("Location")).toBe(published.url);

    const reissueResponse = await worker.fetch(
      new Request(`http://localhost/api/dashboard/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    const reissued = (await reissueResponse.json()) as { url: string };
    expect(reissued.url).not.toBe(published.url);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(404);
    expect((await worker.fetch(new Request(reissued.url), env as never)).status).toBe(200);

    const missingCsrf = await worker.fetch(
      new Request(`http://localhost/api/dashboard/artifacts/${published.id}/reissue`, {
        method: "POST",
      }),
      env as never,
    );

    expect(missingCsrf.status).toBe(403);
  });

  test("omits expired artifacts from the dashboard index", async () => {
    const env = createEnv();
    const originalDateNow = Date.now;
    const expired = await publishFixture(env, { ttlSeconds: "1" });
    const active = await publishFixture(env);

    try {
      Date.now = () => originalDateNow() + 2000;

      const response = await worker.fetch(
        new Request("http://localhost/api/dashboard/artifacts"),
        env as never,
      );

      const payload = (await response.json()) as { artifacts: Array<{ id: string }> };

      expect(response.status).toBe(200);
      expect(payload.artifacts.map((artifact) => artifact.id)).toEqual([active.id]);
      expect(payload.artifacts.some((artifact) => artifact.id === expired.id)).toBe(false);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("reads dashboard metadata with bounded concurrency and skips corrupt entries", async () => {
    const env = createEnv();
    const originalConsoleError = console.error;

    for (let index = 0; index < 8; index += 1) {
      await publishFixture(env, { title: `Artifact ${index}` });
    }

    await env.ARTIFACTS.put("artifacts/corruptcorruptcorr/metadata.json", "not json");
    await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY);
    env.ARTIFACTS.maxMetadataGets = 0;
    env.ARTIFACTS.metadataGetDelayMs = 5;

    const errors: unknown[][] = [];
    console.error = (...values: unknown[]) => errors.push(values);

    try {
      const response = await worker.fetch(
        new Request("http://localhost/api/dashboard/artifacts"),
        env as never,
      );

      const payload = (await response.json()) as { artifacts: unknown[]; total: number };

      expect(response.status).toBe(200);
      expect(payload.total).toBe(8);
      expect(payload.artifacts).toHaveLength(8);
      expect(env.ARTIFACTS.maxMetadataGets).toBe(6);
      expect(errors).toHaveLength(1);
      expect(String(errors[0]?.[0])).toContain("corruptcorruptcorr");
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("keeps the warm dashboard index current with a single R2 GET per list", async () => {
    const env = createEnv();
    expect(await readDashboardEntries(env)).toEqual([]);
    const originalGet = env.ARTIFACTS.get.bind(env.ARTIFACTS);
    const gets: string[] = [];

    env.ARTIFACTS.get = async (key, options) => {
      gets.push(key);

      return originalGet(key, options);
    };

    const warmEntries = async () => {
      gets.length = 0;
      const listCount = env.ARTIFACTS.listRequestCount;
      const entries = await readDashboardEntries(env);

      expect(gets).toEqual([DASHBOARD_INDEX_KEY]);
      expect(env.ARTIFACTS.listRequestCount).toBe(listCount);

      return entries;
    };

    const warmEntry = async () => {
      const entries = await warmEntries();

      expect(entries).toHaveLength(1);

      return entries[0];
    };

    const published = await publishFixture(env, { attributes: { title: "Indexed" } });

    expect(await warmEntry()).toMatchObject({
      id: published.id,
      attributes: { title: "Indexed" },
      version: 1,
      commentCount: 0,
    });

    const reviewPath = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const commentResponse = await reviewJsonRequest(
      `${reviewPath}/comments`,
      "POST",
      { anchor: null, body: "Needs a source" },
      env,
    );

    expect(commentResponse.status).toBe(201);
    const { comment } = (await commentResponse.json()) as { comment: { id: string } };
    expect(await warmEntry()).toMatchObject({ commentCount: 1, openCommentCount: 1 });

    const reply = await reviewJsonRequest(
      `${reviewPath}/comments/${comment.id}/replies`,
      "POST",
      { body: "Added the source" },
      env,
    );

    expect(reply.status).toBe(201);
    expect(await warmEntry()).toMatchObject({ commentCount: 1, openCommentCount: 1 });

    const decision = await reviewJsonRequest(
      `${reviewPath}/decisions/title`,
      "PUT",
      {
        id: "title",
        question: "What title?",
        controls: [{ name: "title", type: "text", default: null }],
        values: { title: "Indexed" },
        interacted: true,
        answeredVersion: 1,
      },
      env,
    );

    expect(decision.status).toBe(200);
    expect(await warmEntry()).toMatchObject({ decisionCount: 1, answeredDecisionCount: 1 });

    const leasePath = `/api/artifacts/${published.id}/watch-lease`;
    const lease = await uploadRequest(env, leasePath, { ttlSeconds: 120 });
    expect(lease.status).toBe(200);
    const { watchLeaseUntil } = (await lease.json()) as { watchLeaseUntil: string };
    expect(await warmEntry()).toMatchObject({ revision: 1, watchLeaseUntil });

    const update = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>Updated</p>",
      filename: "updated.html",
    });

    expect(update.status).toBe(200);
    expect(await warmEntry()).toMatchObject({
      version: 2,
      revision: 2,
      filename: "updated.html",
      openCommentCount: 1,
      answeredDecisionCount: 1,
      watchLeaseUntil,
    });
    expect((await rollbackFixtureResponse(env, published.id, 1)).status).toBe(200);
    const restored = await warmEntry();

    expect(restored).toMatchObject({ version: 1, revision: 3 });
    expect(restored?.versions.map((version) => version.current)).toEqual([true, false]);
    expect((await uploadRequest(env, `/api/artifacts/${published.id}/reissue`)).status).toBe(200);
    expect(await warmEntry()).toMatchObject({ revision: 4, watchLeaseUntil });
    expect((await uploadRequest(env, leasePath, undefined, "DELETE")).status).toBe(200);
    expect(await warmEntry()).toMatchObject({ revision: 4, watchLeaseUntil: null });

    const shared = await uploadRequest(
      env,
      `/api/artifacts/${published.id}`,
      { reviewMode: "shared" },
      "PATCH",
    );

    expect(shared.status).toBe(200);
    expect(await warmEntry()).toMatchObject({
      reviewMode: "shared",
      openCommentCount: 1,
      decisionCount: 0,
      answeredDecisionCount: 0,
    });
    expect(
      (await uploadRequest(env, `/api/artifacts/${published.id}`, undefined, "DELETE")).status,
    ).toBe(200);
    expect(await warmEntries()).toEqual([]);
  });

  test("does not cache stale entries when mutations land during a cold dashboard rebuild", async () => {
    const env = createEnv();
    const updated = await publishFixture(env, { title: "Before update" });
    const removed = await publishFixture(env, { title: "To delete" });
    await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY);

    const pause = pauseMetadataGetAfterRead(env.ARTIFACTS);

    const firstList = worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts"),
      env as never,
    );

    await pause.started;

    const rev2 = await updateFixtureResponse(env, updated.id, {
      contents: "<!doctype html><p>Revision 2</p>",
      filename: "updated.html",
    });

    expect(rev2.status).toBe(200);
    expect(
      (await uploadRequest(env, `/api/artifacts/${removed.id}`, undefined, "DELETE")).status,
    ).toBe(200);
    const added = await publishFixture(env, { title: "Added mid-rebuild" });
    pause.release();

    const firstPayload = (await (await firstList).json()) as {
      artifacts: Array<{ id: string; revision: number }>;
    };

    expect(firstPayload.artifacts.find((entry) => entry.id === updated.id)?.revision).toBe(2);
    expect(firstPayload.artifacts.some((entry) => entry.id === removed.id)).toBe(false);
    expect(firstPayload.artifacts.some((entry) => entry.id === added.id)).toBe(true);

    const warmPayload = await readDashboardEntries(env);
    expect(warmPayload.find((entry) => entry.id === updated.id)?.revision).toBe(2);
    expect(warmPayload.some((entry) => entry.id === removed.id)).toBe(false);
    expect(warmPayload.some((entry) => entry.id === added.id)).toBe(true);
  });

  test("rejects stale metadata revision and review rev index updates", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { title: "Ordered" });
    await readDashboardEntries(env);

    expect(
      (
        await updateFixtureResponse(env, published.id, {
          contents: "<!doctype html><p>v2</p>",
          filename: "v2.html",
        })
      ).status,
    ).toBe(200);

    const current = (await readDashboardEntries(env)).find((entry) => entry.id === published.id)!;
    expect(current.revision).toBe(2);

    const staleMetadata: DashboardIndexEntry = {
      ...current,
      filename: "stale.html",
      revision: 1,
    };

    await upsertDashboardIndexEntry(env.ARTIFACTS as never, staleMetadata);
    expect(
      (await readDashboardEntries(env)).find((entry) => entry.id === published.id),
    ).toMatchObject({ revision: 2, filename: current.filename });

    await updateDashboardIndexReviewCounts(
      env.ARTIFACTS as never,
      published.id,
      { ...EMPTY_REVIEW_COUNTS, commentCount: 2, openCommentCount: 2 },
      2,
    );
    await updateDashboardIndexReviewCounts(
      env.ARTIFACTS as never,
      published.id,
      { ...EMPTY_REVIEW_COUNTS, commentCount: 1, openCommentCount: 1 },
      1,
    );
    expect(
      (await readDashboardEntries(env)).find((entry) => entry.id === published.id),
    ).toMatchObject({ commentCount: 2, openCommentCount: 2 });

    // A delayed update upsert must not resurrect an entry already removed by DELETE.
    await removeDashboardIndexEntry(env.ARTIFACTS as never, published.id);
    await upsertDashboardIndexEntry(
      env.ARTIFACTS as never,
      { ...current, revision: 3 },
      { requireExisting: true },
    );
    expect((await readDashboardEntries(env)).some((entry) => entry.id === published.id)).toBe(
      false,
    );
  });

  test("watch lease refreshes do not conflict with in-flight staged bundle commits", async () => {
    const env = createEnv();
    const first = await beginBundle(env, { "index.html": "<!doctype html><p>v1</p>" });
    const created = (await (await first.commit()).json()) as { id: string };

    const second = await beginBundle(env, { "index.html": "<!doctype html><p>v2</p>" }, created.id);

    const lease = await uploadRequest(env, `/api/artifacts/${created.id}/watch-lease`, {
      ttlSeconds: 90,
    });

    expect(lease.status).toBe(200);

    const committed = await second.commit();
    expect(committed.status).toBe(200);
    expect(await committed.json()).toMatchObject({ id: created.id, version: 2, revision: 2 });
  });

  test("gates viewer Restore on a valid session cookie on non-dev hostnames", async () => {
    const env = createEnv({
      PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
      PAGEBIN_SESSION_SECRET: "test-session-secret-".repeat(4),
      PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com",
      PAGEBIN_ADMIN_GOOGLE_EMAILS: "owner@example.com",
    });

    const setCookie = await mintSessionCookie(
      new Request("https://admin.page-bin.com/"),
      env as never,
      { sub: "owner-google-sub", email: "owner@example.com" },
    );

    const cookie = setCookie.split(";")[0]!;

    const published = await publishFixture(env);
    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>v2</p>",
      filename: "v2.html",
    });
    const token = viewerToken(published.url);
    const rollbackUrl = `https://page-bin.com/api/artifacts/${published.id}/rollback/${token}`;

    const publicViewer = await worker.fetch(new Request(published.url), env as never);
    expect(await publicViewer.text()).not.toContain('class="pb-restore"');

    const unauthRollback = await worker.fetch(
      new Request(rollbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-PageBin-Dashboard": "1" },
        body: JSON.stringify({ version: 1 }),
      }),
      env as never,
    );

    expect(unauthRollback.status).toBe(401);

    const ownerViewer = await worker.fetch(
      new Request(published.url, { headers: { Cookie: cookie } }),
      env as never,
    );

    expect(await ownerViewer.text()).toContain('class="pb-restore"');

    const missingHeader = await worker.fetch(
      new Request(rollbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ version: 1 }),
      }),
      env as never,
    );

    expect(missingHeader.status).toBe(403);

    const ownerRollback = await worker.fetch(
      new Request(rollbackUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      env as never,
    );

    expect(ownerRollback.status).toBe(200);
    expect(await ownerRollback.json()).toMatchObject({ version: 1, revision: 3 });
  });

  test("returns 400 when publisher review routes target a non-document artifact", async () => {
    const env = createEnv();
    const session = await beginBundle(env, { "report.pdf": "%PDF-1.4" });
    const committed = (await (await session.commit()).json()) as { id: string };

    const reviewResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${committed.id}/review`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(reviewResponse.status).toBe(400);
    expect(await reviewResponse.json()).toEqual({
      error: "Review is only supported for HTML/Markdown documents.",
    });
  });

  test("rebuilds the dashboard after an index write fails on a committed mutation", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    await readDashboardEntries(env);
    env.ARTIFACTS.failDashboardIndexPut = true;

    const comment = await withSuppressedConsoleError(() =>
      reviewJsonRequest(
        `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}/comments`,
        "POST",
        { anchor: null, body: "A committed comment" },
        env,
      ),
    );

    expect(comment.status).toBe(201);
    expect(env.ARTIFACTS.objects.has(DASHBOARD_INDEX_KEY)).toBe(false);
    env.ARTIFACTS.failDashboardIndexPut = false;
    expect((await readDashboardEntries(env))[0]).toMatchObject({ openCommentCount: 1 });

    env.ARTIFACTS.failDashboardIndexPut = true;

    const reissue = await withSuppressedConsoleError(() =>
      uploadRequest(env, `/api/artifacts/${published.id}/reissue`),
    );

    expect(reissue.status).toBe(200);
    expect(env.ARTIFACTS.objects.has(DASHBOARD_INDEX_KEY)).toBe(false);
    env.ARTIFACTS.failDashboardIndexPut = false;
    expect((await readDashboardEntries(env))[0]).toMatchObject({
      revision: 2,
      openCommentCount: 1,
    });
  });

  test("serves shared SVG icons and ASSETS-backed PageBin logo on public, API, and admin origins", async () => {
    const logoSvg = await Bun.file("assets/pagebin.svg").text();

    const env = {
      ...createEnv(),
      ASSETS: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/icons/pagebin.svg") {
            return new Response(logoSvg, {
              status: 200,
              headers: { "Content-Type": "image/svg+xml" },
            });
          }

          return new Response("Not found", { status: 404 });
        },
      },
    };

    for (const host of ["page-bin.com", "api.page-bin.com", "admin.page-bin.com"]) {
      const claude = await worker.fetch(
        new Request(`https://${host}/icons/claudecode.svg`),
        env as never,
      );

      expect(claude.status).toBe(200);
      expect(claude.headers.get("Content-Type")).toStartWith("image/svg+xml");
      expect(await claude.text()).toContain("<svg");

      for (const path of ["/icons/pagebin.svg", "/favicon.svg", "/favicon.ico"]) {
        const logo = await worker.fetch(new Request(`https://${host}${path}`), env as never);

        expect(logo.status).toBe(200);
        expect(logo.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
        expect(logo.headers.get("Cache-Control")).toBe("public, max-age=86400");
        expect(logo.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(await logo.text()).toBe(logoSvg);
      }

      const unknown = await worker.fetch(
        new Request(`https://${host}/icons/unknown.svg`),
        env as never,
      );

      expect(unknown.status).toBe(404);
    }

    const withoutAssets = createEnv();

    for (const path of ["/icons/pagebin.svg", "/favicon.svg", "/favicon.ico"]) {
      expect(
        (await worker.fetch(new Request(`https://page-bin.com${path}`), withoutAssets as never))
          .status,
      ).toBe(404);
    }

    const failingAssets = {
      ...createEnv(),
      ASSETS: {
        async fetch() {
          return new Response("upstream unavailable", { status: 503 });
        },
      },
    };

    for (const path of ["/icons/pagebin.svg", "/favicon.svg", "/favicon.ico"]) {
      const response = await worker.fetch(
        new Request(`https://page-bin.com${path}`),
        failingAssets as never,
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
  });

  test("reads every metadata page for the authenticated artifact list", async () => {
    const env = createEnv();
    const originalConsoleError = console.error;

    for (let index = 0; index < 4; index += 1) {
      await publishFixture(env, { title: `Listed artifact ${index}` });
    }

    await env.ARTIFACTS.put("artifacts/corruptcorruptcorr/metadata.json", "not json");
    env.ARTIFACTS.listPageSize = 3;
    env.ARTIFACTS.listRequestCount = 0;
    const errors: unknown[][] = [];
    console.error = (...values: unknown[]) => errors.push(values);

    try {
      const response = await worker.fetch(
        new Request("https://pagebin.test/api/artifacts", {
          headers: { Authorization: "Bearer publish-secret" },
        }),
        env as never,
      );

      const payload = (await response.json()) as { artifacts: unknown[] };

      expect(response.status).toBe(200);
      expect(payload.artifacts).toHaveLength(4);
      expect(env.ARTIFACTS.listRequestCount).toBeGreaterThan(1);
      expect(errors).toHaveLength(1);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("keeps public, API, and admin origins isolated", async () => {
    const env = createEnv();

    expect(
      (await worker.fetch(new Request("https://page-bin.com/api/artifacts"), env as never)).status,
    ).toBe(421);
    expect(
      (
        await worker.fetch(
          new Request("https://page-bin.com/api/artifacts/unknownunknown12/version/unknown-token"),
          env as never,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/p/unknownunknownunknown/token"),
          env as never,
        )
      ).status,
    ).toBe(421);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/publish", {
            method: "POST",
            headers: { Authorization: "Bearer publish-secret" },
          }),
          env as never,
        )
      ).status,
    ).toBe(404);
    const adminRoot = await worker.fetch(new Request("https://admin.page-bin.com/"), env as never);
    expect(adminRoot.status).toBe(302);
    expect(adminRoot.headers.get("Location")).toBe("/auth/login");
    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/artifacts"),
          env as never,
        )
      ).status,
    ).toBe(401);
  });

  test("rejects invalid publish requests with client errors", async () => {
    const env = createEnv();

    const unsupportedResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        body: "{}",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": "2",
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
      env as never,
    );

    const oversizedResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        body: "x",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": "10551297",
          "Content-Type": "multipart/form-data; boundary=x",
        },
        method: "POST",
      }),
      env as never,
    );

    const invalidTtlResponse = await publishFixtureResponse(env, {
      ttlSeconds: "999999999999999999999999",
    });

    expect(unsupportedResponse.status).toBe(415);
    expect(oversizedResponse.status).toBe(413);
    expect(invalidTtlResponse.status).toBe(400);
  });

  test("rejects direct markdown uploads at the worker boundary", async () => {
    const env = createEnv();

    const publishMultipart = createMultipartBody({
      fields: { sandbox: "standard" },
      file: {
        contents: "# Not pre-rendered",
        filename: "agent-report.md",
      },
    });

    const publishResponse = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        body: publishMultipart.body,
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": String(publishMultipart.byteLength),
          "Content-Type": `multipart/form-data; boundary=${publishMultipart.boundary}`,
        },
        method: "POST",
      }),
      env as never,
    );

    const published = await publishFixture(env);

    const updateResponse = await updateFixtureResponse(env, published.id, {
      contents: "# Not pre-rendered",
      filename: "agent-report.md",
    });

    expect(publishResponse.status).toBe(400);
    expect(updateResponse.status).toBe(400);
  });

  test("rejects publish requests without a bounded content length", async () => {
    const env = createEnv();

    const request = new Request("https://pagebin.test/api/publish", {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("body"));
          controller.close();
        },
      }),
      headers: {
        Authorization: "Bearer publish-secret",
        "Content-Type": "multipart/form-data; boundary=x",
      },
      method: "POST",
    });

    const response = await worker.fetch(request, env as never);

    expect(response.status).toBe(413);
  });

  test("clamps configured upload limit to the hard 10 MB cap", async () => {
    const env = createEnv({ PAGEBIN_MAX_BYTES: "20971520" });

    const response = await worker.fetch(
      new Request("https://pagebin.test/api/publish", {
        body: "x",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": "10551297",
          "Content-Type": "multipart/form-data; boundary=x",
        },
        method: "POST",
      }),
      env as never,
    );

    expect(response.status).toBe(413);
  });

  test("keeps published HTML when the metadata put commits and then throws", async () => {
    const env = createEnv();
    expect(await readDashboardEntries(env)).toEqual([]);
    env.ARTIFACTS.throwAfterMetadataPut = true;

    const response = await withSuppressedConsoleError(() => publishFixtureResponse(env));

    expect(response.status).toBe(500);
    const entries = await readDashboardEntries(env);
    expect(entries).toHaveLength(1);
    const metadata = await readMetadataFixture(env, entries[0]!.id);
    const html = await env.ARTIFACTS.get(metadata.contentKey);
    expect(html).not.toBeNull();
    expect(await html?.text()).toContain("<script>globalThis.ok = true</script>");
  });

  test("keeps updated HTML when the metadata put commits and then throws", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    expect((await readDashboardEntries(env))[0]?.version).toBe(1);
    const file = { contents: "<!doctype html><h1>updated</h1>", filename: "plan.html" };
    env.ARTIFACTS.throwAfterMetadataPut = true;

    const response = await withSuppressedConsoleError(() =>
      updateFixtureResponse(env, published.id, file),
    );

    expect(response.status).toBe(500);
    const rawUrl = published.url.replace("/p/", "/raw/");
    const raw = await worker.fetch(new Request(rawUrl), env as never);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe(file.contents);

    env.ARTIFACTS.throwAfterMetadataPut = false;
    const retry = await updateFixtureResponse(env, published.id, file);
    expect(retry.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).currentVersion).toBe(2);
    expect((await readDashboardEntries(env))[0]?.version).toBe(2);
    expect(await (await worker.fetch(new Request(rawUrl), env as never)).text()).toBe(
      file.contents,
    );
  });

  test("scheduled cleanup collects unpublished HTML after a failed metadata put", async () => {
    const env = createEnv();

    env.ARTIFACTS.failMetadataPut = true;

    const response = await withSuppressedConsoleError(() => publishFixtureResponse(env));

    expect(response.status).toBe(500);
    const keys = [...env.ARTIFACTS.objects.keys()].filter((key) => key.endsWith("/index.html"));
    expect(keys).toHaveLength(1);

    for (const object of env.ARTIFACTS.objects.values()) object.uploaded = new Date(0);
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(env.ARTIFACTS.objects.has(keys[0]!)).toBe(false);
  });

  test("scheduled cleanup collects only the uncommitted HTML after a failed update", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.failMetadataPut = true;

    const response = await withSuppressedConsoleError(() =>
      updateFixtureResponse(env, published.id, {
        contents: "<!doctype html><h1>updated</h1>",
        filename: "updated-plan.html",
      }),
    );

    expect(response.status).toBe(500);
    const keys = [...env.ARTIFACTS.objects.keys()].filter((key) => key.includes("/content/"));
    expect(keys).toHaveLength(1);

    for (const object of env.ARTIFACTS.objects.values()) object.uploaded = new Date(0);
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(env.ARTIFACTS.objects.has(keys[0]!)).toBe(false);

    const rawResponse = await worker.fetch(
      new Request(published.url.replace("/p/", "/raw/")),
      env as never,
    );

    expect(await rawResponse.text()).toContain("<script>globalThis.ok = true</script>");
  });

  test("rejects a concurrent update without changing the current content", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.invalidateNextConditionalPut = true;

    const response = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>racing update</h1>",
      filename: "racing-update.html",
    });

    const rawResponse = await worker.fetch(
      new Request(published.url.replace("/p/", "/raw/")),
      env as never,
    );

    expect(response.status).toBe(409);
    expect(await rawResponse.text()).toContain("<script>globalThis.ok = true</script>");
    expect(
      [...env.ARTIFACTS.objects.keys()].filter((key) => key.includes("/content/")),
    ).toHaveLength(0);
  });

  test("rejects a concurrent TTL update without changing expiration", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.invalidateNextConditionalPut = true;

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ ttlSeconds: 604800 }),
      }),
      env as never,
    );

    const metadata = await env.ARTIFACTS.get(`artifacts/${published.id}/metadata.json`);
    const stored = JSON.parse((await metadata?.text()) ?? "{}") as { expiresAt: string | null };

    expect(response.status).toBe(409);
    expect(stored.expiresAt).toBeNull();
  });

  test("rejects concurrent reissue and preserves the current viewer token", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.invalidateNextConditionalPut = true;

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(response.status).toBe(409);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(200);
  });

  test("rejects concurrent deletion without revoking the artifact", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.invalidateNextConditionalPut = true;

    const response = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(response.status).toBe(409);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(200);
  });

  test("migrates legacy metadata through serve, update, and delete", async () => {
    const env = createEnv();
    const id = "legacylegacy1234";
    const token = "legacy-view-token";
    const createdAt = new Date().toISOString();

    await env.ARTIFACTS.put(`artifacts/${id}/index.html`, "<!doctype html><h1>legacy</h1>");
    await env.ARTIFACTS.put(
      `artifacts/${id}/metadata.json`,
      JSON.stringify({
        id,
        filename: "legacy.html",
        tokenHash: await sha256ForTest(token),
        createdAt,
        updatedAt: createdAt,
        expiresAt: null,
        sandbox: "standard",
        size: 31,
      }),
    );

    const viewerUrl = `https://pagebin.test/p/${id}/${token}`;
    const viewerResponse = await worker.fetch(new Request(viewerUrl), env as never);

    expect(viewerResponse.status).toBe(200);
    expect(await viewerResponse.text()).toContain('id="pb-review-config"');
    expect(
      await (
        await worker.fetch(new Request(viewerUrl.replace("/p/", "/raw/")), env as never)
      ).text(),
    ).toContain("legacy");

    const legacyVersions = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${id}/versions/${token}`),
      env as never,
    );

    expect(await legacyVersions.json()).toMatchObject({
      version: 1,
      versions: [{ version: 1, contentSha256: null, current: true }],
    });

    const updateResponse = await updateFixtureResponse(env, id, {
      contents: "<!doctype html><h1>modernized</h1>",
      filename: "modernized.html",
    });

    const updatePayload = (await updateResponse.json()) as {
      review: boolean;
      revision: number;
      version: number;
      contentSha256: string;
    };

    expect(updateResponse.status).toBe(200);
    expect(updatePayload.review).toBe(true);
    expect(updatePayload.revision).toBe(2);
    expect(updatePayload.version).toBe(2);
    expect(updatePayload.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await (
        await worker.fetch(new Request(viewerUrl.replace("/p/", "/raw/")), env as never)
      ).text(),
    ).toContain("modernized");
    expect((await readMetadataFixture(env, id)).versions.map((entry) => entry.version)).toEqual([
      1, 2,
    ]);

    const detailResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(await detailResponse.json()).toMatchObject({
      review: true,
      version: 2,
      versions: [
        { version: 1, current: false },
        { version: 2, current: true },
      ],
    });

    const deleteResponse = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${id}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(deleteResponse.status).toBe(200);
    expect(
      [...env.ARTIFACTS.objects.keys()].filter((key) => key.startsWith(`artifacts/${id}/`)),
    ).toHaveLength(0);
  });

  test("scheduled cleanup retains every referenced content object past the grace period", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>current</h1>",
      filename: "current.html",
    });

    const legacyKey = `artifacts/${published.id}/index.html`;
    const legacyObject = env.ARTIFACTS.objects.get(legacyKey);
    expect(legacyObject).toBeDefined();

    if (legacyObject) {
      legacyObject.uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
    }

    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);

    expect(await env.ARTIFACTS.get(legacyKey)).not.toBeNull();
    expect(
      await (
        await worker.fetch(new Request(published.url.replace("/p/", "/raw/")), env as never)
      ).text(),
    ).toContain("current");
  });

  test("scheduled cleanup observes the grace period for pruned content", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    for (let version = 2; version <= 11; version += 1) {
      await updateFixtureResponse(env, published.id, {
        contents: `<!doctype html><h1>version ${version}</h1>`,
        filename: "plan.html",
      });
    }

    const prunedKey = `artifacts/${published.id}/index.html`;
    expect(
      (await readMetadataFixture(env, published.id)).versions.map((entry) => entry.version),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(prunedKey)).not.toBeNull();

    const prunedObject = env.ARTIFACTS.objects.get(prunedKey);

    if (prunedObject) {
      prunedObject.uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
    }

    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(prunedKey)).toBeNull();
  });

  test("scheduled cleanup preserves the rolled-back current entry at the cap and collects it after pruning", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    for (let version = 2; version <= 10; version += 1) {
      await updateFixtureResponse(env, published.id, {
        contents: `<!doctype html><h1>version ${version}</h1>`,
        filename: "plan.html",
      });
    }

    await rollbackFixtureResponse(env, published.id, 1);

    const oldestKey = `artifacts/${published.id}/index.html`;
    const rolledBack = await readMetadataFixture(env, published.id);

    expect(rolledBack.versions.map((entry) => entry.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(rolledBack.currentVersion).toBe(1);
    expect(rolledBack.contentKey).toBe(oldestKey);

    const ageObject = (key: string): void => {
      const object = env.ARTIFACTS.objects.get(key);

      if (object) {
        object.uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
      }
    };

    ageObject(oldestKey);
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(oldestKey)).not.toBeNull();

    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><h1>version 11</h1>",
      filename: "plan.html",
    });

    const resumed = await readMetadataFixture(env, published.id);

    expect(resumed.versions.map((entry) => entry.version)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(resumed.currentVersion).toBe(11);

    ageObject(oldestKey);
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(oldestKey)).toBeNull();
  });

  test("revokes metadata before deleting HTML", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    env.ARTIFACTS.failHtmlDelete = true;

    const deleteResponse = await withSuppressedConsoleError(() =>
      worker.fetch(
        new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
          method: "DELETE",
          headers: { Authorization: "Bearer publish-secret" },
        }),
        env as never,
      ),
    );

    expect(deleteResponse.status).toBe(500);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(404);

    env.ARTIFACTS.failHtmlDelete = false;
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);

    expect(await env.ARTIFACTS.get(`artifacts/${published.id}/metadata.json`)).toBeNull();
    expect(await env.ARTIFACTS.get(`artifacts/${published.id}/index.html`)).toBeNull();
  });
});

const OWNER_SESSION_SECRET = "owner-session-secret-0123456789abcdef";

function ownerEnv(overrides: Partial<TestEnv> = {}): TestEnv {
  return createEnv({
    PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
    PAGEBIN_SESSION_SECRET: OWNER_SESSION_SECRET,
    PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com",
    ...overrides,
  });
}

async function ownerCookie(env: TestEnv): Promise<string> {
  const setCookie = await mintSessionCookie(
    new Request("https://admin.page-bin.com/"),
    env as never,
    { sub: "owner-sub" },
  );

  return setCookie.split(";")[0]!;
}

async function fetchAs(
  env: TestEnv,
  url: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Response> {
  return worker.fetch(new Request(url, { method, headers }), env as never);
}

function iframeSrcOf(html: string): string {
  const src = /<iframe id="pagebin-frame"[^>]* src="([^"]+)"/.exec(html)?.[1];

  expect(src).toBeDefined();

  return src!.replaceAll("&amp;", "&");
}

async function withClockOffset<T>(offsetMs: number, callback: () => Promise<T>): Promise<T> {
  const realNow = Date.now;

  Date.now = () => realNow() + offsetMs;

  try {
    return await callback();
  } finally {
    Date.now = realNow;
  }
}

async function dashboardPatch(
  env: TestEnv,
  id: string,
  action: "visibility" | "archive",
  body: Record<string, ReviewRequestPayload>,
  headers: Record<string, string> = { "X-PageBin-Dashboard": "1" },
): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost/api/dashboard/artifacts/${id}/${action}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env as never,
  );
}

describe("artifact visibility", () => {
  test("checks the capability token before redirecting owner-only viewers to sign in", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner" });

    expect(published.visibility).toBe("owner");

    const wrongToken = `https://page-bin.com/p/${published.id}/${"x".repeat(43)}`;

    for (const url of [wrongToken, `${wrongToken}/v/1`]) {
      const response = await fetchAs(env, url);

      expect(response.status).toBe(404);
      expect(response.headers.get("Location")).toBeNull();
    }

    for (const url of [published.url, `${published.url}/v/1`]) {
      const response = await fetchAs(env, url);

      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        `https://admin.page-bin.com/auth/login?next=${encodeURIComponent(url)}`,
      );
    }

    const configured = ownerEnv({ PAGEBIN_ADMIN_ORIGIN: "https://admin.example.test" });

    configured.ARTIFACTS = env.ARTIFACTS;

    expect((await fetchAs(configured, published.url)).headers.get("Location")).toBe(
      `https://admin.example.test/auth/login?next=${encodeURIComponent(published.url)}`,
    );

    const signedIn = await fetchAs(env, published.url, { Cookie: await ownerCookie(env) });

    expect(signedIn.status).toBe(200);
    expect(await signedIn.text()).toContain('id="pagebin-frame"');
  });

  test("redirects to the same-host sign-in page on stage previews", async () => {
    const env = createEnv({
      PAGEBIN_STAGE_ADMIN: "1",
      PAGEBIN_SESSION_SECRET: OWNER_SESSION_SECRET,
    });

    const published = await publishFixture(env, { visibility: "owner" });
    const url = new URL(published.url);
    const response = await fetchAs(env, `${published.url}?v=3`);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `/auth/login?next=${encodeURIComponent(`${url.pathname}?v=3`)}`,
    );

    const noAdmin = createEnv({ PAGEBIN_SESSION_SECRET: OWNER_SESSION_SECRET });
    const other = await publishFixture(noAdmin, { visibility: "owner" });

    expect((await fetchAs(noAdmin, other.url)).status).toBe(404);
  });

  test("returns signing in from an owner-only artifact straight to its viewer URL", async () => {
    const env = ownerEnv();
    const viewerUrl = "https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/token/v/2?x=1";

    const response = await fetchAs(
      env,
      `https://admin.page-bin.com/auth/login?next=${encodeURIComponent(viewerUrl)}`,
      { Cookie: await ownerCookie(env) },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(viewerUrl);

    const foreign = await fetchAs(
      env,
      `https://admin.page-bin.com/auth/login?next=${encodeURIComponent("https://evil.test/p/x")}`,
      { Cookie: await ownerCookie(env) },
    );

    expect(foreign.headers.get("Location")).toBe("/");
  });

  test("sanitizeNextPath accepts only the exact public viewer origin", () => {
    const env = { PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com" } as never;

    expect(sanitizeNextPath("https://page-bin.com/p/abc/tok", env)).toBe(
      "https://page-bin.com/p/abc/tok",
    );
    expect(sanitizeNextPath("https://page-bin.com/p/abc/tok/v/2?x=1#h", env)).toBe(
      "https://page-bin.com/p/abc/tok/v/2?x=1#h",
    );
    expect(sanitizeNextPath("/?view=media", env)).toBe("/?view=media");

    for (const rejected of [
      "https://evil.test/p/abc/tok",
      "https://page-bin.com.evil.test/p/abc",
      "https://page-bin.com@evil.test/p/abc",
      "http://page-bin.com/p/abc/tok",
      "//page-bin.com/p/abc/tok",
      "//evil.test/p",
      "https://page-bin.com/auth/login",
      "https://page-bin.com/p/a/../../auth/redeem",
      "/auth/callback",
      "https://page-bin.com/p/abc\n/tok",
      "https://page-bin.com\\@evil.test/",
      "javascript:alert(1)",
      "p/abc",
    ]) {
      expect(sanitizeNextPath(rejected, env)).toBe("/");
    }

    expect(sanitizeNextPath("https://page-bin.com/p/abc/tok", {} as never)).toBe("/");
  });

  test("requires owner auth on raw, download, and capability API routes", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner" });
    const token = viewerToken(published.url);
    const base = "https://page-bin.com";
    const cookie = await ownerCookie(env);
    const bearer = { Authorization: "Bearer publish-secret" };

    const pageRoutes = [
      `${base}/raw/${published.id}/${token}`,
      `${base}/raw/${published.id}/${token}/v/1`,
      `${base}/download/${published.id}/${token}`,
      `${base}/download/${published.id}/${token}/v/1`,
    ];

    for (const url of pageRoutes) {
      expect((await fetchAs(env, url)).status).toBe(404);
      expect((await fetchAs(env, url, {}, "HEAD")).status).toBe(404);
      expect((await fetchAs(env, url, bearer)).status).toBe(200);
      expect((await fetchAs(env, url, { Cookie: cookie })).status).toBe(200);
    }

    expect(await (await fetchAs(env, pageRoutes[0]!, bearer)).text()).toContain("globalThis.ok");
    expect(
      (await fetchAs(env, `${base}/raw/${published.id}/${"y".repeat(43)}`, bearer)).status,
    ).toBe(404);
    expect(
      (await fetchAs(env, pageRoutes[0]!, { Authorization: "Bearer wrong-token" })).status,
    ).toBe(404);

    const apiRoutes = [
      `${base}/api/artifacts/${published.id}/version/${token}`,
      `${base}/api/artifacts/${published.id}/versions/${token}`,
      `${base}/api/artifacts/${published.id}/manifest/${token}`,
      `${base}/api/artifacts/${published.id}/review/${token}`,
    ];

    for (const url of apiRoutes) {
      expect((await fetchAs(env, url)).status).toBe(401);
      expect((await fetchAs(env, url, { Cookie: cookie })).status).not.toBe(401);
    }

    expect((await fetchAs(env, apiRoutes[0]!, { Cookie: cookie })).status).toBe(200);
    expect((await fetchAs(env, apiRoutes[3]!, bearer)).status).toBe(200);
    expect(
      (await fetchAs(env, `${base}/api/artifacts/${published.id}/version/${"z".repeat(43)}`))
        .status,
    ).toBe(404);
  });

  test("serves owner-only HTML frames only through signed, version-bound grants", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner" });
    const token = viewerToken(published.url);

    expect(
      (
        await updateFixtureResponse(env, published.id, {
          contents: "<!doctype html><p>second</p>",
          filename: "plan.html",
        })
      ).status,
    ).toBe(200);

    const cookie = await ownerCookie(env);
    const viewer = await fetchAs(env, published.url, { Cookie: cookie });
    const html = await viewer.text();
    const src = iframeSrcOf(html);
    const grant = src.split("/")[3]!;

    expect(src).toBe(`/frame/${published.id}/${grant}/v/2`);
    expect(grant).toContain(".");
    expect(html).not.toContain(`/frame/${published.id}/${token}`);
    expect(html).toContain(`"framePath":"/frame/${published.id}/${grant}/v/2"`);

    const frame = await fetchAs(env, `https://page-bin.com${src}`);

    expect(frame.status).toBe(200);
    expect(await frame.text()).toContain("<p>second</p>");

    const rejected = [
      `/frame/${published.id}/${token}/v/2`,
      `/frame/${published.id}/${grant}/v/1`,
      `/frame/${published.id}/${grant.slice(0, -2)}xx/v/2`,
      `/download/${published.id}/${grant}/v/2`,
      `/api/artifacts/${published.id}/version/${grant}`,
      `/p/${published.id}/${grant}`,
    ];

    for (const path of rejected) {
      expect((await fetchAs(env, `https://page-bin.com${path}`)).status).toBeGreaterThanOrEqual(
        400,
      );
    }

    expect(
      (await fetchAs(env, `https://page-bin.com/frame/${published.id}/${token}/v/2`)).status,
    ).toBe(404);

    const stillValid = await withClockOffset(25 * 60_000, () =>
      fetchAs(env, `https://page-bin.com${src}`),
    );

    expect(stillValid.status).toBe(200);

    const expired = await withClockOffset(FRAME_GRANT_TTL_SECONDS * 1000 + 1000, () =>
      fetchAs(env, `https://page-bin.com${src}`),
    );

    expect(FRAME_GRANT_TTL_SECONDS).toBe(1800);
    expect(expired.status).toBe(404);

    const reissued = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(reissued.status).toBe(200);
    expect((await fetchAs(env, `https://page-bin.com${src}`)).status).toBe(404);
  });

  test("does not mint frame grants without a session secret except on dev hosts", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { visibility: "owner" });
    const tokenHash = await sha256ForTest(viewerToken(published.url));

    const binding = {
      id: published.id,
      version: 1,
      tokenHash,
      route: "frame" as const,
      contentIdentity: "content",
    };

    expect(await mintFrameGrant(env as never, binding, false)).toBeNull();

    const localViewer = await fetchAs(
      env,
      published.url.replace("https://pagebin.test", "http://localhost"),
    );

    expect(localViewer.status).toBe(200);

    const src = iframeSrcOf(await localViewer.text());

    expect((await fetchAs(env, `http://localhost${src}`)).status).toBe(200);
    expect((await fetchAs(env, `https://pagebin.test${src}`)).status).toBe(404);
  });

  test("loads owner-only bundle assets relative to the grant on the usercontent origin", async () => {
    const env = ownerEnv({ PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.usercontent.test" });
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const session = await beginBundle(
      env,
      { "index.html": '<!doctype html><img src="pictures/a.png">', "pictures/a.png": png },
      undefined,
      undefined,
      { visibility: "owner" },
    );

    const committed = await session.commit();

    expect(committed.status).toBe(201);

    const created = (await committed.json()) as { id: string; url: string; visibility: string };

    expect(created.visibility).toBe("owner");

    const token = viewerToken(created.url);
    const origin = `https://${(await sha256ForTest(`pagebin-usercontent:${created.id}`)).slice(0, 32)}.usercontent.test`;
    const viewer = await fetchAs(env, created.url, { Cookie: await ownerCookie(env) });
    const src = iframeSrcOf(await viewer.text());
    const grant = new URL(src).pathname.split("/")[3]!;

    expect(src).toBe(`${origin}/frame/${created.id}/${grant}/v/1/index.html`);
    expect((await fetchAs(env, src)).status).toBe(200);

    const asset = await fetchAs(env, `${origin}/frame/${created.id}/${grant}/v/1/pictures/a.png`);

    expect(asset.status).toBe(200);
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(png);
    expect(
      (await fetchAs(env, `${origin}/frame/${created.id}/${token}/v/1/pictures/a.png`)).status,
    ).toBe(404);
    expect(
      (await fetchAs(env, `https://page-bin.com/raw/${created.id}/${token}/v/1/pictures/a.png`))
        .status,
    ).toBe(404);
    expect(
      (
        await fetchAs(env, `https://page-bin.com/raw/${created.id}/${token}/v/1/pictures/a.png`, {
          Authorization: "Bearer publish-secret",
        })
      ).status,
    ).toBe(200);
  });

  test("loads strict owner-only documents from a grant-bound raw URL", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner", sandbox: "strict" });
    const viewer = await fetchAs(env, published.url, { Cookie: await ownerCookie(env) });
    const src = iframeSrcOf(await viewer.text());
    const grant = src.split("/")[3]!;

    expect(src).toBe(`/raw/${published.id}/${grant}/v/1`);
    expect((await fetchAs(env, `https://page-bin.com${src}`)).status).toBe(200);
    expect((await fetchAs(env, `https://page-bin.com/raw/${published.id}/${grant}`)).status).toBe(
      404,
    );
  });

  test("enforces owner-only PDF viewer, raw, and citation routes", async () => {
    const env = ownerEnv();

    const session = await beginBundle(env, { "report.pdf": "%PDF-1.4" }, undefined, undefined, {
      visibility: "owner",
    });

    const created = (await (await session.commit()).json()) as { id: string; url: string };
    const token = viewerToken(created.url);
    const cookie = await ownerCookie(env);
    const citations = `https://page-bin.com/api/artifacts/${created.id}/citations/${token}`;

    expect((await fetchAs(env, created.url)).status).toBe(302);

    const viewer = await fetchAs(env, created.url, { Cookie: cookie });

    expect(viewer.status).toBe(200);
    expect(await viewer.text()).toContain(
      encodeURIComponent(`/raw/${created.id}/${token}/v/1/report.pdf`),
    );
    expect(
      (await fetchAs(env, `https://page-bin.com/raw/${created.id}/${token}/v/1/report.pdf`)).status,
    ).toBe(404);
    expect(
      (
        await fetchAs(env, `https://page-bin.com/raw/${created.id}/${token}/v/1/report.pdf`, {
          Cookie: cookie,
        })
      ).status,
    ).toBe(200);
    expect((await fetchAs(env, citations)).status).toBe(401);
    expect((await fetchAs(env, citations, { Cookie: cookie })).status).toBe(200);
  });

  test("downgrades link artifacts to owner-only when the share expiry passes", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { shareTtlSeconds: "60" });
    const token = viewerToken(published.url);

    expect(published.visibility).toBe("link");
    expect(Date.parse(published.shareExpiresAt!)).toBeGreaterThan(Date.now());
    expect((await fetchAs(env, published.url)).status).toBe(200);

    await withClockOffset(61_000, async () => {
      expect((await fetchAs(env, published.url)).status).toBe(302);
      expect((await fetchAs(env, `https://page-bin.com/raw/${published.id}/${token}`)).status).toBe(
        404,
      );
      expect(
        (await fetchAs(env, `https://page-bin.com/api/artifacts/${published.id}/version/${token}`))
          .status,
      ).toBe(401);
      expect((await fetchAs(env, published.url, { Cookie: await ownerCookie(env) })).status).toBe(
        200,
      );
    });

    const contradictory = await publishFixtureResponse(env, {
      visibility: "owner",
      shareTtlSeconds: "60",
    });

    expect(contradictory.status).toBe(400);
  });

  test("rotates the token and bumps the revision on visibility and archive changes", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env);
    const owner = await patchArtifact(env, published.id, { visibility: "owner" });
    const ownerBody = (await owner.json()) as Record<string, ReviewRequestPayload>;

    expect(owner.status).toBe(200);
    expect(ownerBody).toMatchObject({ visibility: "owner", shareExpiresAt: null, revision: 2 });
    expect(typeof ownerBody.url).toBe("string");
    expect(ownerBody.url).not.toBe(published.url);
    expect((await fetchAs(env, published.url)).status).toBe(404);
    expect((await fetchAs(env, String(ownerBody.url))).status).toBe(302);

    expect((await patchArtifact(env, published.id, { shareTtlSeconds: 3600 })).status).toBe(400);
    expect((await patchArtifact(env, published.id, { visibility: "public" })).status).toBe(400);
    expect((await patchArtifact(env, published.id, { archived: "yes" })).status).toBe(400);

    const shared = await patchArtifact(env, published.id, {
      visibility: "link",
      shareTtlSeconds: 3600,
    });

    const sharedBody = (await shared.json()) as Record<string, ReviewRequestPayload>;

    expect(sharedBody).toMatchObject({ visibility: "link", revision: 3 });
    expect(sharedBody.url).toBeUndefined();
    expect(Date.parse(String(sharedBody.shareExpiresAt)) - Date.now()).toBeGreaterThan(3500_000);
    expect((await fetchAs(env, String(ownerBody.url))).status).toBe(200);

    const cleared = await patchArtifact(env, published.id, { shareTtlSeconds: "never" });

    expect(await cleared.json()).toMatchObject({ shareExpiresAt: null, revision: 4 });

    const archived = await patchArtifact(env, published.id, { archived: true });
    const archivedBody = (await archived.json()) as Record<string, ReviewRequestPayload>;

    expect(archivedBody).toMatchObject({ archived: true, visibility: "owner", revision: 5 });
    expect(typeof archivedBody.url).toBe("string");
    expect((await fetchAs(env, String(ownerBody.url))).status).toBe(404);

    expect((await patchArtifact(env, published.id, { visibility: "link" })).status).toBe(400);
    expect(
      (await patchArtifact(env, published.id, { archived: true, visibility: "link" })).status,
    ).toBe(400);

    const unarchived = await patchArtifact(env, published.id, { archived: false });
    const unarchivedBody = (await unarchived.json()) as Record<string, ReviewRequestPayload>;

    expect(unarchivedBody).toMatchObject({ archived: false, visibility: "owner", revision: 6 });
    expect(unarchivedBody.url).toBeUndefined();

    const rearchived = (await (
      await patchArtifact(env, published.id, { archived: true })
    ).json()) as Record<string, ReviewRequestPayload>;

    expect(rearchived.url).toBeUndefined();
  });

  test("applies visibility from content updates and bundle uploads", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env);

    const updated = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><p>owner</p>", filename: "plan.html" },
      { visibility: "owner" },
    );

    const body = (await updated.json()) as Record<string, ReviewRequestPayload>;

    expect(updated.status).toBe(200);
    expect(body).toMatchObject({ visibility: "owner", version: 2 });
    expect(typeof body.url).toBe("string");
    expect((await fetchAs(env, published.url)).status).toBe(404);

    const same = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><p>owner</p>", filename: "plan.html" },
      { archived: "true" },
    );

    expect(await same.json()).toMatchObject({ archived: true, version: 2, revision: 3 });

    const session = await beginBundle(
      env,
      { "index.html": "<!doctype html><p>bundle</p>" },
      undefined,
      undefined,
      { shareTtlSeconds: 600 },
    );

    const created = (await (await session.commit()).json()) as Record<string, ReviewRequestPayload>;

    expect(created).toMatchObject({ visibility: "link", archived: false });
    expect(created.shareExpiresAt).not.toBeNull();

    const rejected = await uploadRequest(env, "/api/uploads", {
      visibility: "owner",
      shareTtlSeconds: 600,
      entrypoint: "index.html",
      filename: "index.html",
      files: [{ path: "index.html", size: 1, sha256: "a".repeat(64) }],
    });

    expect(rejected.status).toBe(400);
  });

  test("exposes dashboard visibility and archive endpoints behind the mutation header", async () => {
    const env = createEnv({
      PAGEBIN_CAPABILITY_KEY: base64UrlForTest(new TextEncoder().encode("k".repeat(32))),
    });

    const published = await publishFixture(env);

    expect(
      (await dashboardPatch(env, published.id, "visibility", { visibility: "owner" }, {})).status,
    ).toBe(403);
    expect((await dashboardPatch(env, published.id, "visibility", { review: false })).status).toBe(
      400,
    );
    expect(
      (await dashboardPatch(env, published.id, "archive", { visibility: "owner" })).status,
    ).toBe(400);

    const owner = await dashboardPatch(env, published.id, "visibility", { visibility: "owner" });
    const ownerBody = (await owner.json()) as Record<string, ReviewRequestPayload>;

    expect(owner.status).toBe(200);
    expect(ownerBody).toMatchObject({ visibility: "owner", revision: 2 });
    expect(typeof ownerBody.url).toBe("string");

    const archived = await dashboardPatch(env, published.id, "archive", { archived: true });

    expect(await archived.json()).toMatchObject({ archived: true, visibility: "owner" });

    const [entry] = await readDashboardEntries(env);

    expect(entry).toMatchObject({ archived: true, visibility: "owner", shareExpiresAt: null });

    const open = await fetchAs(
      env,
      `http://localhost/api/dashboard/artifacts/${published.id}/open`,
    );

    expect(open.status).toBe(303);

    const location = open.headers.get("Location")!;

    expect(location).toContain(`/p/${published.id}/`);
    expect((await fetchAs(env, location)).status).toBe(200);

    const timed = await dashboardPatch(env, published.id, "visibility", {
      visibility: "link",
      shareTtlSeconds: 60,
    });

    expect(timed.status).toBe(400);

    await dashboardPatch(env, published.id, "archive", { archived: false });

    const relinked = await dashboardPatch(env, published.id, "visibility", {
      visibility: "link",
      shareTtlSeconds: 60,
    });

    expect(await relinked.json()).toMatchObject({ visibility: "link", archived: false });
  });

  test("defaults legacy metadata to link visibility", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const key = `artifacts/${published.id}/metadata.json`;
    const stored = JSON.parse(await (await env.ARTIFACTS.get(key))!.text());

    delete stored.visibility;
    delete stored.shareExpiresAt;
    delete stored.archived;

    await env.ARTIFACTS.put(key, JSON.stringify(stored));

    const detail = await fetchAs(env, `https://pagebin.test/api/artifacts/${published.id}`, {
      Authorization: "Bearer publish-secret",
    });

    expect(await detail.json()).toMatchObject({
      visibility: "link",
      shareExpiresAt: null,
      archived: false,
    });
    expect((await fetchAs(env, published.url)).status).toBe(200);
  });
});

describe("owner-only frame grants and access changes", () => {
  test("rejects a frame grant once replaced content reuses its version number", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner", review: false });
    const viewer = await fetchAs(env, published.url, { Cookie: await ownerCookie(env) });
    const src = iframeSrcOf(await viewer.text());

    expect(src).toBe(`/frame/${published.id}/${src.split("/")[3]}/v/1`);
    expect((await fetchAs(env, `https://page-bin.com${src}`)).status).toBe(200);

    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const session = await beginBundle(env, { "photo.png": png }, published.id);

    expect((await session.commit()).status).toBe(200);

    const replaced = await readMetadataFixture(env, published.id);

    expect(replaced.versions.map((entry) => entry.version)).toEqual([1]);
    expect((await fetchAs(env, `https://page-bin.com${src}`)).status).toBe(404);
  });

  test("binds grants to their route: frame grants never open /raw/, raw grants only strict documents", async () => {
    const env = ownerEnv();
    const standard = await publishFixture(env, { visibility: "owner" });
    const cookie = await ownerCookie(env);

    const frameSrc = iframeSrcOf(
      await (await fetchAs(env, standard.url, { Cookie: cookie })).text(),
    );

    const frameGrant = frameSrc.split("/")[3]!;

    expect((await fetchAs(env, `https://page-bin.com${frameSrc}`)).status).toBe(200);
    expect(
      (await fetchAs(env, `https://page-bin.com/raw/${standard.id}/${frameGrant}/v/1`)).status,
    ).toBe(404);

    const bundle = await beginBundle(
      env,
      { "index.html": '<!doctype html><img src="a.png">', "a.png": new Uint8Array([1, 2, 3]) },
      undefined,
      undefined,
      { visibility: "owner" },
    );

    const created = (await (await bundle.commit()).json()) as { id: string; url: string };

    const bundleSrc = iframeSrcOf(
      await (await fetchAs(env, created.url, { Cookie: cookie })).text(),
    );

    const bundleGrant = bundleSrc.split("/")[3]!;

    expect((await fetchAs(env, `https://page-bin.com${bundleSrc}`)).status).toBe(200);

    for (const path of ["index.html", "a.png"]) {
      expect(
        (await fetchAs(env, `https://page-bin.com/raw/${created.id}/${bundleGrant}/v/1/${path}`))
          .status,
      ).toBe(404);
    }

    const strict = await publishFixture(env, { visibility: "owner", sandbox: "strict" });
    const rawSrc = iframeSrcOf(await (await fetchAs(env, strict.url, { Cookie: cookie })).text());
    const rawGrant = rawSrc.split("/")[3]!;

    expect((await fetchAs(env, `https://page-bin.com${rawSrc}`)).status).toBe(200);
    expect(
      (await fetchAs(env, `https://page-bin.com/frame/${strict.id}/${rawGrant}/v/1`)).status,
    ).toBe(404);

    const metadata = await readMetadataFixture(env, standard.id);
    const entry = metadata.versions[0]!;

    const binding = {
      id: standard.id,
      version: 1,
      tokenHash: await sha256ForTest(viewerToken(standard.url)),
      contentIdentity: [entry.contentKey, entry.contentSha256 ?? "", "", entry.createdAt].join("|"),
    };

    const forgedRaw = await mintFrameGrant(env as never, { ...binding, route: "raw" }, false);
    const genuineFrame = await mintFrameGrant(env as never, { ...binding, route: "frame" }, false);

    expect(
      (await fetchAs(env, `https://page-bin.com/frame/${standard.id}/${genuineFrame!.grant}/v/1`))
        .status,
    ).toBe(200);
    expect(
      (await fetchAs(env, `https://page-bin.com/raw/${standard.id}/${forgedRaw!.grant}/v/1`))
        .status,
    ).toBe(404);
    expect(
      (await fetchAs(env, `https://page-bin.com/frame/${standard.id}/${forgedRaw!.grant}/v/1`))
        .status,
    ).toBe(404);
  });

  test("decides owner-only once per viewer request, so an expiring share never mints a grant for an anonymous visitor", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { shareTtlSeconds: "60" });
    const token = viewerToken(published.url);
    const realNow = Date.now;
    const realParse = Date.parse;
    const start = realNow();
    let crossed = false;

    // The clock crosses shareExpiresAt right after the first access check reads it.
    Date.now = () => (crossed ? start + 61_000 : start);
    Date.parse = (value: string) => {
      if (value === published.shareExpiresAt) crossed = true;

      return realParse(value);
    };

    let response: Response;

    try {
      response = await fetchAs(env, published.url);
    } finally {
      Date.now = realNow;
      Date.parse = realParse;
    }

    expect(crossed).toBe(true);
    expect(response.status).toBe(200);

    const src = iframeSrcOf(await response.text());

    expect(src.split("/")[3]).toBe(token);
  });

  test("reports effective owner-only state in the revision poll across the share expiry", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { shareTtlSeconds: "60" });
    const versionUrl = `https://page-bin.com/api/artifacts/${published.id}/version/${viewerToken(published.url)}`;
    const cookie = await ownerCookie(env);

    expect(await (await fetchAs(env, versionUrl)).json()).toMatchObject({
      revision: 1,
      ownerOnly: false,
    });

    await withClockOffset(61_000, async () => {
      expect((await fetchAs(env, versionUrl)).status).toBe(401);

      const owner = await fetchAs(env, versionUrl, { Cookie: cookie });

      expect(owner.status).toBe(200);
      expect(await owner.json()).toMatchObject({ revision: 1, ownerOnly: true });
    });
  });

  test("reloads a link-mode viewer when the poll reports owner-only", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { shareTtlSeconds: "60" });
    const html = await (await fetchAs(env, published.url)).text();
    const unchanged = runViewerPoll(html, { revision: 1, ownerOnly: false });

    expect(unchanged.timers.some((timer) => timer.delay > 60_000)).toBe(false);
    await unchanged.firePoll();
    expect(unchanged.state).toEqual({ reloads: 0, fetches: 1 });

    const flipped = runViewerPoll(html, { revision: 1, ownerOnly: true });

    await flipped.firePoll();
    expect(flipped.state).toEqual({ reloads: 1, fetches: 1 });
  });

  test("reloads an owner viewer before its frame grant expires", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner" });
    const before = Date.now();

    const html = await (
      await fetchAs(env, published.url, { Cookie: await ownerCookie(env) })
    ).text();

    const poll = runViewerPoll(html, { revision: 1, ownerOnly: true });
    const reloadTimer = poll.timers.find((timer) => timer.delay > 60_000);
    const expectedDelay = FRAME_GRANT_TTL_SECONDS * 1000 - 120_000;

    expect(reloadTimer).toBeDefined();
    expect(Math.abs(reloadTimer!.delay - expectedDelay)).toBeLessThan(Date.now() - before + 2000);

    await poll.firePoll();
    expect(poll.state).toEqual({ reloads: 0, fetches: 1 });

    reloadTimer!.callback();
    expect(poll.state.reloads).toBe(1);

    const hidden = runViewerPoll(html, { revision: 1, ownerOnly: true });

    hidden.document.hidden = true;
    hidden.timers.find((timer) => timer.delay > 60_000)!.callback();
    expect(hidden.state.reloads).toBe(0);

    await withClockOffset(FRAME_GRANT_TTL_SECONDS * 1000, async () => {
      hidden.document.hidden = false;
      await hidden.listeners.get("visibilitychange")!();
    });
    expect(hidden.state).toEqual({ reloads: 1, fetches: 0 });
  });

  test("times grant renewal from page load whatever the client clock says", async () => {
    const env = ownerEnv();
    const published = await publishFixture(env, { visibility: "owner" });

    const html = await (
      await fetchAs(env, published.url, { Cookie: await ownerCookie(env) })
    ).text();

    const reloadAfterMs = FRAME_GRANT_TTL_SECONDS * 1000 - 120_000;

    for (const skewMs of [30 * 60_000, -3 * 60_000]) {
      await withClockOffset(skewMs, async () => {
        const poll = runViewerPoll(html, { revision: 1, ownerOnly: true });
        const reloadTimer = poll.timers.find((timer) => timer.delay > 60_000);

        expect(reloadTimer).toBeDefined();
        expect(Math.abs(reloadTimer!.delay - reloadAfterMs)).toBeLessThan(5000);

        await poll.firePoll();
        expect(poll.state).toEqual({ reloads: 0, fetches: 1 });

        poll.document.hidden = true;

        await withClockOffset(reloadAfterMs - 60_000, async () => {
          poll.document.hidden = false;
          await poll.listeners.get("visibilitychange")!();
        });
        expect(poll.state).toEqual({ reloads: 0, fetches: 2 });

        await withClockOffset(reloadAfterMs + 1000, async () => {
          await poll.listeners.get("visibilitychange")!();
        });
        expect(poll.state).toEqual({ reloads: 1, fetches: 2 });
      });
    }
  });
});

describe("dashboard sharing controls", () => {
  test("selects Owner only for an expired share", () => {
    const html = dashboardHtml();

    const source = ["isShareExpired", "isOwnerOnly", "currentVisibilityChoice"]
      .map((name) => new RegExp(`function ${name}\\(a\\) \\{[\\s\\S]*?\\n  \\}`).exec(html)?.[0])
      .join("\n");

    const choice = new Function("a", `${source}\nreturn currentVisibilityChoice(a);`) as (
      a: Record<string, unknown>,
    ) => string;

    const past = new Date(Date.now() - 1000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();

    expect(choice({ visibility: "link", shareExpiresAt: past })).toBe("owner");
    expect(choice({ visibility: "link", shareExpiresAt: future })).toBe("timed");
    expect(choice({ visibility: "link", shareExpiresAt: null })).toBe("link");
    expect(choice({ visibility: "owner", shareExpiresAt: null })).toBe("owner");
  });

  test("never leaves the lightbox row menu pointing at a different artifact", async () => {
    const html = dashboardHtml();

    const source = [
      "closeRowMenu",
      "toggleRowMenu",
      "rowMenuMatchesLightbox",
      "runRowAction",
      "openLightbox",
      "closeLightbox",
      "stepLightbox",
      "handleLightboxKeydown",
    ]
      .map((name) => {
        const match = new RegExp(
          `(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`,
        ).exec(html)?.[0];

        expect(match).toBeDefined();

        return match;
      })
      .join("\n");

    const beforeToggle = /\$rowMenu\.addEventListener\("beforetoggle"[\s\S]*?\n {2}\}\);/.exec(
      html,
    )?.[0];

    expect(beforeToggle).toBeDefined();

    const listeners = new Map<string, (event: { newState: string }) => void>();

    const rowMenu = {
      addEventListener: (type: string, listener: (event: { newState: string }) => void) =>
        listeners.set(type, listener),
      hidePopover: () => listeners.get("beforetoggle")?.({ newState: "closed" }),
      showPopover: () => {},
      classList: { add: () => {}, remove: () => {} },
    };

    const lbMoreBtn = { setAttribute: () => {} };

    const artifacts = [
      { id: "artifact-a", category: "media", kind: "image", title: "A" },
      { id: "artifact-b", category: "media", kind: "image", title: "B" },
    ];

    const harness = new Function(
      "$rowMenu",
      "$lbMoreBtn",
      "artifacts",
      `
      const state = { lightboxId: null };
      let activeRowMenu = null;
      let mutationPending = false;
      let lightboxTrigger = null;
      const $rowMenuButtons = [];
      const $lbMedia = { querySelector: () => null, contains: () => false, replaceChildren: () => {} };
      const $lbTitle = {}, $lbMeta = {}, $lbPrev = {}, $lbNext = {};
      const $lbDownload = { setAttribute: () => {} };
      const $lightbox = { classList: { add: () => {}, remove: () => {} }, contains: () => true };
      const $lbClose = { focus: () => {} }, $mobileFab = {};
      const document = { querySelector: () => ({}), activeElement: null };
      const filteredArtifacts = () => artifacts;
      const syncRowMenuState = () => {}, positionRowMenu = () => {}, syncUrl = () => {};
      const pumpVideoProbes = () => {}, releaseVideoElement = () => {};
      const formatBytes = () => "", formatDDMMYY = () => "", mediaUrl = () => "";
      const mediaCardCache = new Map(), mediaCardKey = () => "";
      const hasStoredThumbnail = () => false, thumbnailUrl = () => "", el = () => ({});
      const artifactPath = () => "";
      const mutated = [];
      const runMutation = async (fn) => fn();
      ${beforeToggle}
      ${source}
      return {
        state,
        mutated,
        menuArtifact: () => activeRowMenu?.artifact.id ?? null,
        openMenu: () => toggleRowMenu(artifacts.find((a) => a.id === state.lightboxId), $lbMoreBtn),
        openLightbox,
        stepLightbox,
        key: (key) => handleLightboxKeydown({ key }),
        archive: () => runRowAction(async (a) => mutated.push(a.id)),
      };
      `,
    )(rowMenu, lbMoreBtn, artifacts);

    harness.openLightbox("artifact-a");
    harness.openMenu();
    expect(harness.menuArtifact()).toBe("artifact-a");

    // ArrowRight while the menu is open leaves the lightbox on A.
    harness.key("ArrowRight");
    expect(harness.state.lightboxId).toBe("artifact-a");
    expect(harness.menuArtifact()).toBe("artifact-a");

    // Any other navigation (the next button) closes the menu before B shows.
    harness.stepLightbox(1);
    expect(harness.state.lightboxId).toBe("artifact-b");
    expect(harness.menuArtifact()).toBeNull();
    await harness.archive();
    expect(harness.mutated).toEqual([]);

    harness.openMenu();
    await harness.archive();
    expect(harness.mutated).toEqual(["artifact-b"]);

    // A menu that somehow outlives a lightbox switch refuses to act on the hidden artifact.
    harness.openMenu();
    harness.state.lightboxId = "artifact-a";
    await harness.archive();
    expect(harness.mutated).toEqual(["artifact-b"]);
    expect(harness.menuArtifact()).toBeNull();
  });

  test("offers visibility and archive actions from the media lightbox", () => {
    const html = dashboardHtml();

    expect(html).toContain('id="lbMoreBtn"');
    expect(html).toContain("toggleRowMenu(artifact, $lbMoreBtn)");
    expect(html).toMatch(/<div id="rowMenuVisibilityGroup">/);
    expect(html).toContain('id="rowMenuArchive"');
  });
});

describe("sign-in keeps the viewer URL fragment", () => {
  test("pins the fragment script by hash in the login CSP", async () => {
    const env = ownerEnv({
      PAGEBIN_GOOGLE_CLIENT_ID: "pagebin-google-client.apps.googleusercontent.com",
      PAGEBIN_GOOGLE_CLIENT_SECRET: "google-client-secret-value",
      PAGEBIN_ADMIN_GOOGLE_SUBS: "owner-sub",
    });

    const next = "https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/token";

    const response = await fetchAs(
      env,
      `https://admin.page-bin.com/auth/login?next=${encodeURIComponent(next)}`,
    );

    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(LOGIN_FRAGMENT_SCRIPT)),
    );

    const hash = btoa(String.fromCharCode(...digest));

    expect(response.headers.get("Content-Security-Policy")).toContain(
      `script-src 'sha256-${hash}'`,
    );
    expect(await response.text()).toContain(`<script>${LOGIN_FRAGMENT_SCRIPT}</script>`);
  });

  test("parks location.hash for Google and appends it to the passkey next target", () => {
    const next = "https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/token/v/1";
    const clicks: (() => void)[] = [];
    const storage = new Map<string, string>();

    const google = {
      href: `https://admin.page-bin.com/auth/google?next=${encodeURIComponent(next)}`,
      addEventListener: (_type: string, listener: () => void) => clicks.push(listener),
    };

    const passkey = { dataset: { next } };
    const hash = "#page=3&quote=net%20revenue";

    new Function("location", "document", "sessionStorage", LOGIN_FRAGMENT_SCRIPT)(
      { hash },
      { getElementById: (id: string) => (id === "googleBtn" ? google : passkey) },
      { setItem: (key: string, value: string) => storage.set(key, value) },
    );
    clicks.forEach((listener) => listener());

    const url = new URL(google.href);

    expect(url.searchParams.get("next")).toBe(next);
    expect(storage.get(`pb_next_fragment:${url.searchParams.get("fk")}`)).toBe(hash);
    expect(passkey.dataset.next).toBe(`${next}${hash}`);
    expect(sanitizeNextPath(`${next}${hash}`, ownerEnv() as never)).toBe(`${next}${hash}`);
  });
});

interface ViewerPollPayload {
  revision: number;
  ownerOnly: boolean;
}

type ViewerCallback = () => void | Promise<void>;

function runViewerPoll(html: string, payload: ViewerPollPayload) {
  const body = /const pagebinMinDelayMs[\s\S]*?\npagebinSchedule\(\);\n/.exec(html)?.[0];

  expect(body).toBeDefined();

  const timers: { callback: ViewerCallback; delay: number }[] = [];
  const listeners = new Map<string, ViewerCallback>();
  const state = { reloads: 0, fetches: 0 };

  const document = {
    hidden: false,
    addEventListener: (type: string, callback: ViewerCallback) => listeners.set(type, callback),
    getElementById: () => null,
    querySelector: () => null,
  };

  new Function("document", "location", "fetch", "setTimeout", "clearTimeout", body!)(
    document,
    { reload: () => (state.reloads += 1) },
    async () => {
      state.fetches += 1;

      return Response.json(payload);
    },
    (callback: ViewerCallback, delay: number) => timers.push({ callback, delay }),
    () => {},
  );

  return {
    timers,
    listeners,
    state,
    document,
    firePoll: async () => timers.find((timer) => timer.delay === 2000)!.callback(),
  };
}

interface PublishFixtureOptions {
  sandbox?: "standard" | "strict";
  review?: boolean;
  reviewMode?: "owner" | "shared";
  ttlSeconds?: string;
  visibility?: "link" | "owner";
  shareTtlSeconds?: string;
  attributes?: Record<string, string | string[]>;
}

interface PublishedArtifact {
  id: string;
  url: string;
  review: boolean;
  version: number;
  visibility?: "link" | "owner";
  shareExpiresAt?: string | null;
  archived?: boolean;
}

function createEnv(overrides: Partial<TestEnv> = {}): TestEnv {
  return {
    ARTIFACTS: new MemoryR2Bucket(),
    PAGEBIN_MAX_BYTES: "10485760",
    PAGEBIN_PUBLISH_TOKEN: "publish-secret",
    ...overrides,
  };
}

async function readDashboardEntries(env: TestEnv): Promise<DashboardIndexEntry[]> {
  const response = await worker.fetch(
    new Request("http://localhost/api/dashboard/artifacts"),
    env as never,
  );

  expect(response.status).toBe(200);

  const payload = (await response.json()) as { artifacts: DashboardIndexEntry[] };

  return payload.artifacts;
}

async function publishFixture(
  env: TestEnv,
  options: PublishFixtureOptions = {},
): Promise<PublishedArtifact> {
  const response = await publishFixtureResponse(env, options);

  expect(response.status).toBe(201);

  return (await response.json()) as PublishedArtifact;
}

async function publishFixtureResponse(
  env: TestEnv,
  options: PublishFixtureOptions = {},
): Promise<Response> {
  const multipart = createMultipartBody({
    fields: {
      sandbox: options.sandbox ?? "standard",
      ...(options.review !== undefined ? { review: String(options.review) } : {}),
      ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
      ...(options.ttlSeconds ? { ttlSeconds: options.ttlSeconds } : {}),
      ...(options.visibility ? { visibility: options.visibility } : {}),
      ...(options.shareTtlSeconds ? { shareTtlSeconds: options.shareTtlSeconds } : {}),
      ...(options.attributes ? { attributes: JSON.stringify(options.attributes) } : {}),
    },
    file: {
      contents: "<!doctype html><script>globalThis.ok = true</script>",
      filename: "plan.html",
    },
  });

  return worker.fetch(
    new Request("https://pagebin.test/api/publish", {
      method: "POST",
      headers: {
        Authorization: "Bearer publish-secret",
        "Content-Length": String(multipart.byteLength),
        "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
      },
      body: multipart.body,
    }),
    env as never,
  );
}

async function updateFixtureResponse(
  env: TestEnv,
  id: string,
  file: { contents: string; filename: string },
  fields: Record<string, string> = {},
): Promise<Response> {
  const multipart = createMultipartBody({
    fields,
    file,
  });

  return worker.fetch(
    new Request(`https://pagebin.test/api/artifacts/${id}/content`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer publish-secret",
        "Content-Length": String(multipart.byteLength),
        "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
      },
      body: multipart.body,
    }),
    env as never,
  );
}

async function rollbackFixtureResponse(
  env: TestEnv,
  id: string,
  version: number,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://pagebin.test/api/artifacts/${id}/rollback`, {
      method: "POST",
      headers: {
        Authorization: "Bearer publish-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version }),
    }),
    env as never,
  );
}

async function readMetadataFixture(
  env: TestEnv,
  id: string,
): Promise<{
  attributes: Record<string, string>;
  contentKey: string;
  contentSha256: string | null;
  currentVersion: number;
  review: boolean;
  revision: number;
  size: number;
  updatedAt: string;
  versions: Array<{
    version: number;
    contentKey: string;
    contentSha256: string | null;
    size: number;
    createdAt: string;
  }>;
}> {
  const object = await env.ARTIFACTS.get(`artifacts/${id}/metadata.json`);

  if (!object) {
    throw new Error(`Missing metadata for ${id}.`);
  }

  return JSON.parse(await object.text());
}

function createMultipartBody(input: {
  fields: Record<string, string>;
  file: { contents: string; filename: string };
}) {
  const boundary = "pagebin-test-boundary";

  const chunks = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${input.file.filename}"`,
    "Content-Type: text/html",
    "",
    input.file.contents,
  ];

  for (const [name, value] of Object.entries(input.fields)) {
    chunks.push(`--${boundary}`, `Content-Disposition: form-data; name="${name}"`, "", value);
  }

  chunks.push(`--${boundary}--`, "");

  const body = chunks.join("\r\n");

  return {
    body,
    boundary,
    byteLength: new TextEncoder().encode(body).byteLength,
  };
}

function copyArrayBuffer(value: ArrayBufferView): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function contentEtag(value: ArrayBuffer): string {
  return new Bun.CryptoHasher("sha256").update(new Uint8Array(value)).digest("hex");
}

async function sha256ForTest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64UrlForTest(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function withSuppressedConsoleError<T>(callback: () => Promise<T>): Promise<T> {
  const originalConsoleError = console.error;

  console.error = () => undefined;

  try {
    return await callback();
  } finally {
    console.error = originalConsoleError;
  }
}

async function uploadRequest<T extends Record<string, unknown>>(
  env: TestEnv,
  path: string,
  body?: T,
  method = "POST",
): Promise<Response> {
  const serialized = body === undefined ? undefined : JSON.stringify(body);

  return worker.fetch(
    new Request(`https://pagebin.test${path}`, {
      method,
      headers: {
        Authorization: "Bearer publish-secret",
        ...(serialized
          ? {
              "Content-Type": "application/json",
              "Content-Length": String(new TextEncoder().encode(serialized).length),
            }
          : {}),
      },
      ...(serialized ? { body: serialized } : {}),
    }),
    env as never,
  );
}

async function beginBundle(
  env: TestEnv,
  files: Record<string, string | Uint8Array>,
  id?: string,
  review?: boolean,
  options: Record<string, ReviewRequestPayload> = {},
) {
  const manifest = Object.entries(files).map(([path, data]) => ({
    path,
    size: typeof data === "string" ? new TextEncoder().encode(data).length : data.length,
    sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex"),
  }));

  const response = await uploadRequest(env, "/api/uploads", {
    ...(id ? { id } : {}),
    ...(review !== undefined ? { review } : {}),
    ...options,
    entrypoint: Object.keys(files)[0],
    filename: Object.keys(files)[0],
    files: manifest,
  });

  expect(response.status).toBe(201);
  const session = (await response.json()) as { id: string; sessionId: string; missing: string[] };
  const base = `/api/uploads/${session.id}/${session.sessionId}`;

  for (const path of session.missing) {
    const data = files[path]!;
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;

    const result = await worker.fetch(
      new Request(`https://pagebin.test${base}/file?path=${encodeURIComponent(path)}`, {
        method: "PUT",
        headers: { Authorization: "Bearer publish-secret", "Content-Length": String(bytes.length) },
        body: bytes,
      }),
      env as never,
    );

    expect(result.status).toBe(200);
  }

  return { ...session, commit: () => uploadRequest(env, `${base}/commit`) };
}

describe("file and bundle artifacts", () => {
  test("serves authorized dashboard media with range, HEAD, and download support", async () => {
    const env = createEnv();
    const session = await beginBundle(env, { "clip.mp4": "video bytes" });
    expect((await session.commit()).status).toBe(201);
    const path = `/api/dashboard/artifacts/${session.id}/media`;

    const media = (suffix = "", init?: RequestInit) =>
      worker.fetch(new Request(`http://localhost${path}${suffix}`, init), env as never);

    const unauthorized = await worker.fetch(
      new Request(`https://admin.page-bin.com${path}`),
      env as never,
    );

    expect(unauthorized.status).toBe(401);

    const inline = await media();
    expect(inline.status).toBe(200);
    expect(inline.headers.get("Content-Type")).toBe("video/mp4");
    expect(inline.headers.get("Content-Disposition")).toStartWith("inline");
    expect(await inline.text()).toBe("video bytes");

    const head = await media("", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("11");
    expect(await head.text()).toBe("");

    const partial = await media("", { headers: { Range: "bytes=0-4" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Range")).toBe("bytes 0-4/11");
    expect(await partial.text()).toBe("video");

    const download = await media("?download=1");
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toStartWith("attachment");
    expect(await download.text()).toBe("video bytes");

    const dashboard = await worker.fetch(new Request("http://localhost/"), env as never);
    expect(dashboard.headers.get("Content-Security-Policy")).toContain("media-src 'self'");
    expect(dashboard.headers.get("Content-Security-Policy")).toContain("img-src 'self' blob:");

    expect(
      (await uploadRequest(env, `/api/artifacts/${session.id}`, undefined, "DELETE")).status,
    ).toBe(200);
    expect((await media()).status).toBe(404);
  });

  test("caches versioned dashboard media, skips R2 head on GET/Range, and supports 304", async () => {
    const env = createEnv();
    const session = await beginBundle(env, { "clip.mp4": "video bytes" });
    const committed = await session.commit();
    expect(committed.status).toBe(201);
    const { contentSha256 } = (await committed.json()) as { contentSha256: string };
    const path = `/api/dashboard/artifacts/${session.id}/media`;

    env.ARTIFACTS.headRequestCount = 0;

    const versioned = await worker.fetch(
      new Request(`http://localhost${path}?v=${contentSha256}`),
      env as never,
    );

    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("Cache-Control")).toBe(
      "private, max-age=604800, immutable, no-transform",
    );
    expect(env.ARTIFACTS.headRequestCount).toBe(0);
    const etag = versioned.headers.get("ETag");
    expect(etag).toBeTruthy();
    expect(await versioned.text()).toBe("video bytes");

    const range = await worker.fetch(
      new Request(`http://localhost${path}?v=${contentSha256}`, {
        headers: { Range: "bytes=0-4" },
      }),
      env as never,
    );

    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 0-4/11");
    expect(range.headers.get("Cache-Control")).toBe(
      "private, max-age=604800, immutable, no-transform",
    );
    expect(env.ARTIFACTS.headRequestCount).toBe(0);
    expect(await range.text()).toBe("video");

    const notModified = await worker.fetch(
      new Request(`http://localhost${path}?v=${contentSha256}`, {
        headers: { "If-None-Match": etag! },
      }),
      env as never,
    );

    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    const unversioned = await worker.fetch(new Request(`http://localhost${path}`), env as never);
    expect(unversioned.headers.get("Cache-Control")).toContain("no-store");

    const download = await worker.fetch(
      new Request(`http://localhost${path}?v=${contentSha256}&download=1`),
      env as never,
    );

    expect(download.headers.get("Cache-Control")).toContain("no-store");
  });

  test("stores, serves, validates, rebuilds, and invalidates dashboard media thumbnails", async () => {
    const env = createEnv();
    const session = await beginBundle(env, { "demo.mp4": "video payload" });
    const committed = await session.commit();
    expect(committed.status).toBe(201);
    const { contentSha256 } = (await committed.json()) as { contentSha256: string };
    const thumbPath = `/api/dashboard/artifacts/${session.id}/thumbnail`;

    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
      0x20,
    ]);

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    // Missing thumbnail returns 404.
    expect(
      (await worker.fetch(new Request(`http://localhost${thumbPath}`), env as never)).status,
    ).toBe(404);

    // PUT requires dashboard auth and CSRF header.
    expect(
      (
        await worker.fetch(
          new Request(`https://admin.page-bin.com${thumbPath}?v=${contentSha256}`, {
            method: "PUT",
            headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
            body: webpBytes,
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request(`http://localhost${thumbPath}?v=${contentSha256}`, {
            method: "PUT",
            headers: { "Content-Type": "image/webp" },
            body: webpBytes,
          }),
          env as never,
        )
      ).status,
    ).toBe(403);

    // Rejects stale version, unsafe MIME, bad magic bytes, and invalid duration.
    expect(
      (
        await worker.fetch(
          new Request(`http://localhost${thumbPath}?v=wrong-sha`, {
            method: "PUT",
            headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
            body: webpBytes,
          }),
          env as never,
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await worker.fetch(
          new Request(`http://localhost${thumbPath}?v=${contentSha256}`, {
            method: "PUT",
            headers: { "Content-Type": "image/svg+xml", "X-PageBin-Dashboard": "1" },
            body: "<svg/>",
          }),
          env as never,
        )
      ).status,
    ).toBe(415);

    expect(
      (
        await worker.fetch(
          new Request(`http://localhost${thumbPath}?v=${contentSha256}`, {
            method: "PUT",
            headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
            body: "not-a-webp",
          }),
          env as never,
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await worker.fetch(
          new Request(`http://localhost${thumbPath}?v=${contentSha256}&duration=-5`, {
            method: "PUT",
            headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
            body: webpBytes,
          }),
          env as never,
        )
      ).status,
    ).toBe(400);

    // Store valid WebP thumbnail + video duration.
    const stored = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${contentSha256}&duration=14.567`, {
        method: "PUT",
        headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
        body: webpBytes,
      }),
      env as never,
    );

    expect(stored.status).toBe(200);
    expect(await stored.json()).toEqual({
      id: session.id,
      thumbnailVersion: contentSha256,
      mediaDuration: 14.57,
    });

    // Dashboard list exposes thumbnailVersion, mediaDuration, and conditional ETag 304.
    const listFirst = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts"),
      env as never,
    );

    expect(listFirst.status).toBe(200);
    const listEtag = listFirst.headers.get("ETag");
    expect(listEtag).toBeTruthy();
    const listPayload = (await listFirst.json()) as { artifacts: DashboardIndexEntry[] };
    expect(listPayload.artifacts[0]).toMatchObject({
      id: session.id,
      thumbnailVersion: contentSha256,
      mediaDuration: 14.57,
    });

    const listNotModified = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts", {
        headers: { "If-None-Match": listEtag! },
      }),
      env as never,
    );

    expect(listNotModified.status).toBe(304);

    // GET/HEAD serve immutable cached thumbnail and support 304.
    const fetched = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${contentSha256}`),
      env as never,
    );

    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("Content-Type")).toBe("image/webp");
    expect(fetched.headers.get("Cache-Control")).toBe(
      "private, max-age=604800, immutable, no-transform",
    );
    const thumbEtag = fetched.headers.get("ETag");
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(webpBytes);

    const thumbHead = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${contentSha256}`, { method: "HEAD" }),
      env as never,
    );

    expect(thumbHead.status).toBe(200);
    expect(thumbHead.headers.get("Content-Length")).toBe(String(webpBytes.byteLength));

    const thumbNotModified = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${contentSha256}`, {
        headers: { "If-None-Match": thumbEtag! },
      }),
      env as never,
    );

    expect(thumbNotModified.status).toBe(304);

    // Rebuilding the dashboard index recovers thumbnailVersion & mediaDuration from R2.
    await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY);
    const rebuilt = await readDashboardEntries(env);
    expect(rebuilt[0]).toMatchObject({
      id: session.id,
      thumbnailVersion: contentSha256,
      mediaDuration: 14.57,
    });

    // Replacing video content deletes the old thumbnail and clears index fields.
    const replaced = await beginBundle(env, { "demo.mp4": "new video payload" }, session.id);
    const replacedResp = await replaced.commit();
    expect(replacedResp.status).toBe(200);
    const { contentSha256: nextSha } = (await replacedResp.json()) as { contentSha256: string };
    expect(
      (await worker.fetch(new Request(`http://localhost${thumbPath}`), env as never)).status,
    ).toBe(404);
    const afterReplace = await readDashboardEntries(env);
    expect(afterReplace[0]?.thumbnailVersion).toBeUndefined();
    expect(afterReplace[0]?.mediaDuration).toBeUndefined();

    // JPEG thumbnails work too.
    const jpegPut = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${nextSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg", "X-PageBin-Dashboard": "1" },
        body: jpegBytes,
      }),
      env as never,
    );

    expect(jpegPut.status).toBe(200);

    const jpegGet = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${nextSha}`),
      env as never,
    );

    expect(jpegGet.status).toBe(200);
    expect(jpegGet.headers.get("Content-Type")).toBe("image/jpeg");

    // Delayed thumbnail PUT from an older version must not overwrite a replacement's thumbnail.
    let releaseStaleBody!: () => void;
    let bodyReadStarted!: () => void;

    const staleBodyStarted = new Promise<void>((resolve) => {
      bodyReadStarted = resolve;
    });

    const staleStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        bodyReadStarted();
        await new Promise<void>((resolve) => {
          releaseStaleBody = resolve;
        });
        controller.enqueue(webpBytes);
        controller.close();
      },
    });

    const stalePutPromise = worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${nextSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
        body: staleStream,
      }),
      env as never,
    );

    await staleBodyStarted;

    const thirdUpload = await beginBundle(env, { "demo.mp4": "third video payload" }, session.id);
    const thirdCommit = await thirdUpload.commit();
    expect(thirdCommit.status).toBe(200);
    const { contentSha256: thirdSha } = (await thirdCommit.json()) as { contentSha256: string };

    const freshPut = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${thirdSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg", "X-PageBin-Dashboard": "1" },
        body: jpegBytes,
      }),
      env as never,
    );

    expect(freshPut.status).toBe(200);

    releaseStaleBody();
    const stalePut = await stalePutPromise;
    expect(stalePut.status).toBe(409);

    const preservedThumb = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${thirdSha}`),
      env as never,
    );

    expect(preservedThumb.status).toBe(200);
    expect(preservedThumb.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await preservedThumb.arrayBuffer())).toEqual(jpegBytes);

    // Delayed thumbnail R2.put() after the metadata recheck must also not overwrite a replacement.
    const fourthUpload = await beginBundle(env, { "demo.mp4": "fourth video payload" }, session.id);
    const fourthCommit = await fourthUpload.commit();
    expect(fourthCommit.status).toBe(200);
    const { contentSha256: fourthSha } = (await fourthCommit.json()) as { contentSha256: string };

    let releasePut!: () => void;
    let putStarted!: () => void;

    const thumbPutPaused = new Promise<void>((resolve) => {
      putStarted = resolve;
    });

    env.ARTIFACTS.pauseBeforeNextThumbnailPut = {
      started: putStarted,
      release: new Promise<void>((resolve) => {
        releasePut = resolve;
      }),
    };

    const pausedPutPromise = worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${fourthSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
        body: webpBytes,
      }),
      env as never,
    );

    await thumbPutPaused;

    const fifthUpload = await beginBundle(env, { "demo.mp4": "fifth video payload" }, session.id);
    const fifthCommit = await fifthUpload.commit();
    expect(fifthCommit.status).toBe(200);
    const { contentSha256: fifthSha } = (await fifthCommit.json()) as { contentSha256: string };

    const fifthThumbPut = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${fifthSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg", "X-PageBin-Dashboard": "1" },
        body: jpegBytes,
      }),
      env as never,
    );

    expect(fifthThumbPut.status).toBe(200);

    releasePut();
    const pausedPut = await pausedPutPromise;
    expect(pausedPut.status).toBe(409);

    const fifthThumbGet = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${fifthSha}`),
      env as never,
    );

    expect(fifthThumbGet.status).toBe(200);
    expect(fifthThumbGet.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await fifthThumbGet.arrayBuffer())).toEqual(jpegBytes);

    // Delayed thumbnail head() must happen before the final metadata recheck so it cannot capture
    // a replacement's ETag while pairing it with stale metadata.
    const sixthUpload = await beginBundle(env, { "demo.mp4": "sixth video payload" }, session.id);
    const sixthCommit = await sixthUpload.commit();
    expect(sixthCommit.status).toBe(200);
    const { contentSha256: sixthSha } = (await sixthCommit.json()) as { contentSha256: string };

    let releaseHead!: () => void;
    let headStarted!: () => void;

    const thumbHeadPaused = new Promise<void>((resolve) => {
      headStarted = resolve;
    });

    env.ARTIFACTS.pauseBeforeNextThumbnailHead = {
      started: headStarted,
      release: new Promise<void>((resolve) => {
        releaseHead = resolve;
      }),
    };

    const pausedHeadPutPromise = worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${sixthSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
        body: webpBytes,
      }),
      env as never,
    );

    await thumbHeadPaused;

    const seventhUpload = await beginBundle(
      env,
      { "demo.mp4": "seventh video payload" },
      session.id,
    );

    const seventhCommit = await seventhUpload.commit();
    expect(seventhCommit.status).toBe(200);
    const { contentSha256: seventhSha } = (await seventhCommit.json()) as { contentSha256: string };

    const seventhThumbPut = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${seventhSha}`, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg", "X-PageBin-Dashboard": "1" },
        body: jpegBytes,
      }),
      env as never,
    );

    expect(seventhThumbPut.status).toBe(200);

    releaseHead();
    const pausedHeadPut = await pausedHeadPutPromise;
    expect(pausedHeadPut.status).toBe(409);

    const seventhThumbGet = await worker.fetch(
      new Request(`http://localhost${thumbPath}?v=${seventhSha}`),
      env as never,
    );

    expect(seventhThumbGet.status).toBe(200);
    expect(seventhThumbGet.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await seventhThumbGet.arrayBuffer())).toEqual(jpegBytes);

    // Non-media document rejects thumbnail upload.
    const doc = await publishFixture(env);
    expect(
      (
        await worker.fetch(
          new Request(
            `http://localhost/api/dashboard/artifacts/${doc.id}/thumbnail?v=${doc.contentSha256}`,
            {
              method: "PUT",
              headers: { "Content-Type": "image/webp", "X-PageBin-Dashboard": "1" },
              body: webpBytes,
            },
          ),
          env as never,
        )
      ).status,
    ).toBe(400);
  });

  test("disables media reviews and replaces media in place with one version", async () => {
    const env = createEnv();
    expect(await readDashboardEntries(env)).toEqual([]);

    const reviewError = { error: "Review is not supported for media artifacts." };

    // Default CLIs forward review: true; media uploads coerce it to false instead of failing.
    const session = await beginBundle(env, { "clip.mp4": "first clip" }, undefined, true);
    const published = await session.commit();
    expect(published.status).toBe(201);

    const data = (await published.json()) as {
      id: string;
      url: string;
      rawUrl: string;
      downloadUrl: string;
    };

    expect(data).toMatchObject({ review: false, version: 1, revision: 1 });
    expect((await readDashboardEntries(env))[0]).toMatchObject({
      id: data.id,
      kind: "video",
      review: false,
      version: 1,
    });

    const enableReview = await uploadRequest(
      env,
      `/api/artifacts/${data.id}`,
      { review: true },
      "PATCH",
    );

    expect(enableReview.status).toBe(400);
    expect(await enableReview.json()).toEqual(reviewError);

    const replacement = await beginBundle(env, { "clip.mp4": "second clip" }, data.id);
    const updated = await replacement.commit();
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ review: false, version: 1, revision: 2 });
    const metadata = await readMetadataFixture(env, data.id);
    expect(metadata.currentVersion).toBe(1);
    expect(metadata.versions).toHaveLength(1);
    const [indexed] = await readDashboardEntries(env);

    expect(indexed).toMatchObject({ id: data.id, revision: 2 });
    expect(indexed?.versions).toHaveLength(1);
    expect(indexed?.versions[0]).toMatchObject({ version: 1, current: true });
    expect(await (await worker.fetch(new Request(data.rawUrl), env as never)).text()).toBe(
      "second clip",
    );

    for (const url of [data.url, `${data.url}/v/1`]) {
      const viewer = await worker.fetch(new Request(url), env as never);
      const html = await viewer.text();
      expect(viewer.status).toBe(200);
      expect(html).toContain("background:#000000");
      expect(html).toContain("<video controls playsinline");
      expect(html).not.toContain("pagebin-bar");
      expect(html).toContain('id="pagebin-copy"');
      expect(html).toContain('aria-label="Download original"');
      expect(html).toContain(new URL(data.downloadUrl).pathname);
    }
  });

  test("publishes staged bundles with review off", async () => {
    const env = createEnv();

    const session = await beginBundle(
      env,
      { "plan.html": "<!doctype html><p>shared</p>" },
      undefined,
      false,
    );

    const response = await session.commit();
    const published = (await response.json()) as { id: string; review: boolean };

    expect(response.status).toBe(201);
    expect(published.review).toBe(false);
    expect((await readMetadataFixture(env, published.id)).review).toBe(false);
  });

  test("reads PDFs inline with a local reader, pinned history, ranges, and revocation", async () => {
    const env = createEnv();
    const filename = "Report & notes.pdf";
    const original = "%PDF-1.7 first version";
    const session = await beginBundle(env, { [filename]: original });

    const published = (await (await session.commit()).json()) as {
      id: string;
      url: string;
      rawUrl: string;
      downloadUrl: string;
    };

    for (const url of [published.url, `${published.url}/v/1`]) {
      const html = await (await worker.fetch(new Request(url), env as never)).text();
      expect(html).toContain("/pdfjs/web/viewer.html?file=");
      expect(html).toContain(encodeURIComponent(new URL(published.rawUrl).pathname));
      expect(html).toContain("#zoom=page-width");
      expect(html).toContain(
        'sandbox="allow-scripts allow-same-origin allow-downloads allow-modals allow-popups"',
      );
      expect(html).not.toContain('<main class="media-view">');
    }

    const raw = await worker.fetch(new Request(published.rawUrl), env as never);
    expect(raw.headers.get("Content-Type")).toBe("application/pdf");
    expect(raw.headers.get("Content-Disposition")).toStartWith("inline");
    expect(raw.headers.get("Content-Security-Policy")).toContain("sandbox;");
    expect(await raw.text()).toBe(original);

    const head = await worker.fetch(
      new Request(published.rawUrl, { method: "HEAD" }),
      env as never,
    );

    expect(head.headers.get("Content-Type")).toBe("application/pdf");
    expect(head.headers.get("Content-Length")).toBe(String(original.length));
    expect(await head.text()).toBe("");

    const partial = await worker.fetch(
      new Request(published.rawUrl, { headers: { Range: "bytes=0-4" } }),
      env as never,
    );

    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("%PDF-");
    expect(
      (await worker.fetch(new Request(published.downloadUrl), env as never)).headers.get(
        "Content-Disposition",
      ),
    ).toStartWith("attachment");
    const second = await beginBundle(env, { [filename]: "%PDF-1.7 second version" }, published.id);
    expect((await second.commit()).status).toBe(200);
    expect(await (await worker.fetch(new Request(published.rawUrl), env as never)).text()).toBe(
      original,
    );
    expect(await (await worker.fetch(new Request(published.url), env as never)).text()).toContain(
      "%2Fv%2F2%2F",
    );
    expect(
      await (await worker.fetch(new Request(`${published.url}/v/1`), env as never)).text(),
    ).toContain("%2Fv%2F1%2F");
    await uploadRequest(env, `/api/artifacts/${published.id}/reissue`);

    for (const url of [
      published.url,
      `${published.url}/v/1`,
      published.rawUrl,
      published.downloadUrl,
    ]) {
      expect((await worker.fetch(new Request(url), env as never)).status).toBe(404);
    }
  });
  test("serves trusted reader assets with restricted resource and embedding policies", async () => {
    const env = {
      ...createEnv(),
      ASSETS: {
        fetch: async () => new Response("reader", { headers: { "Content-Type": "text/html" } }),
      },
    };

    const response = await worker.fetch(
      new Request("https://pagebin.test/pdfjs/web/viewer.html"),
      env as never,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    expect(response.headers.get("Content-Security-Policy")).toContain("connect-src 'self'");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    expect(response.headers.get("Content-Security-Policy")).not.toContain("'unsafe-eval'");
    expect(
      (
        await worker.fetch(
          new Request("https://pagebin.test/pdfjs/web/viewer.html"),
          createEnv() as never,
        )
      ).status,
    ).toBe(404);
  });

  test("streams binary files with ranges, download headers, and a native player", async () => {
    const env = createEnv();
    const bytes = new Uint8Array([0, 255, 128, 4, 5, 6]);
    const session = await beginBundle(env, { "demo.webm": bytes });

    const published = (await (await session.commit()).json()) as {
      url: string;
      rawUrl: string;
      downloadUrl: string;
    };

    const raw = await worker.fetch(new Request(published.rawUrl), env as never);
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(bytes);
    expect(raw.headers.get("Content-Type")).toBe("video/webm");

    const range = await worker.fetch(
      new Request(published.rawUrl, { headers: { Range: "bytes=1-3" } }),
      env as never,
    );

    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 1-3/6");
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(bytes.slice(1, 4));

    const suffix = await worker.fetch(
      new Request(published.rawUrl, { headers: { Range: "bytes=-2" } }),
      env as never,
    );

    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(bytes.slice(-2));
    expect(
      (
        await worker.fetch(
          new Request(published.rawUrl, { headers: { Range: "bytes=99-" } }),
          env as never,
        )
      ).status,
    ).toBe(416);

    const head = await worker.fetch(
      new Request(published.rawUrl, { method: "HEAD" }),
      env as never,
    );

    expect(head.headers.get("Content-Length")).toBe("6");
    expect(await head.text()).toBe("");
    expect(
      (await worker.fetch(new Request(published.downloadUrl), env as never)).headers.get(
        "Content-Disposition",
      ),
    ).toStartWith("attachment");
    expect(await (await worker.fetch(new Request(published.url), env as never)).text()).toContain(
      "<video controls",
    );
  });
  test("reuses unchanged attachments, pins versions, rolls back, and revokes all file routes", async () => {
    const env = createEnv();
    const files = { "index.html": '<img src="pictures/a.png">', "pictures/a.png": "first image" };
    const first = await beginBundle(env, files);
    const pub = (await (await first.commit()).json()) as { url: string; id: string };

    const second = await beginBundle(
      env,
      { ...files, "index.html": '<h1>v2</h1><img src="pictures/a.png">' },
      pub.id,
    );

    expect(second.missing).toEqual(["index.html"]);
    expect((await second.commit()).status).toBe(200);
    const rawBase = pub.url.replace("/p/", "/raw/");
    expect(
      await (await worker.fetch(new Request(`${rawBase}/v/1/index.html`), env as never)).text(),
    ).toBe(files["index.html"]);
    expect(await (await worker.fetch(new Request(pub.url), env as never)).text()).toContain(
      "/v/2/index.html",
    );
    expect(
      (await uploadRequest(env, `/api/artifacts/${pub.id}/rollback`, { version: 1 })).status,
    ).toBe(200);
    expect(await (await worker.fetch(new Request(pub.url), env as never)).text()).toContain(
      "/v/1/index.html",
    );

    const rotated = (await (
      await uploadRequest(env, `/api/artifacts/${pub.id}/reissue`)
    ).json()) as { url: string };

    expect(
      (await worker.fetch(new Request(`${rawBase}/v/1/pictures/a.png`), env as never)).status,
    ).toBe(404);
    const fresh = rotated.url.replace("/p/", "/raw/") + "/v/2/pictures/a.png";
    expect((await worker.fetch(new Request(fresh), env as never)).status).toBe(200);
    expect((await uploadRequest(env, `/api/artifacts/${pub.id}`, undefined, "DELETE")).status).toBe(
      200,
    );
    expect((await worker.fetch(new Request(fresh), env as never)).status).toBe(404);
  });
  test("does not publish incomplete uploads or overwrite a concurrent update", async () => {
    const env = createEnv();
    const first = await beginBundle(env, { "index.html": "initial" });
    const pub = (await (await first.commit()).json()) as { id: string; url: string };
    const a = await beginBundle(env, { "index.html": "a" }, pub.id);
    const b = await beginBundle(env, { "index.html": "b" }, pub.id);
    expect((await a.commit()).status).toBe(200);
    expect((await b.commit()).status).toBe(409);
    const incomplete = await beginBundle(env, { "index.html": "missing" }, pub.id);

    const sessionObject = await env.ARTIFACTS.get(
      `artifacts/${pub.id}/content/session-${incomplete.sessionId}.json`,
    );

    const session = JSON.parse(await sessionObject!.text());
    await env.ARTIFACTS.delete(session.manifest.files[0].objectKey);
    expect((await incomplete.commit()).status).toBe(409);

    const raw = await worker.fetch(
      new Request(pub.url.replace("/p/", "/raw/") + "/v/2/index.html"),
      env as never,
    );

    expect(await raw.text()).toBe("a");
  });
  test("rejects unsafe paths and duplicates; SVG remains sandboxed", async () => {
    const env = createEnv();

    for (const path of ["../secret", "/absolute", "a/../b", "a\\b", "%2e%2e/secret"]) {
      const response = await uploadRequest(env, "/api/uploads", {
        filename: "a",
        entrypoint: path,
        files: [{ path, size: 1, sha256: "a".repeat(64) }],
      });

      expect(response.status).toBe(400);
    }

    const session = await beginBundle(env, {
      "drawing.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });

    const pub = (await (await session.commit()).json()) as { rawUrl: string };
    const response = await worker.fetch(new Request(pub.rawUrl), env as never);
    expect(response.headers.get("Content-Security-Policy")).toStartWith("sandbox;");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

test("bundle cleanup keeps shared objects until every referencing version is pruned", async () => {
  const env = createEnv();
  const first = await beginBundle(env, { "index.html": "v1", "pictures/old.png": "old" });

  const published = (await (await first.commit()).json()) as {
    id: string;
    url: string;
    revision: number;
  };

  const noOp = await beginBundle(
    env,
    { "index.html": "v1", "pictures/old.png": "old" },
    published.id,
  );

  expect(noOp.missing).toEqual([]);
  const unchanged = (await (await noOp.commit()).json()) as { revision: number };
  expect(unchanged.revision).toBe(published.revision);

  const stored = JSON.parse(
    await (await env.ARTIFACTS.get(`artifacts/${published.id}/metadata.json`))!.text(),
  );

  const oldKey = stored.versions[0].manifest.files[1].objectKey;

  const second = await beginBundle(
    env,
    { "index.html": "v2", "pictures/new.png": "new" },
    published.id,
  );

  await second.commit();

  for (const object of env.ARTIFACTS.objects.values()) object.uploaded = new Date(0);
  await worker.scheduled({} as never, env as never);
  expect(env.ARTIFACTS.objects.has(oldKey)).toBe(true);

  for (let n = 3; n <= 11; n++) {
    const next = await beginBundle(
      env,
      { "index.html": `v${n}`, "pictures/new.png": "new" },
      published.id,
    );

    await next.commit();
  }

  await worker.scheduled({} as never, env as never);
  expect(env.ARTIFACTS.objects.has(oldKey)).toBe(false);

  const manifest = await worker.fetch(
    new Request(
      published.url
        .replace("/p/", "/api/artifacts/")
        .replace(`/${published.id}/`, `/${published.id}/manifest/`),
    ),
    env as never,
  );

  const publicManifest = await manifest.text();
  expect(manifest.status).toBe(200);
  expect(publicManifest).not.toContain("objectKey");
  expect(publicManifest).toContain("pictures/new.png");
});

describe("document frames", () => {
  const frameHtmlFor = async (contents: string): Promise<string> => {
    const env = createEnv();
    const published = await publishFixture(env);

    const updated = await updateFixtureResponse(env, published.id, {
      contents,
      filename: "plan.html",
    });

    expect(updated.status).toBe(200);

    const token = published.url.slice(published.url.lastIndexOf("/") + 1);

    const frame = await worker.fetch(
      new Request(`https://pagebin.test/frame/${published.id}/${token}/v/2`),
      env as never,
    );

    return frame.text();
  };

  test("injects inside an explicit head and keeps its attributes", async () => {
    expect(
      await frameHtmlFor(
        '<!DOCTYPE html>\n<html lang="en">\n<head id="settings" data-theme="dark"><title>t</title></head><body></body></html>',
      ),
    ).toStartWith(
      '<!DOCTYPE html>\n<html lang="en">\n<head id="settings" data-theme="dark"><script data-pagebin="frame">',
    );
    expect(await frameHtmlFor('\uFEFF<html><body class="dark">x</body></html>')).toContain(
      '<html><script data-pagebin="frame">',
    );
    expect(await frameHtmlFor("plain text only")).toEndWith("</script>");
  });

  test("routes every usercontent namespace host away from the main site", async () => {
    const env = usercontentEnv();
    const published = await publishFixture(env);
    const origin = new URL(await usercontentOriginFor(published.id));
    const framePathname = `/frame/${published.id}/${tokenOf(published.url)}/v/1`;

    for (const host of [
      `child.${origin.hostname}`,
      `${origin.hostname}.`,
      "usercontent.test",
      "usercontent.test.",
    ]) {
      for (const path of ["/robots.txt", "/api/artifacts", framePathname]) {
        const response = await worker.fetch(
          new Request(`https://${host}${path}`, {
            headers: { Authorization: "Bearer publish-secret" },
          }),
          env as never,
        );

        expect(response.status).toBe(404);
      }
    }
  });

  test("ignores usercontent templates that would share or capture the viewer origin", async () => {
    for (const template of [
      "https://{label}.usercontent.test@pagebin.test",
      "https://{label}.pagebin.test",
      "https://{label}.usercontent.test/path",
      "https://{label}.usercontent.test.",
    ]) {
      const env = createEnv({
        PAGEBIN_PUBLIC_ORIGIN: "https://pagebin.test",
        PAGEBIN_USERCONTENT_ORIGIN: template,
      });

      const published = await publishFixture(env);

      const viewerHtml = await (
        await worker.fetch(new Request(published.url), env as never)
      ).text();

      expect(viewerHtml).toContain(`src="/frame/${published.id}/`);
      expect(viewerHtml).not.toContain("allow-same-origin");
    }
  });

  const usercontentEnv = (): TestEnv =>
    createEnv({
      PAGEBIN_PUBLIC_ORIGIN: "https://pagebin.test",
      PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.usercontent.test",
    });

  const usercontentOriginFor = async (id: string): Promise<string> =>
    `https://${(await sha256ForTest(`pagebin-usercontent:${id}`)).slice(0, 32)}.usercontent.test`;

  const frameSrc = (html: string): string => {
    const src = /<iframe id="pagebin-frame"[^>]* src="([^"]+)"/.exec(html)?.[1];

    expect(src).toBeDefined();

    return src!.replaceAll("&amp;", "&");
  };

  const tokenOf = (url: string): string => url.slice(url.lastIndexOf("/") + 1);

  test("serves standard documents through an injected frame without changing raw bytes", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const viewer = await worker.fetch(new Request(published.url), env as never);
    const viewerHtml = await viewer.text();
    const src = frameSrc(viewerHtml);

    expect(src).toBe(`/frame/${published.id}/${tokenOf(published.url)}/v/1`);
    expect(viewerHtml).not.toContain("allow-same-origin");
    expect(viewer.headers.get("Content-Security-Policy")).toContain("frame-src 'self';");

    const frame = await worker.fetch(new Request(`https://pagebin.test${src}`), env as never);
    const frameHtml = await frame.text();

    expect(frame.status).toBe(200);
    expect(frame.headers.get("Content-Security-Policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; frame-ancestors 'self'",
    );
    expect(frame.headers.get("Content-Length")).toBeNull();
    expect(frame.headers.get("ETag")).toBeNull();
    expect(frameHtml).toStartWith('<!doctype html><script data-pagebin="frame">');
    expect(frameHtml).toEndWith("<script>globalThis.ok = true</script>");

    const raw = await worker.fetch(
      new Request(published.url.replace("/p/", "/raw/")),
      env as never,
    );

    expect(await raw.text()).toBe("<!doctype html><script>globalThis.ok = true</script>");
  });

  test("gives each artifact its own same-origin frame on the usercontent host", async () => {
    const env = usercontentEnv();
    const published = await publishFixture(env);
    const origin = await usercontentOriginFor(published.id);
    const viewer = await worker.fetch(new Request(published.url), env as never);
    const viewerHtml = await viewer.text();
    const src = frameSrc(viewerHtml);

    expect(src).toBe(`${origin}/frame/${published.id}/${tokenOf(published.url)}/v/1`);
    expect(viewerHtml).toContain('allow="clipboard-write; fullscreen" allowfullscreen');
    expect(viewerHtml).toContain(
      'sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-same-origin"',
    );
    expect(viewer.headers.get("Content-Security-Policy")).toContain(`frame-src 'self' ${origin};`);

    const frame = await worker.fetch(new Request(src), env as never);

    expect(frame.status).toBe(200);
    expect(frame.headers.get("Content-Security-Policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-same-origin; frame-ancestors https://pagebin.test",
    );
    expect(await frame.text()).toContain('<script data-pagebin="frame">');

    const other = await publishFixture(env);

    const borrowedOrigin = await worker.fetch(
      new Request(`${origin}/frame/${other.id}/${tokenOf(other.url)}/v/1`),
      env as never,
    );

    expect(borrowedOrigin.status).toBe(404);

    const serviceWorker = await worker.fetch(
      new Request(src, { headers: { "Service-Worker": "script" } }),
      env as never,
    );

    expect(serviceWorker.status).toBe(404);

    for (const path of [
      `/p/${published.id}/${tokenOf(published.url)}`,
      `/raw/${published.id}/${tokenOf(published.url)}`,
      `/api/artifacts/${published.id}/version/${tokenOf(published.url)}`,
      "/api/artifacts",
      "/",
    ]) {
      const response = await worker.fetch(new Request(`${origin}${path}`), env as never);

      expect(response.status).toBe(404);
    }

    const mainHostFrame = await worker.fetch(
      new Request(`https://pagebin.test${new URL(src).pathname}`),
      env as never,
    );

    expect(mainHostFrame.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
  });

  test("keeps strict documents on the raw route", async () => {
    for (const env of [createEnv(), usercontentEnv()]) {
      const published = await publishFixture(env, { sandbox: "strict" });

      const viewerHtml = await (
        await worker.fetch(new Request(published.url), env as never)
      ).text();

      expect(frameSrc(viewerHtml)).toBe(`/raw/${published.id}/${tokenOf(published.url)}`);

      const frame = await worker.fetch(
        new Request(`https://pagebin.test/frame/${published.id}/${tokenOf(published.url)}/v/1`),
        env as never,
      );

      expect(frame.status).toBe(404);
    }
  });

  test("pins viewer frames to the version shown", async () => {
    const env = createEnv();
    const published = await publishFixture(env);

    const updated = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>second</p>",
      filename: "plan.html",
    });

    expect(updated.status).toBe(200);

    const pinned = await (
      await worker.fetch(new Request(`${published.url}/v/1`), env as never)
    ).text();

    const current = await (await worker.fetch(new Request(published.url), env as never)).text();

    expect(frameSrc(pinned)).toEndWith("/v/1");
    expect(frameSrc(current)).toEndWith("/v/2");
  });

  test("injects every bundle document and serves other bundle files unchanged", async () => {
    const env = createEnv();

    const session = await beginBundle(env, {
      "index.html": '<!doctype html><html lang="en"><a href="page2.html">next</a></html>',
      "page2.html": "<!-- second --><p>two</p>",
      "style.css": "p { color: red }",
    });

    const published = (await (await session.commit()).json()) as { id: string; url: string };
    const token = tokenOf(published.url);

    const src = frameSrc(
      await (await worker.fetch(new Request(published.url), env as never)).text(),
    );

    expect(src).toBe(`/frame/${published.id}/${token}/v/1/index.html`);

    const entry = await (
      await worker.fetch(new Request(`https://pagebin.test${src}`), env as never)
    ).text();

    expect(entry).toStartWith('<!doctype html><html lang="en"><script data-pagebin="frame">');

    const second = await (
      await worker.fetch(
        new Request(`https://pagebin.test${src.replace("index.html", "page2.html")}`),
        env as never,
      )
    ).text();

    expect(second).toStartWith('<!-- second --><script data-pagebin="frame">');

    const style = await worker.fetch(
      new Request(`https://pagebin.test${src.replace("index.html", "style.css")}`),
      env as never,
    );

    expect(await style.text()).toBe("p { color: red }");
    expect(style.headers.get("Content-Length")).toBe("16");

    const bare = await worker.fetch(
      new Request(`https://pagebin.test/frame/${published.id}/${token}/v/1`),
      env as never,
    );

    expect(bare.status).toBe(307);
    expect(new URL(bare.headers.get("Location")!).pathname).toBe(src);
  });

  test("rejects frame paths on the API host and ignores malformed usercontent templates", async () => {
    const env = createEnv({
      PAGEBIN_PUBLIC_ORIGIN: "https://pagebin.test",
      PAGEBIN_USERCONTENT_ORIGIN: "https://usercontent.test/{label}",
    });

    const published = await publishFixture(env);
    const path = `/frame/${published.id}/${tokenOf(published.url)}/v/1`;

    expect(
      (await worker.fetch(new Request(`https://api.page-bin.com${path}`), env as never)).status,
    ).toBe(421);

    const viewerHtml = await (await worker.fetch(new Request(published.url), env as never)).text();

    expect(frameSrc(viewerHtml)).toBe(path);
  });
});

describe("review API", () => {
  test("binds reader routes to the artifact capability and keeps origin roles separate", async () => {
    const env = createEnv({
      PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
      PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.pagebin-usercontent.com",
    });

    const first = await publishFixture(env);
    const second = await publishFixture(env);
    const firstToken = viewerToken(first.url);
    const secondToken = viewerToken(second.url);
    const path = `/api/artifacts/${first.id}/review/${firstToken}`;

    const response = await worker.fetch(new Request(`https://page-bin.com${path}`), env as never);
    const payload = (await response.json()) as { review: ReviewRecord; version: number };

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      review: { schemaVersion: 1, comments: [], decisions: [], updatedAt: null },
      version: 1,
      mode: "owner",
    });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    for (const unauthorizedPath of [
      `/api/artifacts/${first.id}/review/wrong-token`,
      `/api/artifacts/${second.id}/review/${firstToken}`,
      `/api/artifacts/${first.id}/review/${secondToken}`,
    ]) {
      const denied = await worker.fetch(
        new Request(`https://page-bin.com${unauthorizedPath}`),
        env as never,
      );

      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ error: "Artifact not found." });
    }

    expect(
      (await worker.fetch(new Request(`https://api.page-bin.com${path}`), env as never)).status,
    ).toBe(421);

    expect(
      (
        await worker.fetch(
          new Request(`https://anything.pagebin-usercontent.com${path}`),
          env as never,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await worker.fetch(
          new Request(`https://page-bin.com/api/artifacts/${first.id}/review`, {
            headers: { Authorization: "Bearer publish-secret" },
          }),
          env as never,
        )
      ).status,
    ).toBe(421);

    expect(
      (
        await worker.fetch(
          new Request(`https://pagebin.test/api/artifacts/${first.id}/review`),
          env as never,
        )
      ).status,
    ).toBe(401);
  });

  test("toggles reader review routes and UI while retaining publisher review data", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const token = viewerToken(published.url);
    const readerBase = `https://pagebin.test/api/artifacts/${published.id}/review/${token}`;

    const created = await reviewJsonRequest(
      `${readerBase}/comments`,
      "POST",
      {
        anchor: { quote: "shared text", prefix: "", suffix: "", version: 1 },
        body: "Owner-only note",
      },
      env,
    );

    const commentId = ((await created.json()) as { comment: { id: string } }).comment.id;

    const disable = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ review: false }),
      }),
      env as never,
    );

    const disabled = (await disable.json()) as { review: boolean; revision: number };

    expect(disable.status).toBe(200);
    expect(disabled).toMatchObject({ review: false, revision: 2 });

    const contentUpdate = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>updated while review is off</p>",
      filename: "plan.html",
    });

    expect(contentUpdate.status).toBe(200);
    expect(await contentUpdate.json()).toMatchObject({ review: false, revision: 3 });

    const readerResponses = [
      await worker.fetch(new Request(readerBase), env as never),
      await reviewJsonRequest(
        `${readerBase}/comments`,
        "POST",
        {
          anchor: { quote: "other", prefix: "", suffix: "", version: 1 },
          body: "Hidden",
        },
        env,
      ),
      await reviewJsonRequest(
        `${readerBase}/comments/${commentId}`,
        "PATCH",
        { body: "Hidden edit" },
        env,
      ),
      await worker.fetch(
        new Request(`${readerBase}/comments/${commentId}`, { method: "DELETE" }),
        env as never,
      ),
      await reviewJsonRequest(
        `${readerBase}/decisions/theme`,
        "PUT",
        {
          id: "theme",
          question: "Theme?",
          controls: [{ name: "theme", type: "select", default: "light" }],
          values: { theme: "dark" },
          interacted: true,
          answeredVersion: 1,
          clientSeq: { page: "off-page", n: 1 },
        },
        env,
      ),
    ];

    for (const response of readerResponses) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Artifact not found." });
    }

    expect((await publisherReview(env, published.id)).review.comments).toHaveLength(1);

    const resolved = await reviewJsonRequest(
      `https://pagebin.test/api/artifacts/${published.id}/review/resolve`,
      "POST",
      { commentIds: [commentId] },
      env,
      "application/json",
      { Authorization: "Bearer publish-secret" },
    );

    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      comments: [{ id: commentId, status: "addressed" }],
    });

    for (const url of [published.url, `${published.url}/v/1`]) {
      const html = await (await worker.fetch(new Request(url), env as never)).text();

      expect(html).not.toContain('id="pb-count-btn"');
      expect(html).not.toContain('id="pb-panel"');
      expect(html).not.toContain('id="pb-fab"');
      expect(html).not.toContain('id="pb-review-config"');
      expect(html).not.toContain("formatReviewMarkdown");
    }

    const frame = await worker.fetch(
      new Request(`https://pagebin.test/frame/${published.id}/${token}/v/1`),
      env as never,
    );

    const frameHtml = await frame.text();

    expect(frame.status).toBe(200);
    expect(frameHtml).toContain('window.open(url.href, "_blank", "noopener,noreferrer")');
    expect(frameHtml).not.toContain("pb:selection");
    expect(frameHtml).not.toContain("data-pb-id");
    expect(frameHtml).not.toContain("REVIEW_FRAME_CSS");

    const enable = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ review: true }),
      }),
      env as never,
    );

    const enabled = (await enable.json()) as { review: boolean; revision: number };

    expect(enabled).toMatchObject({ review: true, revision: 4 });
    const restored = await worker.fetch(new Request(readerBase), env as never);

    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      review: { comments: [{ id: commentId, body: "Owner-only note", status: "addressed" }] },
    });
  });

  test("creates, edits, reopens, deletes, and validates reader review entries", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const anchor = { quote: "chosen text", prefix: "before ", suffix: " after", version: 1 };

    const created = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor,
        body: "Please explain this.",
      },
      env,
    );

    const createdPayload = (await created.json()) as { comment: { id: string; status: string } };

    expect(created.status).toBe(201);
    expect(createdPayload.comment.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(createdPayload.comment.status).toBe("open");

    const edited = await reviewJsonRequest(
      `${base}/comments/${createdPayload.comment.id}`,
      "PATCH",
      { body: "Please explain this edge case." },
      env,
    );

    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({
      comment: { id: createdPayload.comment.id, body: "Please explain this edge case." },
    });

    const addressedByReader = await reviewJsonRequest(
      `${base}/comments/${createdPayload.comment.id}`,
      "PATCH",
      { status: "addressed" },
      env,
    );

    expect(addressedByReader.status).toBe(400);

    const decision = {
      id: "theme",
      question: "Which theme?",
      controls: [
        {
          name: "theme",
          type: "select",
          default: "system",
          options: [
            { value: "system", label: "System" },
            { value: "dark", label: "Dark" },
          ],
        },
        { name: "theme:note", type: "text", default: null },
      ],
      values: { theme: "dark", "theme:note": "Higher contrast" },
      interacted: true,
      answeredVersion: 1,
    };

    const putDecision = await reviewJsonRequest(`${base}/decisions/theme`, "PUT", decision, env);

    expect(putDecision.status).toBe(200);
    expect(await putDecision.json()).toMatchObject({
      decision: { id: "theme", values: { theme: "dark" }, answeredVersion: 1 },
    });

    const badVersion = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor: { ...anchor, version: 99 },
        body: "No such version",
      },
      env,
    );

    expect(badVersion.status).toBe(400);

    for (const oversized of [
      { anchor, body: "b".repeat(REVIEW_LIMITS.commentBody + 1) },
      {
        anchor: { ...anchor, quote: "q".repeat(REVIEW_LIMITS.quote + 1) },
        body: "body",
      },
      {
        anchor: { ...anchor, prefix: "p".repeat(REVIEW_LIMITS.anchorContext + 1) },
        body: "body",
      },
      {
        anchor: { ...anchor, suffix: "s".repeat(REVIEW_LIMITS.anchorContext + 1) },
        body: "body",
      },
    ]) {
      expect((await reviewJsonRequest(`${base}/comments`, "POST", oversized, env)).status).toBe(
        400,
      );
    }

    const unknownControl = await reviewJsonRequest(
      `${base}/decisions/theme`,
      "PUT",
      {
        ...decision,
        controls: [{ name: "theme", type: "button", default: null }],
        values: { theme: null },
      },
      env,
    );

    expect(unknownControl.status).toBe(400);

    const wrongName = await reviewJsonRequest(
      `${base}/decisions/theme`,
      "PUT",
      {
        ...decision,
        controls: [{ name: "another", type: "text", default: null }],
        values: { another: null },
      },
      env,
    );

    expect(wrongName.status).toBe(400);

    const missingValue = await reviewJsonRequest(
      `${base}/decisions/theme`,
      "PUT",
      { ...decision, values: { theme: "dark" } },
      env,
    );

    expect(missingValue.status).toBe(400);

    const oversizedDecision = await reviewJsonRequest(
      `${base}/decisions/theme`,
      "PUT",
      {
        ...decision,
        question: "q".repeat(REVIEW_LIMITS.decisionBytes),
      },
      env,
    );

    expect(oversizedDecision.status).toBe(413);

    const missingLength = await worker.fetch(
      new Request(`${base}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ anchor, body: "missing length" }),
      }),
      env as never,
    );

    expect(missingLength.status).toBe(413);

    const wrongContentType = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      { anchor, body: "wrong type" },
      env,
      "text/plain",
    );

    expect(wrongContentType.status).toBe(400);

    const removed = await worker.fetch(
      new Request(`${base}/comments/${createdPayload.comment.id}`, { method: "DELETE" }),
      env as never,
    );

    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ deleted: true, rev: expect.any(Number) });
  });

  test("ignores a decision write older than the same page's last write", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const answer = (theme: string, page: string, n: number): ReviewRequestPayload => ({
      id: "theme",
      question: "Which theme?",
      controls: [{ name: "theme", type: "select", default: "light" }],
      values: { theme },
      interacted: true,
      answeredVersion: 1,
      clientSeq: { page, n },
    });

    const put = (payload: ReviewRequestPayload): Promise<Response> =>
      reviewJsonRequest(`${base}/decisions/theme`, "PUT", payload, env);

    const storedTheme = async (): Promise<string> => {
      const response = await worker.fetch(new Request(base), env as never);

      const payload = (await response.json()) as {
        review: { decisions: { values: { theme: string } }[] };
      };

      return payload.review.decisions[0]!.values.theme;
    };

    const newest = await put(answer("light", "page-one", 2));

    expect(newest.status).toBe(200);
    expect(JSON.stringify(await newest.json())).not.toContain("lastWrite");

    const stale = await put(answer("dark", "page-one", 1));

    expect(stale.status).toBe(200);
    const stalePayload = await stale.json();

    expect(stalePayload).toMatchObject({ decision: { values: { theme: "light" } } });
    expect(JSON.stringify(stalePayload)).not.toContain("lastWrite");
    expect(await storedTheme()).toBe("light");

    expect((await put(answer("dark", "page-two", 1))).status).toBe(200);
    expect(await storedTheme()).toBe("dark");

    expect((await put(answer("light", "page-one", 1))).status).toBe(200);
    expect(await storedTheme()).toBe("light");

    const viewerResponse = await worker.fetch(new Request(base), env as never);
    const publisherResponse = await publisherReview(env, published.id);

    expect(JSON.stringify(await viewerResponse.json())).not.toContain("lastWrite");
    expect(JSON.stringify(publisherResponse)).not.toContain("lastWrite");

    for (const clientSeq of [{ page: "page-one", n: 0 }, { page: "bad page", n: 1 }, { n: 3 }]) {
      expect((await put({ ...(answer("dark", "x", 1) as object), clientSeq })).status).toBe(400);
    }
  });

  test("resolves comments atomically and retries review CAS conflicts", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { title: "Review plan" } });
    const token = viewerToken(published.url);
    const readerBase = `https://pagebin.test/api/artifacts/${published.id}/review/${token}`;
    const ids: string[] = [];

    for (const quote of ["first", "second"]) {
      const response = await reviewJsonRequest(
        `${readerBase}/comments`,
        "POST",
        {
          anchor: { quote, prefix: "", suffix: "", version: 1 },
          body: `Comment on ${quote}`,
        },
        env,
      );

      ids.push(((await response.json()) as { comment: { id: string } }).comment.id);
    }

    env.ARTIFACTS.invalidateNextConditionalPut = true;

    const retried = await reviewJsonRequest(
      `${readerBase}/comments/${ids[0]}`,
      "PATCH",
      { body: "Updated after one conflict" },
      env,
    );

    expect(retried.status).toBe(200);

    env.ARTIFACTS.invalidateConditionalPuts = 4;

    const conflicted = await reviewJsonRequest(
      `${readerBase}/comments/${ids[0]}`,
      "PATCH",
      { body: "Never committed" },
      env,
    );

    expect(conflicted.status).toBe(409);

    const resolveUrl = `https://pagebin.test/api/artifacts/${published.id}/review/resolve`;

    const missing = await reviewJsonRequest(
      resolveUrl,
      "POST",
      { commentIds: [ids[0], "unknown-comment"] },
      env,
      "application/json",
      { Authorization: "Bearer publish-secret" },
    );

    expect(missing.status).toBe(404);
    expect((await missing.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining("unknown-comment"),
    });

    const beforeResolve = await publisherReview(env, published.id);
    expect(beforeResolve.review.comments.every((comment) => comment.status === "open")).toBe(true);

    const resolved = await reviewJsonRequest(
      resolveUrl,
      "POST",
      { commentIds: ids },
      env,
      "application/json",
      { Authorization: "Bearer publish-secret" },
    );

    expect(resolved.status).toBe(200);
    expect(
      ((await resolved.json()) as { comments: Array<{ status: string; addressedAt?: string }> })
        .comments,
    ).toEqual([
      expect.objectContaining({ status: "addressed", addressedAt: expect.any(String) }),
      expect.objectContaining({ status: "addressed", addressedAt: expect.any(String) }),
    ]);

    const reopened = await reviewJsonRequest(
      resolveUrl,
      "POST",
      { commentIds: [ids[0]], status: "open" },
      env,
      "application/json",
      { Authorization: "Bearer publish-secret" },
    );

    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toMatchObject({
      comments: [{ id: ids[0], status: "open" }],
    });

    const publisher = await publisherReview(env, published.id);
    expect(publisher).toMatchObject({
      id: published.id,
      version: 1,
      title: "Review plan",
      filename: "plan.html",
    });
    expect(publisher.review.comments[0]?.body).toBe("Updated after one conflict");
  });

  test("reads legacy review envelopes and rewrites them as plain records", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const now = new Date().toISOString();

    const review: ReviewRecord = {
      schemaVersion: 1,
      comments: [
        {
          id: "legacy-comment",
          anchor: { quote: "old shape", prefix: "", suffix: "", version: 1 },
          body: "Stored in an envelope",
          status: "open",
          createdAt: now,
          updatedAt: now,
        },
      ],
      decisions: [],
      updatedAt: now,
    };

    await env.ARTIFACTS.put(reviewKey, JSON.stringify({ binding: "legacy-token-hash", review }));

    const read = await worker.fetch(new Request(base), env as never);

    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      review: { comments: [{ id: "legacy-comment", body: "Stored in an envelope" }] },
    });

    const updated = await reviewJsonRequest(
      `${base}/comments/legacy-comment`,
      "PATCH",
      { body: "Rewritten without an envelope" },
      env,
    );

    expect(updated.status).toBe(200);

    const stored = JSON.parse(
      (await (await env.ARTIFACTS.get(reviewKey))?.text()) ?? "null",
    ) as Record<string, unknown> | null;

    expect(stored).toMatchObject({
      schemaVersion: 1,
      comments: [{ id: "legacy-comment", body: "Rewritten without an envelope" }],
    });
    expect(stored && Object.hasOwn(stored, "binding")).toBe(false);
    expect(stored && Object.hasOwn(stored, "review")).toBe(false);
  });

  test("enforces comment count and total review size limits", async () => {
    const countEnv = createEnv();
    const countArtifact = await publishFixture(countEnv);
    const now = new Date().toISOString();

    const comments = Array.from({ length: REVIEW_LIMITS.comments }, (_, index) => ({
      id: `comment-${index}`,
      anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
      body: "body",
      status: "open" as const,
      createdAt: now,
      updatedAt: now,
    }));

    await countEnv.ARTIFACTS.put(
      `artifacts/${countArtifact.id}/review.json`,
      JSON.stringify({ schemaVersion: 1, comments, decisions: [], updatedAt: now }),
    );

    const countResponse = await reviewJsonRequest(
      `https://pagebin.test/api/artifacts/${countArtifact.id}/review/${viewerToken(countArtifact.url)}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "one too many",
      },
      countEnv,
    );

    expect(countResponse.status).toBe(413);

    const decisions = Array.from({ length: REVIEW_LIMITS.decisions }, (_, index) => ({
      id: `decision-${index}`,
      question: "Question?",
      controls: [{ name: `decision-${index}`, type: "text" as const, default: null }],
      values: { [`decision-${index}`]: null },
      interacted: false,
      answeredVersion: 1,
      updatedAt: now,
    }));

    await countEnv.ARTIFACTS.put(
      `artifacts/${countArtifact.id}/review.json`,
      JSON.stringify({ schemaVersion: 1, comments: [], decisions, updatedAt: now }),
    );

    const decisionCountResponse = await reviewJsonRequest(
      `https://pagebin.test/api/artifacts/${countArtifact.id}/review/${viewerToken(countArtifact.url)}/decisions/extra`,
      "PUT",
      {
        id: "extra",
        question: "One too many?",
        controls: [{ name: "extra", type: "text", default: null }],
        values: { extra: null },
        interacted: false,
        answeredVersion: 1,
      },
      countEnv,
    );

    expect(decisionCountResponse.status).toBe(413);

    const sizeEnv = createEnv();
    const sizeArtifact = await publishFixture(sizeEnv);

    let saturated: ReviewRecord = {
      schemaVersion: 1,
      comments: [],
      decisions: [],
      updatedAt: now,
    };

    for (let index = 0; index < REVIEW_LIMITS.comments; index += 1) {
      const candidate: ReviewRecord = {
        ...saturated,
        comments: [
          ...saturated.comments,
          {
            id: `large-${index}`,
            anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
            body: "x".repeat(REVIEW_LIMITS.commentBody),
            status: "open",
            createdAt: now,
            updatedAt: now,
          },
        ],
      };

      if (
        new TextEncoder().encode(JSON.stringify(candidate)).byteLength > REVIEW_LIMITS.recordBytes
      ) {
        break;
      }

      saturated = candidate;
    }

    expect(saturated.comments.length).toBeGreaterThan(1);
    await sizeEnv.ARTIFACTS.put(
      `artifacts/${sizeArtifact.id}/review.json`,
      JSON.stringify(saturated),
    );

    const sizeResponse = await reviewJsonRequest(
      `https://pagebin.test/api/artifacts/${sizeArtifact.id}/review/${viewerToken(sizeArtifact.url)}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "x".repeat(REVIEW_LIMITS.commentBody),
      },
      sizeEnv,
    );

    expect(sizeResponse.status).toBe(413);
  });

  test("keeps a review when a concurrent TTL extension wins the expiry sweep", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "Keep after extension",
      },
      env,
    );

    const originalDateNow = Date.now;
    const beforeExpiry = originalDateNow();
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const metadataObject = await env.ARTIFACTS.get(metadataKey);
    const metadata = JSON.parse((await metadataObject?.text()) ?? "{}");
    metadata.expiresAt = new Date(beforeExpiry + 1000).toISOString();
    await env.ARTIFACTS.put(metadataKey, JSON.stringify(metadata));

    const extensionPause = pauseBeforeMetadataPut(env.ARTIFACTS);
    let releaseSweepRead = (): void => {};

    try {
      Date.now = () => beforeExpiry;

      const extension = worker.fetch(
        new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
          method: "PATCH",
          headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
          body: JSON.stringify({ ttlSeconds: null }),
        }),
        env as never,
      );

      await extensionPause.started;
      Date.now = () => beforeExpiry + 2000;

      env.ARTIFACTS.reviewObjectsFirstOnNextList = true;
      const sweepReadPause = pauseMetadataGetAfterRead(env.ARTIFACTS);
      releaseSweepRead = sweepReadPause.release;

      const sweep = worker.scheduled(
        {} as ScheduledController,
        env as never,
        {} as ExecutionContext,
      );

      await sweepReadPause.started;
      extensionPause.release();
      expect((await extension).status).toBe(200);
      sweepReadPause.release();
      await sweep;
    } finally {
      extensionPause.release();
      releaseSweepRead();
      Date.now = originalDateNow;
    }

    expect(await env.ARTIFACTS.get(reviewKey)).not.toBeNull();
    expect((await publisherReview(env, published.id)).review.comments[0]?.body).toBe(
      "Keep after extension",
    );
  });

  test("keeps reviews across reissue and sweep, then removes them on delete and expiry", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "Persist me",
      },
      env,
    );

    const reissue = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(reissue.status).toBe(200);
    const reissued = (await reissue.json()) as { url: string };

    expect((await worker.fetch(new Request(base), env as never)).status).toBe(404);

    const reissuedReview = await worker.fetch(
      new Request(
        `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(reissued.url)}`,
      ),
      env as never,
    );

    expect(reissuedReview.status).toBe(200);
    expect((await reissuedReview.json()) as { review: ReviewRecord }).toMatchObject({
      review: { comments: [{ body: "Persist me" }] },
    });
    expect((await publisherReview(env, published.id)).review.comments).toHaveLength(1);

    const reviewObject = env.ARTIFACTS.objects.get(reviewKey);

    if (reviewObject) reviewObject.uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(reviewKey)).not.toBeNull();

    const retiredReviewKey = "artifacts/retiredreview123/review.json";

    await env.ARTIFACTS.put(
      retiredReviewKey,
      JSON.stringify({ schemaVersion: 1, comments: [], decisions: [], updatedAt: null }),
    );
    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(retiredReviewKey)).toBeNull();

    const deleted = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(deleted.status).toBe(200);
    expect(await env.ARTIFACTS.get(reviewKey)).toBeNull();

    const expiring = await publishFixture(env);
    const expiringKey = `artifacts/${expiring.id}/review.json`;
    const expiringBase = `https://pagebin.test/api/artifacts/${expiring.id}/review/${viewerToken(expiring.url)}`;

    await reviewJsonRequest(
      `${expiringBase}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "Expire me",
      },
      env,
    );

    const metadataKey = `artifacts/${expiring.id}/metadata.json`;
    const metadataObject = await env.ARTIFACTS.get(metadataKey);
    const metadata = JSON.parse((await metadataObject?.text()) ?? "{}");
    metadata.expiresAt = "2020-01-01T00:00:00.000Z";
    await env.ARTIFACTS.put(metadataKey, JSON.stringify(metadata));

    const expiredViewer = await worker.fetch(new Request(expiringBase), env as never);
    expect(expiredViewer.status).toBe(404);
    expect(await expiredViewer.json()).toEqual({ error: "Artifact not found." });

    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    expect(await env.ARTIFACTS.get(expiringKey)).toBeNull();
  });

  test("does not recreate a review when a comment CAS retries after deletion", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments`,
          "POST",
          {
            anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
            body: "Existing comment",
          },
          env,
        )
      ).status,
    ).toBe(201);

    const pause = pauseBeforeReviewPut(env.ARTIFACTS);

    const pending = reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "Late comment",
      },
      env,
    );

    await pause.started;

    try {
      const deleted = await worker.fetch(
        new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
          method: "DELETE",
          headers: { Authorization: "Bearer publish-secret" },
        }),
        env as never,
      );

      expect(deleted.status).toBe(200);
    } finally {
      pause.release();
    }

    expect((await pending).status).toBe(404);
    expect(await env.ARTIFACTS.get(reviewKey)).toBeNull();
  });

  test("removes a successful late review write after expiry cleanup", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const pause = pauseBeforeReviewPut(env.ARTIFACTS);

    const pending = reviewJsonRequest(
      `${base}/comments`,
      "POST",
      {
        anchor: { quote: "quote", prefix: "", suffix: "", version: 1 },
        body: "Late comment",
      },
      env,
    );

    await pause.started;

    try {
      const object = await env.ARTIFACTS.get(metadataKey);
      const metadata = JSON.parse((await object?.text()) ?? "{}");
      metadata.expiresAt = "2020-01-01T00:00:00.000Z";
      await env.ARTIFACTS.put(metadataKey, JSON.stringify(metadata));
      await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);
    } finally {
      pause.release();
    }

    expect((await pending).status).toBe(404);
    expect(await env.ARTIFACTS.get(metadataKey)).toBeNull();
    expect(await env.ARTIFACTS.get(reviewKey)).toBeNull();
  });

  test("keeps the review when a write lands on an expired artifact that is later extended", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const reviewKey = `artifacts/${published.id}/review.json`;
    const metadataKey = `artifacts/${published.id}/metadata.json`;
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const saved = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      { anchor: { quote: "quote", prefix: "", suffix: "", version: 1 }, body: "Earlier comment" },
      env,
    );

    expect(saved.status).toBe(201);

    const pause = pauseBeforeReviewPut(env.ARTIFACTS);

    const pending = reviewJsonRequest(
      `${base}/comments`,
      "POST",
      { anchor: { quote: "quote", prefix: "", suffix: "", version: 1 }, body: "Late comment" },
      env,
    );

    await pause.started;

    const expired = JSON.parse((await (await env.ARTIFACTS.get(metadataKey))?.text()) ?? "{}");

    expired.expiresAt = "2020-01-01T00:00:00.000Z";
    await env.ARTIFACTS.put(metadataKey, JSON.stringify(expired));
    pause.release();

    expect((await pending).status).toBe(404);

    const extended = JSON.parse((await (await env.ARTIFACTS.get(metadataKey))?.text()) ?? "{}");

    extended.expiresAt = null;
    await env.ARTIFACTS.put(metadataKey, JSON.stringify(extended));

    const review = JSON.parse((await (await env.ARTIFACTS.get(reviewKey))?.text()) ?? "{}");

    expect(review.comments.map((comment: { body: string }) => comment.body)).toContain(
      "Earlier comment",
    );
  });
});

describe("review modes", () => {
  test("publishes shared review and rejects it outside the standard sandbox", async () => {
    const env = createEnv();
    const shared = await publishFixture(env, { reviewMode: "shared" });

    expect(shared).toMatchObject({ review: true, reviewMode: "shared" });
    expect(await readMetadataFixture(env, shared.id)).toMatchObject({ reviewMode: "shared" });

    const owner = await publishFixture(env);

    expect(owner).toMatchObject({ reviewMode: "owner" });

    const strict = await publishFixtureResponse(env, { sandbox: "strict", reviewMode: "shared" });

    expect(strict.status).toBe(400);
    expect(await strict.json()).toEqual({
      error: "Shared review mode requires the standard sandbox.",
    });

    expect(
      (
        await publishFixtureResponse(env, {
          sandbox: "strict",
          review: false,
          reviewMode: "shared",
        })
      ).status,
    ).toBe(201);

    const strictOwner = await publishFixture(env, { sandbox: "strict" });

    const strictPatch = await patchArtifact(env, strictOwner.id, { reviewMode: "shared" });

    expect(strictPatch.status).toBe(400);
    expect((await patchArtifact(env, owner.id, { reviewMode: "both" })).status).toBe(400);
    expect((await patchArtifact(env, owner.id, { reissue: "yes" })).status).toBe(400);

    const detail = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${shared.id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(await detail.json()).toMatchObject({ review: true, reviewMode: "shared" });
  });

  test("keeps the mode across review toggles and requires a reissue to leave shared mode", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });

    expect(await (await patchArtifact(env, published.id, { review: false })).json()).toMatchObject({
      review: false,
      reviewMode: "shared",
    });
    expect(await (await patchArtifact(env, published.id, { review: true })).json()).toMatchObject({
      review: true,
      reviewMode: "shared",
    });

    const refused = await patchArtifact(env, published.id, { reviewMode: "owner" });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error:
        "Switching a shared artifact back to owner mode requires reissuing its viewer link (--reissue).",
    });
    expect(
      (await patchArtifact(env, published.id, { reviewMode: "owner", reissue: false })).status,
    ).toBe(409);

    const reviewOff = await patchArtifact(env, published.id, { review: false });

    expect(reviewOff.status).toBe(200);
    expect(
      (await patchArtifact(env, published.id, { review: true, reviewMode: "owner" })).status,
    ).toBe(409);

    const before = await readMetadataFixture(env, published.id);
    const switched = await patchArtifact(env, published.id, { reviewMode: "owner", reissue: true });
    const switchedPayload = (await switched.json()) as { reviewMode: string; url: string };
    const after = await readMetadataFixture(env, published.id);

    expect(switched.status).toBe(200);
    expect(switchedPayload.reviewMode).toBe("owner");
    expect(switchedPayload.url).toMatch(new RegExp(`/p/${published.id}/[A-Za-z0-9_-]+$`));
    expect(switchedPayload.url).not.toBe(published.url);
    expect(after.revision).toBe(before.revision + 1);
    expect((await worker.fetch(new Request(published.url), env as never)).status).toBe(404);
    expect((await worker.fetch(new Request(switchedPayload.url), env as never)).status).toBe(200);

    const toShared = await patchArtifact(env, published.id, { reviewMode: "shared" });

    expect(toShared.status).toBe(200);
    expect(await toShared.json()).not.toHaveProperty("url");

    const contentRefused = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><p>new</p>", filename: "plan.html" },
      { reviewMode: "owner" },
    );

    expect(contentRefused.status).toBe(409);

    const contentSwitched = await updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><p>new</p>", filename: "plan.html" },
      { reviewMode: "owner", reissue: "true" },
    );

    const contentPayload = (await contentSwitched.json()) as {
      reviewMode: string;
      url: string;
      version: number;
    };

    expect(contentSwitched.status).toBe(200);
    expect(contentPayload).toMatchObject({ reviewMode: "owner", version: 2 });
    expect((await worker.fetch(new Request(switchedPayload.url), env as never)).status).toBe(404);
    expect((await worker.fetch(new Request(contentPayload.url), env as never)).status).toBe(200);

    const plainUpdate = await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>newer</p>",
      filename: "plan.html",
    });

    expect(await plainUpdate.json()).not.toHaveProperty("url");
  });

  test("validates shared mode and the reissue guardrail for staged uploads", async () => {
    const env = createEnv();

    const pdf = await uploadRequest(env, "/api/uploads", {
      reviewMode: "shared",
      entrypoint: "paper.pdf",
      filename: "paper.pdf",
      files: [{ path: "paper.pdf", size: 4, sha256: "a".repeat(64) }],
    });

    expect(pdf.status).toBe(400);
    expect(await pdf.json()).toEqual({
      error: "Shared review mode is only supported for HTML/Markdown documents.",
    });

    const pdfReviewOff = await uploadRequest(env, "/api/uploads", {
      review: false,
      reviewMode: "shared",
      entrypoint: "paper.pdf",
      filename: "paper.pdf",
      files: [{ path: "paper.pdf", size: 4, sha256: "a".repeat(64) }],
    });

    expect(pdfReviewOff.status).toBe(201);

    const strict = await uploadRequest(env, "/api/uploads", {
      sandbox: "strict",
      reviewMode: "shared",
      entrypoint: "index.html",
      filename: "index.html",
      files: [{ path: "index.html", size: 4, sha256: "a".repeat(64) }],
    });

    expect(strict.status).toBe(400);

    const first = await beginBundle(env, { "index.html": "<p>one</p>" }, undefined, undefined, {
      reviewMode: "shared",
    });

    const created = (await (await first.commit()).json()) as {
      id: string;
      url: string;
      reviewMode: string;
    };

    expect(created.reviewMode).toBe("shared");

    const refused = await uploadRequest(env, "/api/uploads", {
      id: created.id,
      reviewMode: "owner",
      entrypoint: "index.html",
      filename: "index.html",
      files: [{ path: "index.html", size: 4, sha256: "a".repeat(64) }],
    });

    expect(refused.status).toBe(409);

    const switching = await beginBundle(
      env,
      { "index.html": "<p>two</p>" },
      created.id,
      undefined,
      {
        reviewMode: "owner",
        reissue: true,
      },
    );

    const switched = (await (await switching.commit()).json()) as {
      url: string;
      rawUrl: string;
      reviewMode: string;
      version: number;
    };

    expect(switched).toMatchObject({ reviewMode: "owner", version: 2 });
    expect(switched.url).not.toBe(created.url);
    expect(switched.rawUrl).toContain(`/raw/${created.id}/`);
    expect((await worker.fetch(new Request(created.url), env as never)).status).toBe(404);
    expect((await worker.fetch(new Request(switched.url), env as never)).status).toBe(200);
  });

  test("shows and switches review modes from the dashboard without reading reviews", async () => {
    const env = createEnv();
    const shared = await publishFixture(env, { reviewMode: "shared" });
    const owner = await publishFixture(env, { review: false });
    await readDashboardEntries(env);
    let reviewReads = 0;
    const originalGet = env.ARTIFACTS.get.bind(env.ARTIFACTS);

    env.ARTIFACTS.get = async (key, options) => {
      if (key.endsWith("/review.json")) reviewReads += 1;

      return originalGet(key, options);
    };

    await reviewJsonRequest(
      `https://pagebin.test/api/artifacts/${shared.id}/review/${viewerToken(shared.url)}/comments`,
      "POST",
      { anchor: null, body: "Keep", authorName: "Sarah" },
      env,
      "application/json",
      { "X-PageBin-Author-Key": SARAH_KEY },
    );

    reviewReads = 0;

    const list = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts"),
      env as never,
    );

    const items = ((await list.json()) as { artifacts: Array<Record<string, unknown>> }).artifacts;

    expect(reviewReads).toBe(0);
    expect(items.find((item) => item.id === shared.id)).toMatchObject({
      review: true,
      reviewMode: "shared",
      openCommentCount: 1,
    });
    expect(items.find((item) => item.id === owner.id)).toMatchObject({
      review: false,
      reviewMode: "owner",
    });

    const dashboardPatch = (body: Record<string, ReviewRequestPayload>, mutation = true) =>
      worker.fetch(
        new Request(`http://localhost/api/dashboard/artifacts/${shared.id}/review`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            ...(mutation ? { "X-PageBin-Dashboard": "1" } : {}),
          },
          body: JSON.stringify(body),
        }),
        env as never,
      );

    expect((await dashboardPatch({ reviewMode: "owner", reissue: true }, false)).status).toBe(403);
    expect((await dashboardPatch({ ttlSeconds: 60 })).status).toBe(400);
    expect((await dashboardPatch({ reviewMode: "owner" })).status).toBe(409);

    const switched = await dashboardPatch({ reviewMode: "owner", reissue: true });
    const payload = (await switched.json()) as { reviewMode: string; url: string };

    expect(switched.status).toBe(200);
    expect(payload.reviewMode).toBe("owner");
    expect((await worker.fetch(new Request(payload.url), env as never)).status).toBe(200);
    expect((await worker.fetch(new Request(shared.url), env as never)).status).toBe(404);

    const off = await dashboardPatch({ review: false });

    expect(await off.json()).toMatchObject({ review: false, reviewMode: "owner" });

    const html = await (await worker.fetch(new Request("http://localhost/"), env as never)).text();

    expect(html).toContain("Shared comments");
    expect(html).toContain("/review'");
  });

  test("passes the review mode to the viewer config and frame script", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const token = viewerToken(published.url);
    const html = await (await worker.fetch(new Request(published.url), env as never)).text();

    expect(html).toContain('"mode":"shared"');

    const frame = await worker.fetch(
      new Request(`https://pagebin.test/frame/${published.id}/${token}/v/1`),
      env as never,
    );

    expect(await frame.text()).toContain('const REVIEW_MODE = "shared";');
  });
});

describe("shared review API", () => {
  test("polls with ETags that change with the review, version, and mode", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const empty = await worker.fetch(new Request(base), env as never);
    const emptyTag = empty.headers.get("ETag");

    expect(empty.status).toBe(200);
    expect(emptyTag).toBe('"empty.v1.shared"');
    expect(await empty.json()).toEqual({
      review: { schemaVersion: 1, comments: [], decisions: [], updatedAt: null },
      version: 1,
      mode: "shared",
    });

    const notModified = await worker.fetch(
      new Request(base, { headers: { "If-None-Match": emptyTag! } }),
      env as never,
    );

    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(emptyTag);
    expect(notModified.headers.get("Cache-Control")).toContain("no-store");
    expect(await notModified.text()).toBe("");

    await createShared(base, env, SARAH_KEY, "Sarah", { anchor: null, body: "General" });

    const changed = await worker.fetch(
      new Request(base, { headers: { "If-None-Match": `W/${emptyTag}` } }),
      env as never,
    );

    const changedTag = changed.headers.get("ETag")!;

    expect(changed.status).toBe(200);
    expect(changedTag).not.toBe(emptyTag);
    expect(changedTag).toEndWith('.v1.shared"');
    expect(
      (
        await worker.fetch(
          new Request(base, { headers: { "If-None-Match": `"other", ${changedTag}` } }),
          env as never,
        )
      ).status,
    ).toBe(304);

    await updateFixtureResponse(env, published.id, {
      contents: "<!doctype html><p>v2</p>",
      filename: "plan.html",
    });

    const afterUpdate = await worker.fetch(
      new Request(base, { headers: { "If-None-Match": changedTag } }),
      env as never,
    );

    expect(afterUpdate.status).toBe(200);
    expect(afterUpdate.headers.get("ETag")).toEndWith('.v2.shared"');
  });

  test("requires named, keyed reviewers and enforces item ownership", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const anchor = { quote: "chosen", prefix: "", suffix: "", version: 1, hash: "#intro" };
    const revs: number[] = [];

    for (const [body, headers] of [
      [{ anchor, body: "no name" }, { "X-PageBin-Author-Key": SARAH_KEY }],
      [{ anchor, body: "no key", authorName: "Sarah" }, {}],
      [{ anchor, body: "short key", authorName: "Sarah" }, { "X-PageBin-Author-Key": "short" }],
      [{ anchor, body: "newline", authorName: "Sa\nrah" }, { "X-PageBin-Author-Key": SARAH_KEY }],
      [{ anchor, body: "blank", authorName: "   " }, { "X-PageBin-Author-Key": SARAH_KEY }],
      [
        { anchor, body: "long", authorName: "x".repeat(REVIEW_LIMITS.authorName + 1) },
        { "X-PageBin-Author-Key": SARAH_KEY },
      ],
      [
        { anchor: { ...anchor, hash: "h".repeat(REVIEW_LIMITS.anchorHash + 1) }, body: "hash" },
        { "X-PageBin-Author-Key": SARAH_KEY },
      ],
      [
        { anchor: null, body: "bad version", authorName: "Sarah", version: 7 },
        { "X-PageBin-Author-Key": SARAH_KEY },
      ],
    ] as const) {
      const response = await reviewJsonRequest(`${base}/comments`, "POST", body, env, undefined, {
        ...headers,
      });

      expect(response.status).toBe(400);
    }

    const created = await createShared(base, env, SARAH_KEY, " Sarah ", {
      anchor,
      body: "Explain this.",
    });

    revs.push(created.rev);

    const comment = created.comment;
    const sarahHash = await sha256ForTest(SARAH_KEY);

    expect(comment).toMatchObject({
      anchor,
      author: { kind: "reviewer", id: `r_${sarahHash.slice(0, 12)}`, name: "Sarah" },
      status: "open",
    });
    expect(JSON.stringify(created)).not.toContain(sarahHash);

    const stored = await readReviewFixture(env, published.id);

    expect(stored.comments[0]?.authorKeyHash).toBe(sarahHash);

    const general = await createShared(base, env, LEE_KEY, "Lee", {
      anchor: null,
      body: "Overall",
    });

    revs.push(general.rev);
    expect(general.comment).toMatchObject({ anchor: null, version: 1 });

    const edit = (key: string | null, payload: Record<string, ReviewRequestPayload>) =>
      reviewJsonRequest(
        `${base}/comments/${comment.id}`,
        "PATCH",
        payload,
        env,
        undefined,
        key ? { "X-PageBin-Author-Key": key } : {},
      );

    expect((await edit(LEE_KEY, { body: "hijack" })).status).toBe(403);
    expect((await edit(null, { body: "hijack" })).status).toBe(403);

    const edited = await edit(SARAH_KEY, { body: "Explain this edge case." });
    const editedPayload = (await edited.json()) as { comment: { body: string }; rev: number };

    expect(edited.status).toBe(200);
    expect(editedPayload.comment.body).toBe("Explain this edge case.");
    revs.push(editedPayload.rev);

    const reply = await reviewJsonRequest(
      `${base}/comments/${comment.id}/replies`,
      "POST",
      { body: "Agreed", authorName: "Lee" },
      env,
      undefined,
      { "X-PageBin-Author-Key": LEE_KEY },
    );

    const replyPayload = (await reply.json()) as {
      reply: { id: string; author: { name: string } };
      comment: { replies: unknown[] };
      rev: number;
    };

    expect(reply.status).toBe(201);
    expect(replyPayload.reply.author.name).toBe("Lee");
    expect(replyPayload.comment.replies).toHaveLength(1);
    expect(JSON.stringify(replyPayload)).not.toContain("authorKeyHash");
    revs.push(replyPayload.rev);

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/${comment.id}/replies`,
          "POST",
          { body: "anon" },
          env,
        )
      ).status,
    ).toBe(400);

    const replyUrl = `${base}/comments/${comment.id}/replies/${replyPayload.reply.id}`;

    expect(
      (
        await reviewJsonRequest(replyUrl, "PATCH", { body: "edited by Sarah" }, env, undefined, {
          "X-PageBin-Author-Key": SARAH_KEY,
        })
      ).status,
    ).toBe(403);

    const replyEdit = await reviewJsonRequest(
      replyUrl,
      "PATCH",
      { body: "Agreed!" },
      env,
      undefined,
      {
        "X-PageBin-Author-Key": LEE_KEY,
      },
    );

    expect(replyEdit.status).toBe(200);
    revs.push(((await replyEdit.json()) as { rev: number }).rev);

    const blocked = await reviewDelete(`${base}/comments/${comment.id}`, env, SARAH_KEY);

    expect(blocked.status).toBe(409);
    expect((await reviewDelete(replyUrl, env, SARAH_KEY)).status).toBe(403);

    const decision = await reviewJsonRequest(
      `${base}/decisions/theme`,
      "PUT",
      {
        id: "theme",
        question: "Theme?",
        controls: [{ name: "theme", type: "select", default: "light" }],
        values: { theme: "dark" },
        interacted: true,
        answeredVersion: 1,
      },
      env,
    );

    expect(decision.status).toBe(403);
    expect(await decision.json()).toEqual({
      error: "Decisions are disabled in shared review mode.",
    });

    const replyDelete = await reviewDelete(replyUrl, env, LEE_KEY);

    const replyDeletePayload = (await replyDelete.json()) as {
      deleted: boolean;
      comment: { replies: unknown[] };
      rev: number;
    };

    expect(replyDelete.status).toBe(200);
    expect(replyDeletePayload).toMatchObject({ deleted: true, comment: { replies: [] } });
    revs.push(replyDeletePayload.rev);

    expect((await reviewDelete(`${base}/comments/${comment.id}`, env, LEE_KEY)).status).toBe(403);

    const deleted = await reviewDelete(`${base}/comments/${comment.id}`, env, SARAH_KEY);
    const deletedPayload = (await deleted.json()) as { deleted: boolean; rev: number };

    expect(deleted.status).toBe(200);
    expect(deletedPayload.deleted).toBe(true);
    revs.push(deletedPayload.rev);

    expect(revs).toEqual([...revs].sort((left, right) => left - right));
    expect(new Set(revs).size).toBe(revs.length);
    expect((await readReviewFixture(env, published.id)).rev).toBe(revs.at(-1));
  });

  test("closes addressed threads and lets any named reviewer reopen with a reply", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const { comment } = await createShared(base, env, SARAH_KEY, "Sarah", {
      anchor: null,
      body: "Typo in intro",
    });

    const lee = await reviewJsonRequest(
      `${base}/comments/${comment.id}/replies`,
      "POST",
      { body: "Also the title", authorName: "Lee" },
      env,
      undefined,
      { "X-PageBin-Author-Key": LEE_KEY },
    );

    const leeReply = ((await lee.json()) as { reply: { id: string } }).reply;

    const resolution = { commentIds: [comment.id], reply: "Fixed in v1" };

    const custom = await publisherJson(env, published.id, "resolve", {
      ...resolution,
      authorName: "Maintainer",
    });

    expect(custom.status).toBe(400);

    const resolved = await publisherJson(env, published.id, "resolve", resolution);

    const resolvedPayload = (await resolved.json()) as {
      comments: Array<{
        status: string;
        replies: Array<{ author: { kind: string; id: string; name: string }; action: string }>;
      }>;
      rev: number;
    };

    expect(resolved.status).toBe(200);
    expect(resolvedPayload.comments[0]).toMatchObject({ status: "addressed" });
    expect(resolvedPayload.comments[0]?.replies.at(-1)).toMatchObject({
      body: "Fixed in v1",
      author: { kind: "publisher", id: "publisher", name: "Agent" },
      action: "addressed",
      version: 1,
    });

    const sarahEdit = await reviewJsonRequest(
      `${base}/comments/${comment.id}`,
      "PATCH",
      { body: "Changed my mind" },
      env,
      undefined,
      { "X-PageBin-Author-Key": SARAH_KEY },
    );

    expect(sarahEdit.status).toBe(409);

    const leeReplyUrl = `${base}/comments/${comment.id}/replies/${leeReply.id}`;

    expect(
      (
        await reviewJsonRequest(leeReplyUrl, "PATCH", { body: "edit" }, env, undefined, {
          "X-PageBin-Author-Key": LEE_KEY,
        })
      ).status,
    ).toBe(409);
    expect((await reviewDelete(leeReplyUrl, env, LEE_KEY)).status).toBe(409);

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/${comment.id}`,
          "PATCH",
          { status: "open" },
          env,
          undefined,
          {
            "X-PageBin-Author-Key": LEE_KEY,
          },
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/${comment.id}`,
          "PATCH",
          { status: "open", body: "sneaky", authorName: "Sarah" },
          env,
          undefined,
          { "X-PageBin-Author-Key": SARAH_KEY },
        )
      ).status,
    ).toBe(409);

    const reopened = await reviewJsonRequest(
      `${base}/comments/${comment.id}`,
      "PATCH",
      { status: "open", authorName: "Lee", replyBody: "  Still wrong on mobile  " },
      env,
      undefined,
      { "X-PageBin-Author-Key": LEE_KEY },
    );

    const reopenedPayload = (await reopened.json()) as {
      comment: {
        status: string;
        body: string;
        addressedAt?: string;
        replies: Array<{ id: string; body: string; action?: string; author: { name: string } }>;
      };
      rev: number;
    };

    expect(reopened.status).toBe(200);
    expect(reopenedPayload.rev).toBeGreaterThan(resolvedPayload.rev);
    expect(reopenedPayload.comment).toMatchObject({ status: "open", body: "Typo in intro" });
    expect(reopenedPayload.comment.addressedAt).toBeUndefined();
    expect(reopenedPayload.comment.replies.at(-1)).toMatchObject({
      body: "Still wrong on mobile",
      action: "reopened",
      version: 1,
      author: { name: "Lee" },
    });

    const statusReply = reopenedPayload.comment.replies.at(-1)!;

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/${comment.id}/replies/${statusReply.id}`,
          "PATCH",
          { body: "rewrite history" },
          env,
          undefined,
          { "X-PageBin-Author-Key": LEE_KEY },
        )
      ).status,
    ).toBe(409);

    await publisherJson(env, published.id, "resolve", { commentIds: [comment.id] });

    const defaultReopen = await reviewJsonRequest(
      `${base}/comments/${comment.id}`,
      "PATCH",
      { status: "open", authorName: "Sarah" },
      env,
      undefined,
      { "X-PageBin-Author-Key": SARAH_KEY },
    );

    expect(
      (
        (await defaultReopen.json()) as { comment: { replies: Array<{ body: string }> } }
      ).comment.replies.at(-1)?.body,
    ).toBe("Reopened");

    expect((await reviewDelete(`${base}/comments/${comment.id}`, env, SARAH_KEY)).status).toBe(409);
  });

  test("lets the publisher read, reply to, and moderate shared comments", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const now = new Date().toISOString();

    await env.ARTIFACTS.put(
      `artifacts/${published.id}/review.json`,
      JSON.stringify({
        schemaVersion: 1,
        comments: [
          {
            id: "legacy-comment",
            anchor: { quote: "old", prefix: "", suffix: "", version: 1 },
            body: "From owner mode",
            replies: [
              {
                id: "legacy-reply",
                body: "Checking.",
                author: { kind: "publisher", id: "publisher", name: "Codex (for Jamie)" },
                createdAt: now,
                updatedAt: now,
              },
            ],
            status: "open",
            createdAt: now,
            updatedAt: now,
          },
        ],
        decisions: [
          {
            id: "theme",
            question: "Theme?",
            controls: [{ name: "theme", type: "select", default: "light" }],
            values: { theme: "dark" },
            interacted: true,
            answeredVersion: 1,
            updatedAt: now,
            lastWrite: { page: "page-one-x", n: 1 },
          },
        ],
        updatedAt: now,
      }),
    );

    const viewer = (await (await worker.fetch(new Request(base), env as never)).json()) as {
      review: ReviewRecord;
    };

    expect(viewer.review.decisions).toEqual([]);
    expect(viewer.review.comments[0]?.replies?.[0]?.author?.name).toBe("Agent");
    const stored = await readReviewFixture(env, published.id);
    expect(stored.comments[0]?.replies?.[0]?.author?.name).toBe("Codex (for Jamie)");

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/legacy-comment`,
          "PATCH",
          { body: "taken over" },
          env,
          undefined,
          { "X-PageBin-Author-Key": SARAH_KEY },
        )
      ).status,
    ).toBe(403);
    expect((await reviewDelete(`${base}/comments/legacy-comment`, env, SARAH_KEY)).status).toBe(
      403,
    );

    const { comment } = await createShared(base, env, SARAH_KEY, "Sarah", {
      anchor: null,
      body: "Question",
    });

    const unauthorized = await worker.fetch(
      new Request(
        `https://pagebin.test/api/artifacts/${published.id}/review/comments/${comment.id}`,
        {
          method: "DELETE",
        },
      ),
      env as never,
    );

    expect(unauthorized.status).toBe(401);

    const reply = await publisherJson(env, published.id, "reply", {
      commentId: comment.id,
      body: "Answered in section 2",
    });

    const replyPayload = (await reply.json()) as {
      reply: { author: { kind: string; name: string }; version: number; action?: string };
      comment: { status: string; replies: unknown[] };
      rev: number;
    };

    expect(reply.status).toBe(201);
    expect(replyPayload.reply).toMatchObject({
      author: { kind: "publisher", name: "Agent" },
      version: 1,
    });
    expect(replyPayload.reply.action).toBeUndefined();
    expect(replyPayload.comment).toMatchObject({ status: "open" });

    for (const body of [
      { commentId: comment.id, body: "   " },
      { commentId: "missing-comment", body: "x" },
      { commentId: comment.id, body: "x", authorName: "Maintainer" },
      { commentId: comment.id, body: "x", extra: true },
    ]) {
      expect([400, 404]).toContain((await publisherJson(env, published.id, "reply", body)).status);
    }

    const review = await publisherReview(env, published.id);

    expect(review).toMatchObject({ reviewMode: "shared" });
    expect(review.review.decisions).toHaveLength(1);
    expect(review.review.comments[0]?.replies?.[0]?.author?.name).toBe("Agent");
    expect(JSON.stringify(review)).not.toContain("authorKeyHash");
    expect(JSON.stringify(review)).not.toContain("lastWrite");

    const moderated = await worker.fetch(
      new Request(
        `https://pagebin.test/api/artifacts/${published.id}/review/comments/${comment.id}`,
        {
          method: "DELETE",
          headers: { Authorization: "Bearer publish-secret" },
        },
      ),
      env as never,
    );

    expect(moderated.status).toBe(200);
    expect(await moderated.json()).toEqual({
      deleted: true,
      id: comment.id,
      rev: replyPayload.rev + 1,
    });

    const again = await worker.fetch(
      new Request(
        `https://pagebin.test/api/artifacts/${published.id}/review/comments/${comment.id}`,
        {
          method: "DELETE",
          headers: { Authorization: "Bearer publish-secret" },
        },
      ),
      env as never,
    );

    expect(again.status).toBe(404);

    expect(
      (
        await worker.fetch(
          new Request(`https://page-bin.com/api/artifacts/${published.id}/review/reply`, {
            method: "POST",
            headers: { Authorization: "Bearer publish-secret" },
          }),
          env as never,
        )
      ).status,
    ).toBe(421);
  });

  test("keeps owner mode open to anonymous readers while closing addressed threads", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;

    const named = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      { anchor: null, body: "General note", authorName: "Me" },
      env,
    );

    const namedPayload = (await named.json()) as {
      comment: { id: string; author: { id: string; name: string } };
    };

    expect(named.status).toBe(201);
    expect(namedPayload.comment.author).toEqual({ kind: "reviewer", id: "reviewer", name: "Me" });

    const reply = await reviewJsonRequest(
      `${base}/comments/${namedPayload.comment.id}/replies`,
      "POST",
      { body: "Follow-up" },
      env,
    );

    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { reply: object }).reply).not.toHaveProperty("author");

    await publisherJson(env, published.id, "resolve", { commentIds: [namedPayload.comment.id] });

    expect(
      (
        await reviewJsonRequest(
          `${base}/comments/${namedPayload.comment.id}`,
          "PATCH",
          { body: "edit while addressed" },
          env,
        )
      ).status,
    ).toBe(409);

    const reopened = await reviewJsonRequest(
      `${base}/comments/${namedPayload.comment.id}`,
      "PATCH",
      { status: "open" },
      env,
    );

    const reopenedComment = ((await reopened.json()) as { comment: { replies: unknown[] } })
      .comment;

    expect(reopened.status).toBe(200);
    expect(reopenedComment.replies).toHaveLength(1);

    expect(
      (
        await worker.fetch(
          new Request(`${base}/comments/${namedPayload.comment.id}`, { method: "DELETE" }),
          env as never,
        )
      ).status,
    ).toBe(200);
  });

  test("counts replies toward the review item cap", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { reviewMode: "shared" });
    const base = `https://pagebin.test/api/artifacts/${published.id}/review/${viewerToken(published.url)}`;
    const now = new Date().toISOString();

    const comments = Array.from({ length: REVIEW_LIMITS.comments - 1 }, (_, index) => ({
      id: `comment-${index}`,
      anchor: null,
      body: "body",
      status: "open",
      version: 1,
      createdAt: now,
      updatedAt: now,
      ...(index === 0
        ? {
            replies: [{ id: "reply-0", body: "reply", version: 1, createdAt: now, updatedAt: now }],
          }
        : {}),
    }));

    await env.ARTIFACTS.put(
      `artifacts/${published.id}/review.json`,
      JSON.stringify({ schemaVersion: 1, rev: 9, comments, decisions: [], updatedAt: now }),
    );

    const comment = await reviewJsonRequest(
      `${base}/comments`,
      "POST",
      { anchor: null, body: "one more", authorName: "Sarah" },
      env,
      undefined,
      { "X-PageBin-Author-Key": SARAH_KEY },
    );

    expect(comment.status).toBe(413);

    const reply = await reviewJsonRequest(
      `${base}/comments/comment-1/replies`,
      "POST",
      { body: "one more", authorName: "Sarah" },
      env,
      undefined,
      { "X-PageBin-Author-Key": SARAH_KEY },
    );

    expect(reply.status).toBe(413);
    expect(
      (
        await publisherJson(env, published.id, "resolve", {
          commentIds: ["comment-1"],
          reply: "done",
        })
      ).status,
    ).toBe(413);

    const resolved = await publisherJson(env, published.id, "resolve", {
      commentIds: ["comment-1"],
      reply: "   ",
    });

    expect(resolved.status).toBe(200);
    expect(((await resolved.json()) as { rev: number }).rev).toBe(10);
  });
});

const SARAH_KEY = "sarah-key-0123456789abcdef";

const LEE_KEY = "lee-key-fedcba9876543210";

interface SharedCommentPayload {
  comment: { id: string; anchor: unknown; version?: number };
  rev: number;
}

async function createShared(
  base: string,
  env: TestEnv,
  key: string,
  authorName: string,
  body: Record<string, ReviewRequestPayload>,
): Promise<SharedCommentPayload> {
  const response = await reviewJsonRequest(
    `${base}/comments`,
    "POST",
    { ...body, authorName },
    env,
    undefined,
    { "X-PageBin-Author-Key": key },
  );

  expect(response.status).toBe(201);

  return (await response.json()) as SharedCommentPayload;
}

async function reviewDelete(url: string, env: TestEnv, key: string): Promise<Response> {
  return worker.fetch(
    new Request(url, { method: "DELETE", headers: { "X-PageBin-Author-Key": key } }),
    env as never,
  );
}

async function publisherJson(
  env: TestEnv,
  id: string,
  action: "resolve" | "reply",
  payload: Record<string, ReviewRequestPayload>,
): Promise<Response> {
  return reviewJsonRequest(
    `https://pagebin.test/api/artifacts/${id}/review/${action}`,
    "POST",
    payload,
    env,
    undefined,
    { Authorization: "Bearer publish-secret" },
  );
}

async function patchArtifact(
  env: TestEnv,
  id: string,
  payload: Record<string, ReviewRequestPayload>,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://pagebin.test/api/artifacts/${id}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    env as never,
  );
}

async function readReviewFixture(env: TestEnv, id: string): Promise<ReviewRecord> {
  const object = await env.ARTIFACTS.get(`artifacts/${id}/review.json`);

  if (!object) throw new Error(`Missing review for ${id}.`);

  return JSON.parse(await object.text());
}

async function reviewJsonRequest(
  url: string,
  method: "POST" | "PATCH" | "PUT",
  payload: ReviewRequestPayload,
  env: TestEnv,
  contentType = "application/json",
  headers: Record<string, string> = {},
): Promise<Response> {
  const body = JSON.stringify(payload);

  return worker.fetch(
    new Request(url, {
      method,
      headers: {
        ...headers,
        "Content-Length": String(new TextEncoder().encode(body).byteLength),
        "Content-Type": contentType,
      },
      body,
    }),
    env as never,
  );
}

function viewerToken(url: string): string {
  return url.slice(url.lastIndexOf("/") + 1);
}

interface ReviewGetPause {
  release: () => void;
  started: Promise<void>;
}

type ReviewRequestPayload =
  | boolean
  | null
  | number
  | string
  | ReviewRequestPayload[]
  | { [key: string]: ReviewRequestPayload };

function pauseBeforeMetadataPut(bucket: MemoryR2Bucket): ReviewGetPause {
  const pause = makeBucketPause();

  bucket.pauseBeforeNextMetadataPut = pause.bucketPause;

  return pause.control;
}

function pauseBeforeReviewPut(bucket: MemoryR2Bucket): ReviewGetPause {
  const pause = makeBucketPause();

  bucket.pauseBeforeNextReviewPut = pause.bucketPause;

  return pause.control;
}

function pauseMetadataGetAfterRead(bucket: MemoryR2Bucket): ReviewGetPause {
  const pause = makeBucketPause();

  bucket.pauseNextMetadataGetAfterRead = pause.bucketPause;

  return pause.control;
}

function makeBucketPause(): BucketPausePair {
  let release: () => void = () => {};

  let started: () => void = () => {};

  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });

  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });

  return {
    bucketPause: { release: releasePromise, started },
    control: { release, started: startedPromise },
  };
}

async function publisherReview(
  env: TestEnv,
  id: string,
): Promise<{
  id: string;
  version: number;
  title: string;
  filename: string;
  review: ReviewRecord;
}> {
  const response = await worker.fetch(
    new Request(`https://pagebin.test/api/artifacts/${id}/review`, {
      headers: { Authorization: "Bearer publish-secret" },
    }),
    env as never,
  );

  expect(response.status).toBe(200);

  return response.json();
}

describe("tags and the pdf kind", () => {
  const dashboardTagsPatch = (
    env: TestEnv,
    id: string,
    body: Record<string, string | string[] | null>,
    headers: Record<string, string> = { "X-PageBin-Dashboard": "1" },
  ) =>
    worker.fetch(
      new Request(`http://localhost/api/dashboard/artifacts/${id}/tags`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      env as never,
    );

  test("edits tags through PATCH /api/artifacts/:id with replace, add, and remove", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { tags: ["Plan", "draft"] } });

    expect((await readMetadataFixture(env, published.id)).attributes.tags).toEqual([
      "plan",
      "draft",
    ]);

    const edited = await patchArtifact(env, published.id, {
      addTags: ["Shipped", "plan"],
      removeTags: ["draft"],
    });

    expect(edited.status).toBe(200);
    expect(((await edited.json()) as { attributes: { tags: string[] } }).attributes.tags).toEqual([
      "plan",
      "shipped",
    ]);

    const before = await readMetadataFixture(env, published.id);
    const noOp = await patchArtifact(env, published.id, { addTags: ["plan"] });

    expect(noOp.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).revision).toBe(before.revision);

    for (const body of [
      { tags: ["a"], addTags: ["b"] },
      { addTags: ["x"], removeTags: ["x"] },
      { tags: ["Not valid"] },
      { tags: "plan" },
      { removeTags: [42] },
    ]) {
      expect((await patchArtifact(env, published.id, body)).status).toBe(400);
    }

    const cleared = await patchArtifact(env, published.id, { tags: [] });

    expect(cleared.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).attributes).not.toHaveProperty("tags");
  });

  test("updates tags from the dashboard and keeps the warm index in sync", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { title: "Roadmap" } });

    expect((await readDashboardEntries(env))[0]?.attributes.tags).toBeUndefined();
    expect(env.ARTIFACTS.objects.has(DASHBOARD_INDEX_KEY)).toBe(true);

    expect((await dashboardTagsPatch(env, published.id, { tags: ["work"] }, {})).status).toBe(403);
    expect((await dashboardTagsPatch(env, published.id, { review: "false" })).status).toBe(400);
    expect((await dashboardTagsPatch(env, published.id, { tags: null })).status).toBe(400);
    expect((await dashboardTagsPatch(env, published.id, { tags: ["Bad Tag"] })).status).toBe(400);
    expect((await dashboardTagsPatch(env, "missing-artifact-0001", { tags: ["a"] })).status).toBe(
      404,
    );

    const response = await dashboardTagsPatch(env, published.id, { tags: ["Work", "q3", "work"] });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ attributes: { tags: ["work", "q3"] } });

    const stored = await env.ARTIFACTS.get(DASHBOARD_INDEX_KEY);

    const index = JSON.parse(await stored!.text()) as {
      entries: Record<string, DashboardIndexEntry>;
    };

    expect(index.entries[published.id]?.attributes).toMatchObject({
      title: "Roadmap",
      tags: ["work", "q3"],
    });

    const searched = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts?search=q3"),
      env as never,
    );

    expect(((await searched.json()) as { total: number }).total).toBe(1);
  });

  test("indexes PDFs with the pdf kind, apart from HTML documents and files", async () => {
    const env = createEnv();

    const commitBundle = async (files: Record<string, string>): Promise<{ id: string }> =>
      (await (await beginBundle(env, files)).commit()).json() as Promise<{ id: string }>;

    const pdf = await commitBundle({ "paper.pdf": "%PDF-1.7" });
    const html = await publishFixture(env);
    const file = await commitBundle({ "data.zip": "PK" });

    const entries = await readDashboardEntries(env);
    const kinds = Object.fromEntries(entries.map((entry) => [entry.id, entry.kind]));

    expect(kinds).toEqual({ [pdf.id]: "pdf", [html.id]: "document", [file.id]: "file" });
    expect(entries.find((entry) => entry.id === pdf.id)?.contentType).toBe("application/pdf");
  });

  test("folds a stored legacy artifactType into tags on read and accepts it from old CLIs on publish", async () => {
    const env = createEnv();
    const published = await publishFixture(env);
    const key = `artifacts/${published.id}/metadata.json`;
    const metadata = JSON.parse(await (await env.ARTIFACTS.get(key))!.text());

    metadata.attributes = { title: "Legacy", artifactType: "report", tags: ["work"] };
    await env.ARTIFACTS.put(key, JSON.stringify(metadata));
    await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY);

    const [entry] = await readDashboardEntries(env);

    expect(entry?.attributes).toEqual({ title: "Legacy", tags: ["work", "report"] });

    const detail = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${published.id}`, {
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(((await detail.json()) as { attributes: object }).attributes).toEqual({
      title: "Legacy",
      tags: ["work", "report"],
    });

    const oldCli = await publishFixture(env, { attributes: { artifactType: "other" } });

    expect((await readMetadataFixture(env, oldCli.id)).attributes).toEqual({});
  });

  test("applies addTags/removeTags on content updates to the latest stored tags", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { tags: ["plan", "draft"] } });
    const html = { contents: "<!doctype html><h1>v2</h1>", filename: "plan.html" };

    // Another writer adds a tag after a client would have read ["plan", "draft"].
    expect((await patchArtifact(env, published.id, { addTags: ["concurrent"] })).status).toBe(200);

    const updated = await updateFixtureResponse(env, published.id, html, {
      addTags: JSON.stringify(["Shipped"]),
      removeTags: JSON.stringify(["draft"]),
    });

    expect(updated.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).attributes.tags).toEqual([
      "plan",
      "concurrent",
      "shipped",
    ]);

    for (const fields of [
      { attributes: JSON.stringify({ tags: ["a"] }), addTags: JSON.stringify(["b"]) },
      { addTags: "not json" },
      { removeTags: JSON.stringify("draft") },
      { addTags: JSON.stringify(["x"]), removeTags: JSON.stringify(["x"]) },
    ]) {
      expect((await updateFixtureResponse(env, published.id, html, fields)).status).toBe(400);
    }
  });

  test("turns a tag change racing a content update into a conflict instead of losing it", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { tags: ["plan"] } });
    const pause = pauseBeforeMetadataPut(env.ARTIFACTS);

    const update = updateFixtureResponse(
      env,
      published.id,
      { contents: "<!doctype html><h1>v2</h1>", filename: "plan.html" },
      { addTags: JSON.stringify(["shipped"]) },
    );

    await pause.started;
    expect((await patchArtifact(env, published.id, { addTags: ["concurrent"] })).status).toBe(200);
    pause.release();

    expect((await update).status).toBe(409);
    expect((await readMetadataFixture(env, published.id)).attributes.tags).toEqual([
      "plan",
      "concurrent",
    ]);
  });

  test("applies addTags/removeTags from a staged upload session at commit", async () => {
    const env = createEnv();

    const first = await beginBundle(env, { "index.html": "<h1>v1</h1>" }, undefined, undefined, {
      attributes: { tags: ["plan", "draft"] },
    });

    expect((await first.commit()).status).toBe(201);

    const second = await beginBundle(env, { "index.html": "<h1>v2</h1>" }, first.id, undefined, {
      addTags: ["shipped"],
      removeTags: ["draft"],
    });

    expect((await second.commit()).status).toBe(200);
    expect((await readMetadataFixture(env, first.id)).attributes.tags).toEqual(["plan", "shipped"]);

    const conflicting = await uploadRequest(env, "/api/uploads", {
      id: first.id,
      attributes: { tags: ["a"] },
      addTags: ["b"],
      entrypoint: "index.html",
      filename: "index.html",
      files: [{ path: "index.html", size: 1, sha256: "a".repeat(64) }],
    });

    expect(conflicting.status).toBe(400);
  });

  test("merges dashboard tag deltas with concurrent edits and retries ETag races", async () => {
    const env = createEnv();
    const published = await publishFixture(env, { attributes: { tags: ["a", "b"] } });

    // The editor opened on ["a", "b"]; meanwhile the CLI added "cli".
    expect((await patchArtifact(env, published.id, { addTags: ["cli"] })).status).toBe(200);

    const merged = await dashboardTagsPatch(env, published.id, {
      addTags: ["c"],
      removeTags: ["a"],
    });

    expect(merged.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).attributes.tags).toEqual([
      "b",
      "cli",
      "c",
    ]);

    env.ARTIFACTS.invalidateConditionalPuts = 1;

    const retried = await dashboardTagsPatch(env, published.id, { addTags: ["d"] });

    expect(retried.status).toBe(200);
    expect((await readMetadataFixture(env, published.id)).attributes.tags).toContain("d");

    env.ARTIFACTS.invalidateConditionalPuts = 3;

    const exhausted = await dashboardTagsPatch(env, published.id, { addTags: ["e"] });

    expect(exhausted.status).toBe(409);
    expect((await readMetadataFixture(env, published.id)).attributes.tags).not.toContain("e");
    env.ARTIFACTS.invalidateConditionalPuts = 0;
  });

  test("serves the dashboard when stored tags are malformed, dropping invalid values", async () => {
    const env = createEnv();
    const objectTags = await publishFixture(env);
    const mixedTags = await publishFixture(env);
    const legacyObjectTags = await publishFixture(env);

    const storeAttributes = async (id: string, attributes: Record<string, unknown>) => {
      const key = `artifacts/${id}/metadata.json`;
      const metadata = JSON.parse(await (await env.ARTIFACTS.get(key))!.text());

      metadata.attributes = attributes;
      await env.ARTIFACTS.put(key, JSON.stringify(metadata));
    };

    await storeAttributes(objectTags.id, { title: "Object", tags: {} });
    await storeAttributes(mixedTags.id, { title: "Mixed", tags: ["ok", 5, "Bad Tag", "OK"] });
    await storeAttributes(legacyObjectTags.id, { artifactType: "plan", tags: { x: 1 } });
    await env.ARTIFACTS.delete(DASHBOARD_INDEX_KEY);

    const attributesById = Object.fromEntries(
      (await readDashboardEntries(env)).map((entry) => [entry.id, entry.attributes]),
    );

    expect(attributesById).toEqual({
      [objectTags.id]: { title: "Object" },
      [mixedTags.id]: { title: "Mixed", tags: ["ok"] },
      [legacyObjectTags.id]: { tags: ["plan"] },
    });

    expect((await patchArtifact(env, objectTags.id, { addTags: ["work"] })).status).toBe(200);
    expect((await readMetadataFixture(env, objectTags.id)).attributes.tags).toEqual(["work"]);

    // A snapshot written before validation must not break the list either.
    const stored = JSON.parse(await (await env.ARTIFACTS.get(DASHBOARD_INDEX_KEY))!.text());

    stored.entries[mixedTags.id].attributes.tags = { broken: true };
    await env.ARTIFACTS.put(DASHBOARD_INDEX_KEY, JSON.stringify(stored));

    const search = await worker.fetch(
      new Request("http://localhost/api/dashboard/artifacts?search=mixed"),
      env as never,
    );

    expect(search.status).toBe(200);
    expect(await search.json()).toMatchObject({ artifacts: [{ attributes: { title: "Mixed" } }] });
  });

  test("allows tag and TTL edits after rolling shared HTML back to a PDF", async () => {
    const env = createEnv();
    const pdf = await beginBundle(env, { "paper.pdf": "%PDF-1.7" });

    expect((await pdf.commit()).status).toBe(201);

    const html = await beginBundle(env, { "index.html": "<h1>review</h1>" }, pdf.id, true, {
      reviewMode: "shared",
    });

    expect((await html.commit()).status).toBe(200);
    expect((await rollbackFixtureResponse(env, pdf.id, 1)).status).toBe(200);
    expect(await readMetadataFixture(env, pdf.id)).toMatchObject({ reviewMode: "shared" });

    const tagged = await patchArtifact(env, pdf.id, { addTags: ["paper"] });

    expect(tagged.status).toBe(200);
    expect((await readMetadataFixture(env, pdf.id)).attributes.tags).toEqual(["paper"]);
    expect((await patchArtifact(env, pdf.id, { ttlSeconds: 604800 })).status).toBe(200);
    expect((await dashboardTagsPatch(env, pdf.id, { removeTags: ["paper"] })).status).toBe(200);

    // Changing review settings is still validated against the PDF head.
    expect((await patchArtifact(env, pdf.id, { reviewMode: "shared", review: true })).status).toBe(
      400,
    );
  });

  test("keeps an owner-only tagged PDF private through citations, tag edits, archive, and rollback", async () => {
    const env = ownerEnv();

    const session = await beginBundle(env, { "contract.pdf": "%PDF-1.7" }, undefined, undefined, {
      visibility: "owner",
      attributes: { tags: ["Legal", "q3"] },
    });

    const created = (await (await session.commit()).json()) as { id: string; url: string };
    const token = viewerToken(created.url);
    const cookie = await ownerCookie(env);
    const raw = `https://page-bin.com/raw/${created.id}/${token}/v/1/contract.pdf`;
    const viewerCitations = `https://page-bin.com/api/artifacts/${created.id}/citations/${token}`;

    const cite = await worker.fetch(
      new Request(`https://pagebin.test/api/artifacts/${created.id}/citations`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ page: 2, quote: "indemnity", label: "Clause 4" }),
      }),
      env as never,
    );

    expect(cite.status).toBe(201);

    const expectOwnerOnly = async (): Promise<void> => {
      expect((await fetchAs(env, created.url)).status).toBe(302);
      expect((await fetchAs(env, created.url, { Cookie: cookie })).status).toBe(200);
      expect((await fetchAs(env, raw)).status).toBe(404);
      expect((await fetchAs(env, raw, { Cookie: cookie })).status).toBe(200);
      expect((await fetchAs(env, viewerCitations)).status).toBe(401);

      const citations = await fetchAs(env, viewerCitations, { Cookie: cookie });

      expect(citations.status).toBe(200);
      expect(((await citations.json()) as { citations: unknown[] }).citations).toHaveLength(1);
    };

    await expectOwnerOnly();

    const entryOf = async (): Promise<DashboardIndexEntry | undefined> =>
      (await readDashboardEntries(env)).find((entry) => entry.id === created.id);

    expect(await entryOf()).toMatchObject({
      kind: "pdf",
      visibility: "owner",
      archived: false,
      attributes: { tags: ["legal", "q3"] },
    });

    const tagged = await patchArtifact(env, created.id, {
      addTags: ["signed"],
      removeTags: ["q3"],
    });

    expect(tagged.status).toBe(200);
    expect(await tagged.json()).toMatchObject({
      visibility: "owner",
      attributes: { tags: ["legal", "signed"] },
    });
    await expectOwnerOnly();

    expect((await dashboardPatch(env, created.id, "archive", { archived: true })).status).toBe(200);
    expect((await dashboardTagsPatch(env, created.id, { addTags: ["closed"] })).status).toBe(200);
    expect(await entryOf()).toMatchObject({
      kind: "pdf",
      visibility: "owner",
      archived: true,
      attributes: { tags: ["legal", "signed", "closed"] },
    });
    await expectOwnerOnly();

    const html = await beginBundle(env, { "index.html": "<h1>draft</h1>" }, created.id);

    expect((await html.commit()).status).toBe(200);
    expect((await rollbackFixtureResponse(env, created.id, 1)).status).toBe(200);
    expect((await patchArtifact(env, created.id, { removeTags: ["closed"] })).status).toBe(200);
    expect(await readMetadataFixture(env, created.id)).toMatchObject({
      visibility: "owner",
      archived: true,
      attributes: { tags: ["legal", "signed"] },
    });
    expect(await entryOf()).toMatchObject({ kind: "pdf", archived: true });
    await expectOwnerOnly();
  });
});
