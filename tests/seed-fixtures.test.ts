import { afterEach, describe, expect, test } from "bun:test";

import {
  cleanArtifact,
  cleanMetadata,
  countCapabilityLinks,
  redactCapabilityLinks,
  selectArtifactKeys,
} from "../scripts/fixtures/clean";
import {
  assertWritableBucket,
  FixtureError,
  type ObjectRecord,
  parseJsonObject,
  R2Rest,
  sha256Hex,
} from "../scripts/fixtures/lib";
import { loadWorker, MemoryBucket, verifyArtifact } from "../scripts/fixtures/verify";

const ORIGIN = "https://pagebin.test";

const PUBLISH_TOKEN = "publish-secret";

const CAPABILITY_KEY = Buffer.from("k".repeat(32)).toString("base64url");

const TEST_TOKEN = "seed-test-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";

interface ReviewPayload {
  body: string;
  authorName: string;
  anchor?: null;
  version?: number;
}

interface ArtifactSnapshot {
  listed: string[];
  objects: ObjectRecord[];
}

interface ProdLikeArtifact {
  bucket: MemoryBucket;
  id: string;
  token: string;
}

async function workerRequest(
  bucket: MemoryBucket,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const worker = await loadWorker();

  const env = {
    ARTIFACTS: bucket,
    PAGEBIN_PUBLISH_TOKEN: PUBLISH_TOKEN,
    PAGEBIN_CAPABILITY_KEY: CAPABILITY_KEY,
  };

  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env as never);
}

function reviewPost(authorKey: string, payload: ReviewPayload): RequestInit {
  const body = JSON.stringify(payload);

  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      "X-PageBin-Author-Key": authorKey,
    },
    body,
  };
}

