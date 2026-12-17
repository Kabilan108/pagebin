import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildCitationUrl,
  buildStatelessCitationUrl,
  formatPageRange,
  formatRectSpec,
  parseCitationTargetFromLocation,
  parseRectSpec,
} from "../shared/citations";
import { locatePdfQuote, locatePdfQuoteAcrossPages } from "../shared/pdf-match";
import worker from "../worker/index";

interface StoredObject {
  bytes: ArrayBuffer;
  httpMetadata?: { contentType?: string };
  etag: string;
  uploaded: Date;
}

class SimpleR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  private seq = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options: {
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    } = {},
  ): Promise<{ etag: string } | null> {
    const existing = this.objects.get(key);

    if (options.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) return null;

    if (options.onlyIf?.etagDoesNotMatch === "*" && existing) return null;

    let bytes: ArrayBuffer;

    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value).buffer as ArrayBuffer;
    } else if (value instanceof ArrayBuffer) {
      bytes = value.slice(0);
    } else if (ArrayBuffer.isView(value)) {
      const copy = new Uint8Array(value.byteLength);

      copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      bytes = copy.buffer;
    } else {
      bytes = await new Response(value).arrayBuffer();
    }

    const etag = `etag-${++this.seq}`;

    this.objects.set(key, {
      bytes,
      ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
      etag,
      uploaded: new Date(),
    });

    return { etag };
  }

  async get(key: string): Promise<{
    key: string;
    size: number;
    etag: string;
    httpEtag: string;
    body: ReadableStream;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  } | null> {
    const stored = this.objects.get(key);

    if (!stored) return null;

    const bytes = stored.bytes;

    return {
      key,
      size: bytes.byteLength,
      etag: stored.etag,
      httpEtag: `"${stored.etag}"`,
      body: new Response(bytes).body!,
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice(0),
    };
  }

  async head(key: string): Promise<{ size: number; etag: string; httpEtag: string } | null> {
    const stored = this.objects.get(key);

    if (!stored) return null;

    return {
      size: stored.bytes.byteLength,
      etag: stored.etag,
      httpEtag: `"${stored.etag}"`,
    };
  }

  async delete(key: string | string[]): Promise<void> {
    if (Array.isArray(key)) {
      for (const item of key) this.objects.delete(item);

      return;
    }

    this.objects.delete(key);
  }

  async list(options: { prefix?: string } = {}): Promise<{
    objects: Array<{ key: string; etag: string; uploaded: Date }>;
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options.prefix ?? "";
    const objects: Array<{ key: string; etag: string; uploaded: Date }> = [];

    for (const [key, stored] of this.objects.entries()) {
      if (key.startsWith(prefix)) {
        objects.push({ key, etag: stored.etag, uploaded: stored.uploaded });
      }
    }

    return { objects, truncated: false };
  }
}

const PUBLISH_TOKEN = "test-publish-token-citations";

function makeEnv(bucket = new SimpleR2Bucket()): Parameters<typeof worker.fetch>[1] {
  return {
    ARTIFACTS: bucket as never,
    PAGEBIN_PUBLISH_TOKEN: PUBLISH_TOKEN,
    PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
  };
}