// Publishes through the real Worker so the stored objects carry every production field,
// including the encrypted viewer token, then adds a shared review, a watch lease and an
// _auth/ record the way production holds them.
async function publishProdLike(html: string): Promise<ProdLikeArtifact> {
  const bucket = new MemoryBucket();
  const form = new FormData();

  form.set("sandbox", "standard");
  form.set("review", "true");
  form.set("reviewMode", "shared");
  form.set(
    "attributes",
    JSON.stringify({ title: "Seed test", project: "pagebin", sourceHost: "sietch" }),
  );
  form.set("file", new File([html], "plan.html", { type: "text/html" }));

  // Read the header before the body: Bun drops it once a File part has been consumed.
  const draft = new Response(form);
  const contentType = draft.headers.get("Content-Type") ?? "";
  const body = await draft.arrayBuffer();

  const response = await workerRequest(bucket, "/api/publish", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PUBLISH_TOKEN}`,
      "Content-Type": contentType,
      "Content-Length": String(body.byteLength),
    },
    body,
  });

  expect(response.status).toBe(201);

  const published = (await response.json()) as { id: string; url: string };
  const token = published.url.split("/").at(-1) ?? "";

  const comment = await workerRequest(
    bucket,
    `/api/artifacts/${published.id}/review/${token}/comments`,
    reviewPost("reviewer-key-0000000001", {
      anchor: null,
      body: "Looks good.",
      authorName: "Real Name",
      version: 1,
    }),
  );

  expect(comment.status).toBe(201);

  const commentId = ((await comment.json()) as { comment: { id: string } }).comment.id;

  const reply = await workerRequest(
    bucket,
    `/api/artifacts/${published.id}/review/${token}/comments/${commentId}/replies`,
    reviewPost("reviewer-key-0000000002", { body: "Agreed.", authorName: "Other Person" }),
  );

  expect(reply.status).toBe(201);

  await bucket.put(
    `artifacts/${published.id}/watch-lease.json`,
    JSON.stringify({ until: "2099-01-01" }),
  );
  await bucket.put("_auth/tokens.json", JSON.stringify({ secret: "do-not-copy" }));

  return { bucket, id: published.id, token };
}

function snapshot(bucket: MemoryBucket, id: string): ArtifactSnapshot {
  const listed = [...bucket.objects.keys()].filter((key) => key.startsWith(`artifacts/${id}/`));

  const metadata = parseJsonObject(
    bucket.objects.get(`artifacts/${id}/metadata.json`)!.bytes,
    "metadata",
  );

  const objects = selectArtifactKeys(id, metadata, listed).map((key) => {
    const stored = bucket.objects.get(key)!;

    return {
      key,
      bytes: stored.bytes,
      contentType: stored.contentType,
      customMetadata: stored.customMetadata,
    };
  });

  return { listed, objects };
}

function text(objects: ObjectRecord[], suffix: string): string {
  const object = objects.find((entry) => entry.key.endsWith(suffix));

  return object ? new TextDecoder().decode(object.bytes) : "";
}

describe("fixture bucket guard", () => {
  const realFetch = globalThis.fetch;
  const calls: string[] = [];

  afterEach(() => {
    globalThis.fetch = realFetch;
    calls.length = 0;
  });

  test("refuses the production bucket in any case or spacing", () => {
    for (const name of ["pagebin-artifacts", "PAGEBIN-ARTIFACTS", " pagebin-artifacts "]) {
      expect(() => assertWritableBucket(name)).toThrow(FixtureError);
    }

    for (const name of ["pagebin-preview", "pagebin-fixtures", "pagebin-artifacts-local"]) {
      expect(() => assertWritableBucket(name)).not.toThrow();
    }
  });

  test("REST writes to the production bucket fail before any request", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));

      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const rest = new R2Rest({ accountId: "acct", apiToken: "token" });
    const bytes = new Uint8Array([1]);

    await expect(
      rest.put("pagebin-artifacts", "artifacts/x/metadata.json", bytes, null),
    ).rejects.toThrow(/refusing to write to pagebin-artifacts/);
    await expect(rest.delete("pagebin-artifacts", "artifacts/x/metadata.json")).rejects.toThrow(
      FixtureError,
    );
    await expect(rest.ensureBucket("pagebin-artifacts")).rejects.toThrow(FixtureError);
    expect(calls).toEqual([]);

    await rest.put("pagebin-preview", "artifacts/x/metadata.json", bytes, null);
    expect(calls).toHaveLength(1);
  });
});

describe("fixture cleaning", () => {
  test("strips credentials and capabilities from a production-shaped artifact", async () => {
    const prod = await publishProdLike("<!doctype html><p>Seed content</p>");

    const original = parseJsonObject(
      prod.bucket.objects.get(`artifacts/${prod.id}/metadata.json`)!.bytes,
      "metadata",
    );

    const originalReview = new TextDecoder().decode(
      prod.bucket.objects.get(`artifacts/${prod.id}/review.json`)!.bytes,
    );

    expect(original.encryptedToken).toBeDefined();
    expect(originalReview).toContain("authorKeyHash");

    const { listed, objects } = snapshot(prod.bucket, prod.id);
    const cleaned = cleanArtifact(prod.id, listed, objects, TEST_TOKEN, Date.now());
    const metadata = parseJsonObject(cleaned.objects[0]!.bytes, "metadata");

    const allText = cleaned.objects
      .map((object) => new TextDecoder().decode(object.bytes))
      .join("\n");

    expect(metadata.tokenHash).toBe(sha256Hex(TEST_TOKEN));
    expect(metadata.tokenHash).not.toBe(original.tokenHash);
    expect(allText).not.toContain(String(original.tokenHash));
    expect(metadata).not.toHaveProperty("encryptedToken");
    expect(allText).not.toContain("encryptedToken");
    expect(allText).not.toContain("authorKeyHash");
    expect(allText).not.toContain("Real Name");
    expect(allText).not.toContain("Other Person");
    expect(text(cleaned.objects, "review.json")).toContain('"name":"Reviewer 1"');
    expect(text(cleaned.objects, "review.json")).toContain('"name":"Reviewer 2"');
    expect(cleaned.objects.every((object) => object.key.startsWith(`artifacts/${prod.id}/`))).toBe(
      true,
    );
    expect(cleaned.objects.some((object) => object.key.startsWith("_auth/"))).toBe(false);
    expect(cleaned.dropped).toEqual([`artifacts/${prod.id}/watch-lease.json`]);
    expect(cleaned.artifact).toMatchObject({
      reviewMode: "shared",
      comments: 1,
      replies: 1,
      testToken: TEST_TOKEN,
    });

    const worker = await loadWorker();
    const result = await verifyArtifact(worker, cleaned.artifact, cleaned.objects, cleaned.missing);

    expect(result.failures).toEqual([]);

    const seeded = new MemoryBucket();

    seeded.load(cleaned.objects);
    expect((await workerRequest(seeded, `/p/${prod.id}/${prod.token}`)).status).toBe(404);
    expect((await workerRequest(seeded, `/p/${prod.id}/${TEST_TOKEN}`)).status).toBe(200);
  });

  test("refuses keys outside the artifact prefix", async () => {
    const prod = await publishProdLike("<p>x</p>");
    const { listed, objects } = snapshot(prod.bucket, prod.id);

    expect(() =>
      cleanArtifact(prod.id, [...listed, "_auth/tokens.json"], objects, TEST_TOKEN, Date.now()),
    ).toThrow(/outside artifacts/);
  });

  test("rejects unrecognized metadata fields instead of copying them", () => {
    const metadata = {
      id: "abcdefghijklmnop",
      filename: "a.html",
      tokenHash: "x",
      sessionSecret: "s",
    };

    expect(() => cleanMetadata("abcdefghijklmnop", metadata, "hash")).toThrow(/sessionSecret/);
  });

  test("redacts embedded viewer links and keeps the content hashes consistent", async () => {
    const link = `https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/${"T".repeat(43)}`;
    const prod = await publishProdLike(`<!doctype html><a href="${link}">other artifact</a>`);
    const { listed, objects } = snapshot(prod.bucket, prod.id);
    const cleaned = cleanArtifact(prod.id, listed, objects, TEST_TOKEN, Date.now());
    const metadata = parseJsonObject(cleaned.objects[0]!.bytes, "metadata");
    const head = cleaned.objects.find((object) => object.key === metadata.contentKey)!;

    expect(cleaned.redactedLinks).toBe(1);
    expect(cleaned.capabilityLinks).toBe(0);
    expect(new TextDecoder().decode(head.bytes)).not.toContain("T".repeat(43));
    expect(head.bytes.byteLength).toBe(
      objects.find((object) => object.key === head.key)!.bytes.byteLength,
    );
    expect(metadata.contentSha256).toBe(sha256Hex(head.bytes));
  });

  test("redacts escaped links byte-for-byte, whatever the content type says", () => {
    const token = "Q".repeat(43);

    const html = [
      "\uFEFF<p>caf\u00e9</p>",
      `<script>const u = "https:\\/\\/page-bin.com\\/p\\/AAAAAAAAAAAAAAAAAAAAAA\\/${token}";</script>`,
      `<a href="https://page-bin.com/raw%2FAAAAAAAAAAAAAAAAAAAAAA%2F${token}">raw</a>`,
    ].join("\n");

    const bytes = new Uint8Array([...new TextEncoder().encode(html), 0xff]);

    const object = {
      key: "artifacts/x/content/1.bin",
      bytes,
      contentType: null,
      customMetadata: {},
    };

    expect(countCapabilityLinks([object])).toBe(2);

    const redaction = redactCapabilityLinks(bytes);

    expect(redaction.count).toBe(2);
    expect(redaction.bytes.byteLength).toBe(bytes.byteLength);
    expect(redaction.bytes.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
    expect(redaction.bytes.at(-1)).toBe(0xff);
    expect(Buffer.from(redaction.bytes).toString("latin1")).not.toContain(token);
    expect(countCapabilityLinks([{ ...object, bytes: redaction.bytes }])).toBe(0);
  });
});