async function publishPdf(
  env: Parameters<typeof worker.fetch>[1],
  filename = "guidance.pdf",
  content = "%PDF-1.7 sample bytes",
): Promise<{ id: string; url: string; token: string }> {
  const bytes = new TextEncoder().encode(content);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const startBody = JSON.stringify({
    entrypoint: filename,
    filename,
    files: [
      {
        path: filename,
        contentType: "application/pdf",
        size: bytes.byteLength,
        sha256,
      },
    ],
    attributes: { title: "FDA Guidance" },
  });

  const start = await worker.fetch(
    new Request("https://api.page-bin.com/api/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PUBLISH_TOKEN}`,
        "Content-Type": "application/json",
        "Content-Length": String(new TextEncoder().encode(startBody).byteLength),
      },
      body: startBody,
    }),
    env,
  );

  expect(start.status).toBe(201);
  const session = (await start.json()) as { id: string; sessionId: string; missing: string[] };

  const upload = await worker.fetch(
    new Request(
      `https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/file?path=${encodeURIComponent(filename)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${PUBLISH_TOKEN}`,
          "Content-Type": "application/pdf",
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes,
      },
    ),
    env,
  );

  expect(upload.status).toBe(200);

  const commit = await worker.fetch(
    new Request(`https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
    }),
    env,
  );

  expect(commit.status).toBe(201);
  const published = (await commit.json()) as { id: string; url: string };
  const token = new URL(published.url).pathname.split("/")[3]!;

  return { id: published.id, url: published.url, token };
}

async function publishHtml(env: Parameters<typeof worker.fetch>[1]): Promise<{ id: string }> {
  const bytes = new TextEncoder().encode("<h1>Hello</h1>");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const startBody = JSON.stringify({
    entrypoint: "index.html",
    filename: "index.html",
    files: [
      {
        path: "index.html",
        contentType: "text/html; charset=utf-8",
        size: bytes.byteLength,
        sha256,
      },
    ],
  });

  const start = await worker.fetch(
    new Request("https://api.page-bin.com/api/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PUBLISH_TOKEN}`,
        "Content-Type": "application/json",
        "Content-Length": String(new TextEncoder().encode(startBody).byteLength),
      },
      body: startBody,
    }),
    env,
  );

  expect(start.status).toBe(201);
  const session = (await start.json()) as { id: string; sessionId: string };

  const upload = await worker.fetch(
    new Request(
      `https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/file?path=index.html`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${PUBLISH_TOKEN}`,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes,
      },
    ),
    env,
  );

  expect(upload.status).toBe(200);

  const commit = await worker.fetch(
    new Request(`https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
    }),
    env,
  );

  expect(commit.status).toBe(201);

  return (await commit.json()) as { id: string };
}

describe("shared citation helpers", () => {
  test("parses and formats normalized bounding boxes", () => {
    expect(parseRectSpec("0.1,0.2,0.75,0.15", 3)).toEqual({
      page: 3,
      x: 0.1,
      y: 0.2,
      w: 0.75,
      h: 0.15,
    });
    expect(parseRectSpec("4:0.05,0.1,0.9,0.2")).toEqual({
      page: 4,
      x: 0.05,
      y: 0.1,
      w: 0.9,
      h: 0.2,
    });
    expect(formatRectSpec({ page: 2, x: 0.1, y: 0.25, w: 0.8, h: 0.125 })).toBe(
      "2:0.1,0.25,0.8,0.125",
    );

    expect(parseRectSpec("0.1,0.2,0.5,0.5")).toBeNull(); // missing page
    expect(parseRectSpec("1:-0.1,0.2,0.5,0.5")).toBeNull();
    expect(parseRectSpec("1:0.6,0.2,0.5,0.5")).toBeNull();
    expect(parseRectSpec("0:0.1,0.2,0.5,0.5")).toBeNull();
  });

  test("round-trips stored and stateless citation URLs", () => {
    const base = "https://page-bin.com/p/abcdefghijklmnop/token123";
    const storedUrl = buildCitationUrl(base, "c_abc123XYZ");

    expect(storedUrl).toBe(`${base}?cite=c_abc123XYZ`);

    const parsedStored = parseCitationTargetFromLocation(
      new URL(storedUrl).search,
      new URL(storedUrl).hash,
    );

    expect(parsedStored).toEqual({ kind: "id", id: "c_abc123XYZ" });

    const statelessUrl = buildStatelessCitationUrl(base, {
      page: 8,
      endPage: 9,
      quote: 'the term "function" is a distinct purpose',
      prefix: "for any given product,",
      suffix: "of the product",
      rects: [{ page: 8, x: 0.1, y: 0.2, w: 0.8, h: 0.1 }],
      label: "Section III — Scope",
      note: "Definition of function",
    });

    const parsedStateless = parseCitationTargetFromLocation(
      new URL(statelessUrl).search,
      new URL(statelessUrl).hash,
    );

    expect(parsedStateless).toEqual({
      kind: "inline",
      citation: {
        page: 8,
        endPage: 9,
        quote: 'the term "function" is a distinct purpose',
        prefix: "for any given product,",
        suffix: "of the product",
        rects: [{ page: 8, x: 0.1, y: 0.2, w: 0.8, h: 0.1 }],
        label: "Section III — Scope",
        note: "Definition of function",
      },
    });
    expect(formatPageRange(8)).toBe("p. 8");
    expect(formatPageRange(8, 9)).toBe("pp. 8–9");
  });
});

describe("PDF text matching engine", () => {
  test("matches curly quotes, dashes, ligatures, and whitespace differences", () => {
    const raw =
      "As mentioned above, in this guidance for any given product, the term \u201cfunction\u201d is a distinct\npurpose of the product, which could be the intended use \u2014 or a subset of the intended use \u2014 of the \ufb01nal device.";

    const match = locatePdfQuote(
      raw,
      'the term "function" is a distinct purpose of the product, which could be the intended use - or a subset of the intended use - of the final device.',
    );

    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("exact");
    expect(raw.slice(match!.start, match!.end)).toContain("\u201cfunction\u201d");
    expect(raw.slice(match!.start, match!.end)).toContain("\ufb01nal device.");
  });

  test("disambiguates repeated phrases with prefix and suffix context", () => {
    const raw =
      "Section A: FDA intends to exercise enforcement discretion for low risk tools. Section B: FDA intends to exercise enforcement discretion for medical device data systems.";

    const match = locatePdfQuote(
      raw,
      "FDA intends to exercise enforcement discretion",
      "Section B:",
      "for medical device data systems",
    );

    expect(match).not.toBeNull();
    expect(match!.start).toBeGreaterThan(raw.indexOf("Section B:"));
  });

  test("handles FDA PDF kerning splits, missing EOL spaces, and punctuation spacing via compact pass", () => {
    const raw =
      "On February 2, 2024, FDA published   the final rule to amend   the Quality System (QS) regulationin   21 CFR   p art 820   ( 89 FR 7496 , effective February 2, 2026).";

    const match = locatePdfQuote(
      raw,
      "Quality System (QS) regulation in 21 CFR part 820 (89 FR 7496, effective February 2, 2026)",
    );

    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("compact");
    expect(raw.slice(match!.start, match!.end)).toContain("p art 820");
  });

  test("handles long quotes with embedded superscript footnote numbers via bookend pass", () => {
    const raw =
      "FDA is issuing this guidance to clarify our policy for device software functions14 and mobile medical applications that meet the statutory definition of a device under section 201(h) of the FD&C Act.";

    const match = locatePdfQuote(
      raw,
      "clarify our policy for device software functions and mobile medical applications that meet the statutory definition of a device under section 201(h)",
    );

    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("bookend");
    expect(raw.slice(match!.start, match!.end)).toContain("device software functions14");
  });

  test("relocates printed-page citations to the actual PDF page and matches across page breaks", () => {
    const pages = [
      { page: 1, text: "February 2, 2024 QMSR addendum cover page." },
      { page: 2, text: "Multiple Function Device Products title page." },
      { page: 3, text: "P reface Public Comment" },
      { page: 4, text: "Table of Contents ... III. Scope ......... 4" },
      {
        page: 8,
        text: "4 III. Scope The term “function” is a distinct purpose of the product and may span",
      },
      { page: 9, text: "multiple software modules in a single multiple function device product." },
    ];

    // Agent passed printed page 4 instead of PDF page 8:
    const relocated = locatePdfQuoteAcrossPages(
      pages,
      'The term "function" is a distinct purpose of the product',
      "",
      "",
      4,
    );

    expect(relocated).not.toBeNull();
    expect(relocated?.startPage).toBe(8);
    expect(relocated?.endPage).toBe(8);

    // Multi-page quote spanning page 8 -> page 9:
    const crossPage = locatePdfQuoteAcrossPages(
      pages,
      "distinct purpose of the product and may span multiple software modules in a single",
      "",
      "",
      8,
    );

    expect(crossPage).not.toBeNull();
    expect(crossPage?.startPage).toBe(8);
    expect(crossPage?.endPage).toBe(9);
    expect(crossPage?.spans.length).toBe(2);
    expect(crossPage?.spans[0]?.page).toBe(8);
    expect(crossPage?.spans[1]?.page).toBe(9);
  });
});

describe("worker PDF citations API and viewer", () => {
  test("creates, lists, serves to viewers with ETag/304, revokes on reissue, and deletes citations", async () => {
    const bucket = new SimpleR2Bucket();
    const env = makeEnv(bucket);
    const pdf = await publishPdf(env, "112671.pdf");
    const html = await publishHtml(env);

    // Rejects non-PDF artifacts
    const nonPdf = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${html.id}/citations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PUBLISH_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ page: 1, quote: "Hello" }),
      }),
      env,
    );

    expect(nonPdf.status).toBe(400);

    // Rejects unauthorized publisher requests
    const unauth = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/citations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page: 8, quote: "function" }),
      }),
      env,
    );

    expect(unauth.status).toBe(401);

    // Creates single citation
    const createdRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/citations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PUBLISH_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          page: 8,
          quote: 'the term "function" is a distinct purpose',
          label: "Section III — Scope",
          note: "Core definition",
        }),
      }),
      env,
    );

    expect(createdRes.status).toBe(201);

    const created = (await createdRes.json()) as {
      id: string;
      version: number;
      citation: { id: string; page: number; label: string };
      rev: number;
    };

    expect(created.id).toBe(pdf.id);
    expect(created.citation.id).toMatch(/^c_[A-Za-z0-9_-]+$/);
    expect(created.citation.page).toBe(8);
    expect(created.rev).toBe(1);

    // Creates batch including a scanned-page region highlight
    const batchRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/citations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PUBLISH_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          citations: [
            {
              page: 2,
              rects: [{ page: 2, x: 0.08, y: 0.25, w: 0.84, h: 0.14 }],
              label: "Observation 1",
              note: "Scanned region",
            },
            { page: 10, endPage: 11, quote: "Multi-page passage" },
          ],
        }),
      }),
      env,
    );

    expect(batchRes.status).toBe(201);
    const batch = (await batchRes.json()) as { citations: Array<{ id: string }>; rev: number };

    expect(batch.citations).toHaveLength(2);
    expect(batch.rev).toBe(2);

    // Viewer fetches citations with capability token (no Bearer token)
    const viewerRes = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${pdf.id}/citations/${pdf.token}`),
      env,
    );

    expect(viewerRes.status).toBe(200);
    const etag = viewerRes.headers.get("ETag");

    expect(etag).toBeTruthy();
    const viewerJson = (await viewerRes.json()) as { citations: Array<{ id: string }> };

    expect(viewerJson.citations).toHaveLength(3);

    // Conditional 304
    const notMod = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${pdf.id}/citations/${pdf.token}`, {
        headers: { "If-None-Match": etag! },
      }),
      env,
    );

    expect(notMod.status).toBe(304);

    // Misdirected on api.page-bin.com
    const misdirected = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/citations/${pdf.token}`),
      env,
    );

    expect(misdirected.status).toBe(421);

    // PDF viewer HTML includes citation UI and preserves query+hash on copy
    const htmlRes = await worker.fetch(new Request(`${pdf.url}?cite=${created.citation.id}`), env);

    expect(htmlRes.status).toBe(200);
    const viewerHtml = await htmlRes.text();

    expect(viewerHtml).toContain("pb-cite-toggle");
    expect(viewerHtml).toContain("pb-cite-banner");
    expect(viewerHtml).toContain("pb-cite-panel");
    expect(viewerHtml).toContain("location.search + location.hash");

    // Reissue revokes old viewer citation endpoint
    const reissueRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/reissue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
      }),
      env,
    );

    expect(reissueRes.status).toBe(200);
    const reissued = (await reissueRes.json()) as { url: string };
    const newToken = new URL(reissued.url).pathname.split("/")[3]!;

    const revoked = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${pdf.id}/citations/${pdf.token}`),
      env,
    );

    expect(revoked.status).toBe(404);

    const activeAgain = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${pdf.id}/citations/${newToken}`),
      env,
    );

    expect(activeAgain.status).toBe(200);

    // Delete single citation
    const delRes = await worker.fetch(
      new Request(
        `https://api.page-bin.com/api/artifacts/${pdf.id}/citations/${created.citation.id}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
        },
      ),
      env,
    );

    expect(delRes.status).toBe(200);

    const listAfter = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}/citations`, {
        headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
      }),
      env,
    );

    expect(((await listAfter.json()) as { citations: unknown[] }).citations).toHaveLength(2);

    // Artifact deletion cleans up citations.json
    const deleteArtifact = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pdf.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${PUBLISH_TOKEN}` },
      }),
      env,
    );

    expect(deleteArtifact.status).toBe(200);
    expect(bucket.objects.has(`artifacts/${pdf.id}/citations.json`)).toBe(false);
  });
});

describe("CLI pagebin cite commands", () => {
  const tempDirs: string[] = [];

  afterAll(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function spawnCli(
    args: string[],
    envOverrides: Record<string, string>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["bun", "src/cli.ts", ...args], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        PAGEBIN_CONFIG: join(tmpdir(), "pagebin-nonexistent-test-config"),
        ...envOverrides,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return { exitCode, stdout, stderr };
  }

  test("publishes a PDF and creates, batches, lists, stateless-links, and deletes citations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pagebin-cite-cli-"));

    tempDirs.push(dir);
    const pdfPath = join(dir, "fda-guidance.pdf");
    const batchPath = join(dir, "batch.json");
    const receiptsPath = join(dir, "receipts.json");

    await writeFile(pdfPath, "%PDF-1.7 test content");
    await writeFile(
      batchPath,
      JSON.stringify([
        { page: 4, quote: "First batch quote", label: "Batch 1" },
        {
          page: 2,
          rects: [{ page: 2, x: 0.1, y: 0.2, w: 0.8, h: 0.12 }],
          label: "Scanned Box",
        },
      ]),
    );

    const bucket = new SimpleR2Bucket();
    let origin = "";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        return worker.fetch(req, {
          ARTIFACTS: bucket as never,
          PAGEBIN_PUBLISH_TOKEN: PUBLISH_TOKEN,
          PAGEBIN_PUBLIC_ORIGIN: origin,
        });
      },
    });

    origin = `http://127.0.0.1:${server.port}`;

    try {
      const cliEnv = {
        PAGEBIN_ENDPOINT: origin,
        PAGEBIN_PUBLISH_TOKEN: PUBLISH_TOKEN,
        PAGEBIN_RECEIPTS_PATH: receiptsPath,
      };

      const pub = await spawnCli(["publish", pdfPath, "--json", "--endpoint", origin], cliEnv);

      expect(pub.exitCode).toBe(0);
      const published = JSON.parse(pub.stdout) as { id: string; url: string };

      // Create single citation by local file path (resolved via receipt!)
      const createSingle = await spawnCli(
        [
          "cite",
          pdfPath,
          "--page",
          "8",
          "--quote",
          "the term function is a distinct purpose",
          "--label",
          "Section III",
          "--note",
          "Key definition",
          "--endpoint",
          origin,
        ],
        cliEnv,
      );

      expect(createSingle.exitCode).toBe(0);
      const citeUrl = createSingle.stdout.trim();

      expect(citeUrl.startsWith(`${published.url}?cite=c_`)).toBe(true);
      const citeId = new URL(citeUrl).searchParams.get("cite")!;

      // Create batch citations
      const createBatch = await spawnCli(
        ["cite", pdfPath, "--batch", batchPath, "--json", "--endpoint", origin],
        cliEnv,
      );

      expect(createBatch.exitCode).toBe(0);

      const batchOut = JSON.parse(createBatch.stdout) as {
        citations: Array<{ id: string; url: string }>;
      };

      expect(batchOut.citations).toHaveLength(2);
      expect(batchOut.citations[0]!.url).toBe(`${published.url}?cite=${batchOut.citations[0]!.id}`);

      // List citations
      const listed = await spawnCli(
        ["cite", "list", pdfPath, "--json", "--endpoint", origin],
        cliEnv,
      );

      expect(listed.exitCode).toBe(0);

      const listOut = JSON.parse(listed.stdout) as {
        citations: Array<{ id: string; url: string }>;
      };

      expect(listOut.citations).toHaveLength(3);

      // Stateless deep link (no server write, no token needed!)
      const stateless = await spawnCli(
        [
          "cite",
          published.url,
          "--page",
          "8-9",
          "--quote",
          "spans two pages",
          "--rect",
          "0.1,0.2,0.7,0.1",
          "--stateless",
        ],
        { PAGEBIN_RECEIPTS_PATH: receiptsPath },
      );

      expect(stateless.exitCode).toBe(0);
      const statelessUrl = new URL(stateless.stdout.trim());

      expect(statelessUrl.origin + statelessUrl.pathname).toBe(published.url);
      expect(statelessUrl.hash).toContain("page=8");
      expect(statelessUrl.hash).toContain("endPage=9");
      expect(statelessUrl.hash).toContain("quote=spans+two+pages");
      expect(statelessUrl.hash).toContain("rect=8%3A0.1%2C0.2%2C0.7%2C0.1");

      // Delete citation
      const deleted = await spawnCli(
        ["cite", "delete", pdfPath, citeId, "--json", "--endpoint", origin],
        cliEnv,
      );

      expect(deleted.exitCode).toBe(0);
      expect(JSON.parse(deleted.stdout)).toMatchObject({ deleted: true, id: citeId });

      // Help and skill include cite
      const help = await spawnCli(["cite", "--help"], {});

      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("pagebin cite");

      const skill = await spawnCli(["skill"], {});

      expect(skill.exitCode).toBe(0);
      expect(skill.stdout).toContain("## PDF citations");
    } finally {
      server.stop(true);
    }
  });
});
