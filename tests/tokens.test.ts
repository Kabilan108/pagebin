import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { mintSessionCookie, type AuthEnv } from "../worker/auth";
import worker from "../worker/index";
import {
  TOKENS_STORE_KEY,
  TokenStoreConflictError,
  TokenValidationError,
  createToken,
  handleMobileExchange,
  handleTokenManagementRoute,
  listTokens,
  revokeToken,
  verifyBearerToken,
  type PublicTokenRecord,
  type StoredTokenRecord,
  type TokenStore,
} from "../worker/tokens";

interface StoredObject {
  text: string;
  etag: string;
  contentType?: string;
}

interface PauseControl {
  started: Promise<void>;
  release: () => void;
}

interface BucketPause {
  onStart: () => void;
  release: Promise<void>;
}

interface PausePair {
  pause: BucketPause;
  control: PauseControl;
}

function createPause(): PausePair {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  return {
    pause: {
      onStart: () => started.resolve(),
      release: released.promise,
    },
    control: {
      started: started.promise,
      release: () => released.resolve(),
    },
  };
}

class FakeR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  getCount = 0;
  putCount = 0;
  pauseBeforeNextPut: BucketPause | null = null;
  alwaysFailConditionalPut = false;
  private etagCounter = 0;

  async get(key: string): Promise<{ etag: string; text: () => Promise<string> } | null> {
    this.getCount += 1;
    const entry = this.objects.get(key);

    if (!entry) {
      return null;
    }

    return {
      etag: entry.etag,
      text: async () => entry.text,
    };
  }

  async put(
    key: string,
    value: string,
    options: {
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    } = {},
  ): Promise<{ etag: string } | null> {
    this.putCount += 1;

    if (options.onlyIf && this.pauseBeforeNextPut) {
      const pause = this.pauseBeforeNextPut;

      this.pauseBeforeNextPut = null;
      pause.onStart();
      await pause.release;
    }

    if (this.alwaysFailConditionalPut && options.onlyIf) {
      return null;
    }

    const existing = this.objects.get(key);

    if (options.onlyIf?.etagMatches !== undefined) {
      if (!existing || existing.etag !== options.onlyIf.etagMatches) {
        return null;
      }
    }

    if (options.onlyIf?.etagDoesNotMatch === "*" && existing) {
      return null;
    }

    this.etagCounter += 1;
    const etag = `etag-${this.etagCounter}`;

    this.objects.set(key, {
      text: value,
      etag,
      ...(options.httpMetadata?.contentType
        ? { contentType: options.httpMetadata.contentType }
        : {}),
    });

    return { etag };
  }

  asR2Bucket(): R2Bucket {
    return this as never;
  }

  readRawStore(): TokenStore {
    const raw = this.objects.get(TOKENS_STORE_KEY);

    if (!raw) {
      throw new Error("Token store was not written.");
    }

    return JSON.parse(raw.text) as TokenStore;
  }
}

const BASE_TIME = Date.parse("2026-10-10T12:00:00.000Z");

describe("worker/tokens core operations", () => {
  test("creates cli and device tokens with expected prefixes and hides hash/plaintext from listTokens", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const cli = await createToken(bucket, {
      name: "  Laptop CLI  ",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME,
    });

    const device = await createToken(bucket, {
      name: "Pixel Phone",
      kind: "device",
      scopes: ["admin", "publish"],
      expiresInDays: 30,
      now: BASE_TIME + 1000,
    });

    expect(cli.token).toMatch(/^pb_cli_[A-Za-z0-9_-]{43}$/);
    expect(cli.record.name).toBe("Laptop CLI");
    expect(cli.record.kind).toBe("cli");
    expect(cli.record.prefix).toBe(cli.token.slice(0, "pb_cli_".length + 8));
    expect(cli.record.scopes).toEqual(["publish"]);
    expect(cli.record.expiresAt).toBeNull();
    expect(cli.record.revokedAt).toBeNull();
    expect("tokenHash" in cli.record).toBe(false);

    expect(device.token).toMatch(/^pb_dev_[A-Za-z0-9_-]{43}$/);
    expect(device.record.kind).toBe("device");
    expect(device.record.prefix).toBe(device.token.slice(0, "pb_dev_".length + 8));
    expect(device.record.scopes).toEqual(["admin", "publish"]);
    expect(device.record.expiresAt).toBe(
      new Date(BASE_TIME + 1000 + 30 * 24 * 60 * 60 * 1000).toISOString(),
    );
    expect("tokenHash" in device.record).toBe(false);

    const rawStore = fakeBucket.readRawStore();

    expect(rawStore.version).toBe(1);
    expect(rawStore.tokens).toHaveLength(2);
    expect(fakeBucket.objects.get(TOKENS_STORE_KEY)?.text).not.toContain(cli.token);
    expect(fakeBucket.objects.get(TOKENS_STORE_KEY)?.text).not.toContain(device.token);

    const expectedCliHash = createHash("sha256").update(cli.token).digest("hex");

    expect(rawStore.tokens[0]?.tokenHash).toBe(expectedCliHash);

    const listed = await listTokens(bucket);

    expect(listed).toEqual([cli.record, device.record]);

    for (const item of listed) {
      expect("tokenHash" in item).toBe(false);
    }
  });

  test("enforces scopes and fast-rejects non-prefixed tokens without hitting R2", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const publishOnly = await createToken(bucket, {
      name: "CI Publisher",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME,
    });

    const adminOnly = await createToken(bucket, {
      name: "Admin Tool",
      kind: "cli",
      scopes: ["admin"],
      now: BASE_TIME,
    });

    const both = await createToken(bucket, {
      name: "Mobile Device",
      kind: "device",
      scopes: ["admin", "publish"],
      now: BASE_TIME,
    });

    const getsBeforeFastReject = fakeBucket.getCount;

    expect(await verifyBearerToken(bucket, "legacy-static-publish-token", "publish")).toBeNull();
    expect(await verifyBearerToken(bucket, "", "admin")).toBeNull();
    expect(await verifyBearerToken(bucket, "pb_other_abcdef", "publish")).toBeNull();
    expect(fakeBucket.getCount).toBe(getsBeforeFastReject);

    expect(await verifyBearerToken(bucket, publishOnly.token, "publish", BASE_TIME)).toEqual(
      publishOnly.record,
    );
    expect(await verifyBearerToken(bucket, publishOnly.token, "admin", BASE_TIME)).toBeNull();

    expect(await verifyBearerToken(bucket, adminOnly.token, "admin", BASE_TIME)).toEqual(
      adminOnly.record,
    );
    expect(await verifyBearerToken(bucket, adminOnly.token, "publish", BASE_TIME)).toBeNull();

    expect(await verifyBearerToken(bucket, both.token, "publish", BASE_TIME)).toEqual(both.record);
    expect(await verifyBearerToken(bucket, both.token, "admin", BASE_TIME)).toEqual(both.record);
  });

  test("enforces token expiration for past, boundary, future, and null expiry", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const expiring = await createToken(bucket, {
      name: "Short Lived",
      kind: "cli",
      scopes: ["publish"],
      expiresInDays: 7,
      now: BASE_TIME,
    });

    const permanent = await createToken(bucket, {
      name: "Permanent",
      kind: "cli",
      scopes: ["publish"],
      expiresInDays: null,
      now: BASE_TIME,
    });

    const expiresAtMs = Date.parse(expiring.record.expiresAt!);

    expect(await verifyBearerToken(bucket, expiring.token, "publish", expiresAtMs - 1)).toEqual(
      expiring.record,
    );
    expect(await verifyBearerToken(bucket, expiring.token, "publish", expiresAtMs)).toBeNull();
    expect(
      await verifyBearerToken(bucket, expiring.token, "publish", expiresAtMs + 60_000),
    ).toBeNull();

    expect(
      await verifyBearerToken(bucket, permanent.token, "publish", expiresAtMs + 365 * 86_400_000),
    ).toEqual(permanent.record);
  });

  test("revokes tokens immediately and is idempotent", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const created = await createToken(bucket, {
      name: "Workstation",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME,
    });

    const revokeTime = BASE_TIME + 5_000;
    const first = await revokeToken(bucket, created.record.id, revokeTime);

    expect(first.revoked).toBe(true);
    expect(first.record?.revokedAt).toBe(new Date(revokeTime).toISOString());
    expect(await verifyBearerToken(bucket, created.token, "publish", revokeTime)).toBeNull();

    const putsAfterFirstRevoke = fakeBucket.putCount;
    const second = await revokeToken(bucket, created.record.id, revokeTime + 60_000);

    expect(second.revoked).toBe(true);
    expect(second.record?.revokedAt).toBe(new Date(revokeTime).toISOString());
    expect(fakeBucket.putCount).toBe(putsAfterFirstRevoke);

    const missing = await revokeToken(bucket, "does-not-exist", revokeTime);

    expect(missing).toEqual({ revoked: false });
    expect(fakeBucket.putCount).toBe(putsAfterFirstRevoke);
  });

  test("retries conditional R2 ETag writes so concurrent createToken calls preserve both tokens", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const { pause, control } = createPause();

    fakeBucket.pauseBeforeNextPut = pause;

    const firstCreate = createToken(bucket, {
      name: "First Concurrent Token",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME,
    });

    await control.started;

    const secondCreate = createToken(bucket, {
      name: "Second Concurrent Token",
      kind: "device",
      scopes: ["admin", "publish"],
      now: BASE_TIME + 1_000,
    });

    const secondResult = await secondCreate;

    control.release();
    const firstResult = await firstCreate;

    const listed = await listTokens(bucket);

    expect(listed.map((record) => record.id).sort()).toEqual(
      [firstResult.record.id, secondResult.record.id].sort(),
    );
    expect(await verifyBearerToken(bucket, firstResult.token, "publish", BASE_TIME)).toEqual(
      firstResult.record,
    );
    expect(await verifyBearerToken(bucket, secondResult.token, "admin", BASE_TIME)).toEqual(
      secondResult.record,
    );
    // First attempt failed conditional write (1) + second succeeded (1) + first retry succeeded (1) = 3 puts
    expect(fakeBucket.putCount).toBe(3);
  });

  test("retries conditional R2 ETag writes across concurrent createToken and revokeToken", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const existing = await createToken(bucket, {
      name: "Existing Token",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME,
    });

    const { pause, control } = createPause();

    fakeBucket.pauseBeforeNextPut = pause;

    const revokePromise = revokeToken(bucket, existing.record.id, BASE_TIME + 5_000);

    await control.started;

    const created = await createToken(bucket, {
      name: "New Token During Revoke",
      kind: "cli",
      scopes: ["publish"],
      now: BASE_TIME + 6_000,
    });

    control.release();
    const revoked = await revokePromise;

    expect(revoked.revoked).toBe(true);
    expect(
      await verifyBearerToken(bucket, existing.token, "publish", BASE_TIME + 10_000),
    ).toBeNull();
    expect(await verifyBearerToken(bucket, created.token, "publish", BASE_TIME + 10_000)).toEqual(
      created.record,
    );
  });

  test("throws TokenStoreConflictError after exhausting bounded retries", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    fakeBucket.alwaysFailConditionalPut = true;

    await expect(
      createToken(bucket, {
        name: "Always Conflicts",
        kind: "cli",
        scopes: ["publish"],
        now: BASE_TIME,
      }),
    ).rejects.toBeInstanceOf(TokenStoreConflictError);
    expect(fakeBucket.putCount).toBe(4);
  });

  test("does not retry a put that throws, because it may have committed", async () => {
    const fakeBucket = new FakeR2Bucket();
    const put = fakeBucket.put.bind(fakeBucket);

    fakeBucket.put = async (...args) => {
      await put(...args);

      throw new Error("connection lost");
    };

    await expect(
      createToken(fakeBucket.asR2Bucket(), {
        name: "Ambiguous",
        kind: "cli",
        scopes: ["publish"],
      }),
    ).rejects.toThrow(`Failed to write ${TOKENS_STORE_KEY} to R2.`);
    expect(fakeBucket.putCount).toBe(1);
    expect(fakeBucket.readRawStore().tokens).toHaveLength(1);
  });

  test("keeps stored token fields this version does not know", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();
    const { record } = await createToken(bucket, { name: "A", kind: "cli", scopes: ["publish"] });
    const store = fakeBucket.readRawStore();

    await fakeBucket.put(
      TOKENS_STORE_KEY,
      JSON.stringify({
        ...store,
        tokens: store.tokens.map((token) => ({ ...token, lastUsedAt: "2026-12-01T00:00:00.000Z" })),
      }),
    );
    await revokeToken(bucket, record.id);

    expect(fakeBucket.readRawStore().tokens[0]).toMatchObject({
      id: record.id,
      lastUsedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  test("refuses to overwrite a corrupt token store", async () => {
    for (const text of ["{bad", '{"version":2,"tokens":[]}', '{"version":1,"tokens":[{}]}']) {
      const fakeBucket = new FakeR2Bucket();

      await fakeBucket.put(TOKENS_STORE_KEY, text);
      await expect(
        createToken(fakeBucket.asR2Bucket(), { name: "A", kind: "cli", scopes: ["publish"] }),
      ).rejects.toThrow("Stored token file in R2");
      expect(fakeBucket.objects.get(TOKENS_STORE_KEY)?.text).toBe(text);
    }
  });

  test("validates name, scopes, and expiresInDays", async () => {
    const bucket = new FakeR2Bucket().asR2Bucket();

    await expect(
      createToken(bucket, { name: "   ", kind: "cli", scopes: ["publish"] }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "a".repeat(81), kind: "cli", scopes: ["publish"] }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "bad\nname", kind: "cli", scopes: ["publish"] }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "ok", kind: "cli", scopes: [] }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "ok", kind: "cli", scopes: ["publish", "publish"] }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "ok", kind: "cli", scopes: ["publish"], expiresInDays: 0 }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "ok", kind: "cli", scopes: ["publish"], expiresInDays: 3651 }),
    ).rejects.toBeInstanceOf(TokenValidationError);
    await expect(
      createToken(bucket, { name: "ok", kind: "cli", scopes: ["publish"], expiresInDays: 1.5 }),
    ).rejects.toBeInstanceOf(TokenValidationError);
  });
});

describe("handleTokenManagementRoute", () => {
  test("lists, creates, and revokes tokens over dashboard API routes", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const unmatched = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/other"),
      bucket,
      "/api/dashboard/other",
    );

    expect(unmatched).toBeNull();

    const emptyList = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", { method: "GET" }),
      bucket,
      "/api/dashboard/tokens",
    );

    expect(emptyList?.status).toBe(200);
    expect(emptyList?.headers.get("Cache-Control")).toBe(
      "private, max-age=0, no-store, no-transform",
    );
    expect(await emptyList?.json()).toEqual({ tokens: [] });

    const createdResponse = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Deploy Bot",
          kind: "cli",
          scopes: ["publish"],
          expiresInDays: 90,
        }),
      }),
      bucket,
      "/api/dashboard/tokens",
    );

    expect(createdResponse?.status).toBe(201);

    const createdBody = (await createdResponse?.json()) as {
      token: string;
      record: Omit<StoredTokenRecord, "tokenHash">;
    };

    expect(createdBody.token.startsWith("pb_cli_")).toBe(true);
    expect(createdBody.record.name).toBe("Deploy Bot");
    expect("tokenHash" in createdBody.record).toBe(false);

    const listAfterCreate = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", { method: "GET" }),
      bucket,
      "/api/dashboard/tokens",
    );

    expect(await listAfterCreate?.json()).toEqual({ tokens: [createdBody.record] });

    const deletePath = `/api/dashboard/tokens/${encodeURIComponent(createdBody.record.id)}`;

    const deletedResponse = await handleTokenManagementRoute(
      new Request(`https://admin.page-bin.com${deletePath}`, { method: "DELETE" }),
      bucket,
      deletePath,
    );

    expect(deletedResponse?.status).toBe(200);

    const deletedBody = (await deletedResponse?.json()) as {
      revoked: boolean;
      record: Omit<StoredTokenRecord, "tokenHash">;
    };

    expect(deletedBody.revoked).toBe(true);
    expect(deletedBody.record.revokedAt).not.toBeNull();

    const missingDelete = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/tokens/missing-id", {
        method: "DELETE",
      }),
      bucket,
      "/api/dashboard/tokens/missing-id",
    );

    expect(missingDelete?.status).toBe(404);

    const badCreate = await handleTokenManagementRoute(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Bad", scopes: ["unknown"] }),
      }),
      bucket,
      "/api/dashboard/tokens",
    );

    expect(badCreate?.status).toBe(400);
  });

  test("names the invalid field when creating a token", async () => {
    const valid = { name: "Token", scopes: ["publish"] };

    const cases: [body: unknown, message: string][] = [
      [[], "Request body must be a JSON object."],
      [{ scopes: ["publish"] }, "name must be a string."],
      [{ ...valid, name: 1 }, "name must be a string."],
      [{ ...valid, kind: "browser" }, 'kind must be "cli" or "device".'],
      [{ name: "Token" }, 'scopes must be an array of "publish" and/or "admin".'],
      [{ ...valid, scopes: ["root"] }, 'scopes must be an array of "publish" and/or "admin".'],
      [{ ...valid, scopes: [] }, "Token scopes must be a non-empty array."],
      [{ ...valid, scopes: ["admin", "admin"] }, "Token scopes must be unique."],
      [{ ...valid, expiresInDays: "5" }, "expiresInDays must be a number or null."],
      [
        { ...valid, expiresInDays: 0 },
        "expiresInDays must be null or an integer between 1 and 3650.",
      ],
      [
        { ...valid, extra: true },
        "Request body may only contain name, kind, scopes, and expiresInDays.",
      ],
    ];

    for (const [body, message] of cases) {
      const response = await handleTokenManagementRoute(
        new Request("https://admin.page-bin.com/api/dashboard/tokens", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        new FakeR2Bucket().asR2Bucket(),
        "/api/dashboard/tokens",
      );

      expect(response?.status).toBe(400);
      expect(await response?.json()).toEqual({ error: message });
    }
  });
});

describe("handleMobileExchange", () => {
  test("mints a device token with admin+publish scopes and default 180-day expiry", async () => {
    const fakeBucket = new FakeR2Bucket();
    const bucket = fakeBucket.asR2Bucket();

    const response = await handleMobileExchange(
      new Request("https://admin.page-bin.com/auth/mobile/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idToken: "valid-google-id-token",
          deviceName: "Tony Pixel 9",
        }),
      }),
      bucket,
      {
        verifyIdToken: async (idToken) =>
          idToken === "valid-google-id-token"
            ? { sub: "google-sub-1", email: "tony@example.com", email_verified: true }
            : null,
        isAllowedAdmin: (claims) =>
          claims.email === "tony@example.com" && claims.email_verified === true,
      },
    );

    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe(
      "private, max-age=0, no-store, no-transform",
    );

    const body = (await response.json()) as {
      token: string;
      record: Omit<StoredTokenRecord, "tokenHash">;
    };

    expect(body.token).toMatch(/^pb_dev_[A-Za-z0-9_-]{43}$/);
    expect(body.record.name).toBe("Tony Pixel 9");
    expect(body.record.kind).toBe("device");
    expect(body.record.scopes).toEqual(["admin", "publish"]);
    expect(body.record.expiresAt).not.toBeNull();

    const lifetimeDays =
      (Date.parse(body.record.expiresAt!) - Date.parse(body.record.createdAt)) /
      (24 * 60 * 60 * 1000);

    expect(lifetimeDays).toBe(180);

    expect(await verifyBearerToken(bucket, body.token, "admin")).toEqual(body.record);
    expect(await verifyBearerToken(bucket, body.token, "publish")).toEqual(body.record);
  });

  test("returns 401 when ID token verification fails", async () => {
    const bucket = new FakeR2Bucket().asR2Bucket();

    const response = await handleMobileExchange(
      new Request("https://admin.page-bin.com/auth/mobile/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "bad-token", deviceName: "Phone" }),
      }),
      bucket,
      {
        verifyIdToken: async () => null,
        isAllowedAdmin: () => true,
      },
    );

    expect(response.status).toBe(401);
  });

  test("returns 403 when verified account is not an allowlisted admin", async () => {
    const bucket = new FakeR2Bucket().asR2Bucket();

    const response = await handleMobileExchange(
      new Request("https://admin.page-bin.com/auth/mobile/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: "valid-non-admin", deviceName: "Phone" }),
      }),
      bucket,
      {
        verifyIdToken: async () => ({ sub: "someone-else", email: "other@example.com" }),
        isAllowedAdmin: () => false,
      },
    );

    expect(response.status).toBe(403);
  });

  test("returns 400 for malformed bodies before calling verifyIdToken", async () => {
    const bucket = new FakeR2Bucket().asR2Bucket();
    let verifyCalls = 0;

    const deps = {
      verifyIdToken: async () => {
        verifyCalls += 1;

        return { sub: "sub" };
      },
      isAllowedAdmin: () => true,
    };

    const invalidPayloads = [
      "{not-json",
      JSON.stringify("string-body"),
      JSON.stringify({ idToken: "", deviceName: "Phone" }),
      JSON.stringify({ idToken: "tok", deviceName: "   " }),
      JSON.stringify({ idToken: "tok", deviceName: "Phone", expiresInDays: 3651 }),
      JSON.stringify({ idToken: "tok", deviceName: "Phone", extra: true }),
    ];

    for (const payload of invalidPayloads) {
      const response = await handleMobileExchange(
        new Request("https://admin.page-bin.com/auth/mobile/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
        }),
        bucket,
        deps,
      );

      expect(response.status).toBe(400);
    }

    expect(verifyCalls).toBe(0);
  });
});

interface WorkerStoredObject {
  bytes: ArrayBuffer;
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType?: string };
  etag: string;
  uploaded: Date;
}

class WorkerMemoryR2Bucket {
  readonly objects = new Map<string, WorkerStoredObject>();
  private etagCounter = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
    options: {
      customMetadata?: Record<string, string>;
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    } = {},
  ): Promise<{ etag: string } | null> {
    if (options.onlyIf?.etagMatches && this.objects.get(key)?.etag !== options.onlyIf.etagMatches) {
      return null;
    }

    if (options.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) {
      return null;
    }

    const bytes = await toWorkerArrayBuffer(value);
    this.etagCounter += 1;
    const etag = `etag-${this.etagCounter}`;

    this.objects.set(key, {
      bytes,
      ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
      ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
      etag,
      uploaded: new Date(),
    });

    return { etag };
  }

  async head(key: string) {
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

  async get(key: string) {
    const object = this.objects.get(key);

    if (!object) {
      return null;
    }

    return {
      arrayBuffer: async () => object.bytes,
      body: new Response(object.bytes).body,
      etag: object.etag,
      httpEtag: `"${object.etag}"`,
      size: object.bytes.byteLength,
      text: async () => new TextDecoder().decode(object.bytes),
      ...(object.customMetadata ? { customMetadata: object.customMetadata } : {}),
      ...(object.httpMetadata ? { httpMetadata: object.httpMetadata } : {}),
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async list(options: { cursor?: string; prefix?: string } = {}) {
    const objects = [...this.objects.keys()]
      .filter((key) => !options.prefix || key.startsWith(options.prefix))
      .sort()
      .map((key) => ({
        key,
        uploaded: this.objects.get(key)?.uploaded ?? new Date(0),
        etag: this.objects.get(key)?.etag ?? "",
      }));

    return { objects, truncated: false };
  }
}

async function toWorkerArrayBuffer(
  value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
): Promise<ArrayBuffer> {
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);

    return copy.buffer;
  }

  if (ArrayBuffer.isView(value)) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));

    return copy.buffer;
  }

  if (value instanceof ReadableStream) {
    return new Response(value).arrayBuffer();
  }

  return value;
}

interface WorkerTokenEnv extends Omit<AuthEnv, "ARTIFACTS"> {
  ARTIFACTS: WorkerMemoryR2Bucket;
  PAGEBIN_MAX_BYTES?: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
  PAGEBIN_STAGE_ADMIN?: string;
  PAGEBIN_DEV_ADMIN_HOSTNAMES?: string;
  PAGEBIN_GOOGLE_MOBILE_CLIENT_IDS?: string;
}

const TEST_SESSION_SECRET = "0123456789abcdef0123456789abcdef";

const TEST_WEB_CLIENT_ID = "pagebin-web.apps.googleusercontent.com";

const TEST_ANDROID_CLIENT_ID = "pagebin-android.apps.googleusercontent.com";

interface WorkerTokenFixture {
  bucket: WorkerMemoryR2Bucket;
  env: WorkerTokenEnv;
}

function createWorkerEnv(overrides: Partial<WorkerTokenEnv> = {}): WorkerTokenFixture {
  const bucket = new WorkerMemoryR2Bucket();

  const env: WorkerTokenEnv = {
    ARTIFACTS: bucket,
    PAGEBIN_MAX_BYTES: "10485760",
    PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
    PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.pagebin-usercontent.com",
    PAGEBIN_SESSION_SECRET: TEST_SESSION_SECRET,
    PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com",
    PAGEBIN_GOOGLE_CLIENT_ID: TEST_WEB_CLIENT_ID,
    PAGEBIN_GOOGLE_MOBILE_CLIENT_IDS: TEST_ANDROID_CLIENT_ID,
    PAGEBIN_ADMIN_GOOGLE_EMAILS: "owner@example.com",
    ...overrides,
  };

  return { bucket, env };
}

async function mintAdminCookieHeader(env: WorkerTokenEnv): Promise<string> {
  const setCookie = await mintSessionCookie(
    new Request("https://admin.page-bin.com/"),
    env as never,
    {
      sub: "owner-google-sub",
      email: "owner@example.com",
    },
  );

  return setCookie.split(";")[0] ?? "";
}

async function generateRsaKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);

  return { keyPair, publicJwk };
}

async function signGoogleJwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>,
  corruptSignature = false,
): Promise<string> {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${body}`;

  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );

  if (corruptSignature) {
    signature[0] = (signature[0] ?? 0) ^ 1;
  }

  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}

function htmlUploadForm(html: string, filename: string): FormData {
  const form = new FormData();
  form.set("file", new File([html], filename, { type: "text/html" }));

  return form;
}

describe("worker revocable token & mobile exchange integration", () => {
  test("runs full CLI and dashboard lifecycle with PAGEBIN_PUBLISH_TOKEN unset", async () => {
    const { env } = createWorkerEnv();
    const cookie = await mintAdminCookieHeader(env);

    // Verify dashboard HTML includes API keys UI and preserves exact CSP.
    const dashRes = await worker.fetch(
      new Request("https://admin.page-bin.com/", { headers: { Cookie: cookie } }),
      env as never,
    );

    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );

    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain('id="accountSettingsBtn"');
    expect(dashHtml).toContain('id="accountModal"');
    expect(dashHtml).toContain('id="keysPanel"');
    expect(dashHtml).toContain("/api/dashboard/tokens");

    // Cookie-authenticated POST/DELETE on /api/dashboard/tokens require X-PageBin-Dashboard: 1.
    const csrfPostRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "CSRF Blocked", scopes: ["publish"] }),
      }),
      env as never,
    );

    expect(csrfPostRes.status).toBe(403);

    // Create a publish-only CLI key via cookie-authenticated dashboard.
    const createRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ name: "Workstation CLI", kind: "cli", scopes: ["publish"] }),
      }),
      env as never,
    );

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { token: string; record: PublicTokenRecord };
    expect(created.token.startsWith("pb_cli_")).toBe(true);
    expect("tokenHash" in created.record).toBe(false);

    // Cookie-authenticated DELETE without X-PageBin-Dashboard: 1 returns 403.
    const csrfDeleteRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/tokens/${encodeURIComponent(created.record.id)}`,
        {
          method: "DELETE",
          headers: { Cookie: cookie },
        },
      ),
      env as never,
    );

    expect(csrfDeleteRes.status).toBe(403);

    // GET /api/dashboard/tokens never leaks plaintext token or tokenHash.
    const listTokensRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        headers: { Cookie: cookie },
      }),
      env as never,
    );

    expect(listTokensRes.status).toBe(200);
    const listTokensText = await listTokensRes.text();
    expect(listTokensText).not.toContain(created.token);
    expect(listTokensText).not.toContain("tokenHash");

    // Publish-only CLI key is rejected on dashboard endpoints (401).
    for (const path of ["/api/dashboard/artifacts", "/api/dashboard/tokens"]) {
      const denied = await worker.fetch(
        new Request(`https://admin.page-bin.com${path}`, {
          headers: { Authorization: `Bearer ${created.token}` },
        }),
        env as never,
      );

      expect(denied.status).toBe(401);
    }

    // Even when a valid cookie is also sent, an invalid/wrong-scope Bearer token fails closed.
    const mixedDenied = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        headers: {
          Cookie: cookie,
          Authorization: `Bearer ${created.token}`,
        },
      }),
      env as never,
    );

    expect(mixedDenied.status).toBe(401);

    // Login-link endpoints return 404 when PAGEBIN_PUBLISH_TOKEN is unset.
    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/auth/login-link", {
            method: "POST",
            headers: { Authorization: `Bearer ${created.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await worker.fetch(
          new Request(
            "https://admin.page-bin.com/auth/redeem?id=abcdefghijklmnop&token=1234567890123456",
          ),
          env as never,
        )
      ).status,
    ).toBe(404);

    // Even when PAGEBIN_PUBLISH_TOKEN IS set, a pb_cli_ token cannot mint a login link.
    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/auth/login-link", {
            method: "POST",
            headers: { Authorization: `Bearer ${created.token}` },
          }),
          { ...env, PAGEBIN_PUBLISH_TOKEN: "static-bootstrap-secret" } as never,
        )
      ).status,
    ).toBe(401);

    // Publisher API lifecycle with pb_cli_ token and PAGEBIN_PUBLISH_TOKEN unset:
    // 1. Publish
    const publishRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/publish", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "Content-Length": "512",
        },
        body: htmlUploadForm("<!doctype html><h1>v1</h1>", "report.html"),
      }),
      env as never,
    );

    expect(publishRes.status).toBe(201);
    const published = (await publishRes.json()) as { id: string; url: string };

    // 2. List
    const listRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/artifacts", {
        headers: { Authorization: `Bearer ${created.token}` },
      }),
      env as never,
    );

    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { artifacts: Array<{ id: string }> };
    expect(listed.artifacts.map((a) => a.id)).toContain(published.id);

    // 3. Update content (creates v2)
    const updateRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${published.id}/content`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "Content-Length": "512",
        },
        body: htmlUploadForm("<!doctype html><h1>v2</h1>", "report.html"),
      }),
      env as never,
    );

    expect(updateRes.status).toBe(200);

    // 4. API Reissue
    const apiReissueRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${created.token}` },
      }),
      env as never,
    );

    expect(apiReissueRes.status).toBe(200);

    // Dashboard mutations ALSO succeed with PAGEBIN_PUBLISH_TOKEN unset:
    // 5. Dashboard reissue
    const dashReissueRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${published.id}/reissue`, {
        method: "POST",
        headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    expect(dashReissueRes.status).toBe(200);
    const reissued = (await dashReissueRes.json()) as { url: string };
    const reissuedToken = new URL(reissued.url).pathname.split("/")[3]!;

    // 6. Dashboard rollback
    const dashRollbackRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${published.id}/rollback`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      env as never,
    );

    expect(dashRollbackRes.status).toBe(200);
    expect(await dashRollbackRes.json()).toMatchObject({ version: 1 });

    // 7. Viewer owner rollback on page-bin.com with PAGEBIN_PUBLISH_TOKEN unset
    const viewerRollbackRes = await worker.fetch(
      new Request(`https://page-bin.com/api/artifacts/${published.id}/rollback/${reissuedToken}`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ version: 2 }),
      }),
      env as never,
    );

    expect(viewerRollbackRes.status).toBe(200);
    expect(await viewerRollbackRes.json()).toMatchObject({ version: 2 });

    // 8. Dashboard review update
    const dashReviewRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${published.id}/review`, {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ review: true, reviewMode: "shared" }),
      }),
      env as never,
    );

    expect(dashReviewRes.status).toBe(200);
    expect(await dashReviewRes.json()).toMatchObject({ review: true, reviewMode: "shared" });

    // 9. Dashboard delete
    const dashDeleteRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${published.id}`, {
        method: "DELETE",
        headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    expect(dashDeleteRes.status).toBe(200);

    // 10. Publish another artifact and delete via API with pb_cli_ token
    const publish2Res = await worker.fetch(
      new Request("https://api.page-bin.com/api/publish", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created.token}`,
          "Content-Length": "512",
        },
        body: htmlUploadForm("<!doctype html><h1>second</h1>", "second.html"),
      }),
      env as never,
    );

    expect(publish2Res.status).toBe(201);
    const published2 = (await publish2Res.json()) as { id: string };

    const apiDeleteRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${published2.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${created.token}` },
      }),
      env as never,
    );

    expect(apiDeleteRes.status).toBe(200);
  });

  test("enforces admin-only scope isolation and bearer CSRF exemption on dashboard APIs", async () => {
    const { bucket, env } = createWorkerEnv();

    const adminKey = await createToken(bucket as never, {
      name: "Admin Automation",
      kind: "cli",
      scopes: ["admin"],
    });

    const publishKey = await createToken(bucket as never, {
      name: "Media Publisher",
      kind: "cli",
      scopes: ["publish"],
    });

    // admin-only token cannot call publisher API routes.
    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/publish", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${adminKey.token}`,
              "Content-Length": "512",
            },
            body: htmlUploadForm("<!doctype html><p>no</p>", "no.html"),
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/artifacts", {
            headers: { Authorization: `Bearer ${adminKey.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    // Publish an image artifact using the publish key (single-file upload session).
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sha = createHash("sha256").update(pngBytes).digest("hex");

    const initBody = JSON.stringify({
      entrypoint: "shot.png",
      filename: "shot.png",
      files: [{ path: "shot.png", size: pngBytes.byteLength, sha256: sha }],
    });

    const uploadInit = await worker.fetch(
      new Request("https://api.page-bin.com/api/uploads", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${publishKey.token}`,
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(initBody)),
        },
        body: initBody,
      }),
      env as never,
    );

    expect(uploadInit.status).toBe(201);
    const session = (await uploadInit.json()) as { id: string; sessionId: string };

    const uploadFile = await worker.fetch(
      new Request(
        `https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/file?path=shot.png`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${publishKey.token}`,
            "Content-Length": String(pngBytes.byteLength),
          },
          body: pngBytes,
        },
      ),
      env as never,
    );

    expect(uploadFile.status).toBe(200);

    const commitBody = "{}";

    const finalize = await worker.fetch(
      new Request(
        `https://api.page-bin.com/api/uploads/${session.id}/${session.sessionId}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${publishKey.token}`,
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(commitBody)),
          },
          body: commitBody,
        },
      ),
      env as never,
    );

    expect(finalize.status).toBe(201);

    const mediaArtifact = (await finalize.json()) as {
      id: string;
      url: string;
      contentSha256: string;
    };

    // Also publish an HTML document to verify bearer is NOT accepted for viewer isOwner or GET /.
    const htmlPubRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/publish", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${publishKey.token}`,
          "Content-Length": "512",
        },
        body: htmlUploadForm("<!doctype html><p>doc</p>", "doc.html"),
      }),
      env as never,
    );

    expect(htmlPubRes.status).toBe(201);
    const docArtifact = (await htmlPubRes.json()) as { id: string; url: string };
    const docToken = new URL(docArtifact.url).pathname.split("/")[3]!;

    // admin-only token works on /api/dashboard/artifacts, media, thumbnail, and mutations WITHOUT X-PageBin-Dashboard: 1.
    const dashArtifactsRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
        headers: { Authorization: `Bearer ${adminKey.token}` },
      }),
      env as never,
    );

    expect(dashArtifactsRes.status).toBe(200);

    const mediaRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${mediaArtifact.id}/media`, {
        headers: { Authorization: `Bearer ${adminKey.token}` },
      }),
      env as never,
    );

    expect(mediaRes.status).toBe(200);

    // PUT thumbnail without X-PageBin-Dashboard: 1 succeeds for Bearer admin auth.
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    const putThumbRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/artifacts/${mediaArtifact.id}/thumbnail?v=${mediaArtifact.contentSha256}`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${adminKey.token}`,
            "Content-Type": "image/jpeg",
            "Content-Length": String(thumbBytes.byteLength),
          },
          body: thumbBytes,
        },
      ),
      env as never,
    );

    expect(putThumbRes.status).toBe(200);

    const getThumbRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/artifacts/${mediaArtifact.id}/thumbnail?v=${mediaArtifact.contentSha256}`,
        {
          headers: { Authorization: `Bearer ${adminKey.token}` },
        },
      ),
      env as never,
    );

    expect(getThumbRes.status).toBe(200);

    // Dashboard mutations (reissue, token create/revoke, delete) work without X-PageBin-Dashboard: 1 for Bearer auth.
    const bearerCreateTokenRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/tokens", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminKey.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Sub Key", scopes: ["publish"] }),
      }),
      env as never,
    );

    expect(bearerCreateTokenRes.status).toBe(201);
    const subKey = (await bearerCreateTokenRes.json()) as { record: PublicTokenRecord };

    const bearerRevokeRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/tokens/${encodeURIComponent(subKey.record.id)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${adminKey.token}` },
        },
      ),
      env as never,
    );

    expect(bearerRevokeRes.status).toBe(200);

    const bearerReissueRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/api/dashboard/artifacts/${docArtifact.id}/reissue`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey.token}` },
      }),
      env as never,
    );

    expect(bearerReissueRes.status).toBe(200);

    // Bearer token is NOT accepted for GET / HTML navigation (redirects to /auth/login).
    const dashHtmlRedirect = await worker.fetch(
      new Request("https://admin.page-bin.com/", {
        headers: { Authorization: `Bearer ${adminKey.token}` },
      }),
      env as never,
    );

    expect(dashHtmlRedirect.status).toBe(302);
    expect(dashHtmlRedirect.headers.get("Location")).toBe("/auth/login");

    // Bearer token does NOT grant isOwner on public page-bin.com viewer or owner rollback.
    const reissuedUrl = ((await bearerReissueRes.json()) as { url: string }).url;
    const latestToken = new URL(reissuedUrl).pathname.split("/")[3]!;

    const viewerRes = await worker.fetch(
      new Request(reissuedUrl, {
        headers: { Authorization: `Bearer ${adminKey.token}` },
      }),
      env as never,
    );

    expect(viewerRes.status).toBe(200);
    expect(await viewerRes.text()).not.toContain('class="pb-restore"');

    const viewerRollbackDenied = await worker.fetch(
      new Request(
        `https://page-bin.com/api/artifacts/${docArtifact.id}/rollback/${latestToken || docToken}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminKey.token}`,
            "Content-Type": "application/json",
            "X-PageBin-Dashboard": "1",
          },
          body: JSON.stringify({ version: 1 }),
        },
      ),
      env as never,
    );

    expect(viewerRollbackDenied.status).toBe(401);
  });

  test("handles POST /auth/mobile/exchange with mocked Google JWKS, host isolation, and immediate revocation", async () => {
    const { env } = createWorkerEnv();
    const { keyPair, publicJwk } = await generateRsaKeyPair();
    const kid = "mobile-exchange-kid-1";
    const now = Math.floor(Date.now() / 1000);

    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      Response.json({
        keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }],
      })) as typeof fetch;

    try {
      // Hostname isolation: 421 on page-bin.com, 404 on usercontent, 405 on GET.
      expect(
        (
          await worker.fetch(
            new Request("https://page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: "x", deviceName: "Phone" }),
            }),
            env as never,
          )
        ).status,
      ).toBe(421);

      expect(
        (
          await worker.fetch(
            new Request("https://abc123.pagebin-usercontent.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: "x", deviceName: "Phone" }),
            }),
            env as never,
          )
        ).status,
      ).toBe(404);

      const getRes = await worker.fetch(
        new Request("https://api.page-bin.com/auth/mobile/exchange", { method: "GET" }),
        env as never,
      );

      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("Allow")).toBe("POST");

      // Fail closed with 503 when no client IDs or no admin allowlist are configured.
      const unconfiguredAudiences = { ...env };
      delete unconfiguredAudiences.PAGEBIN_GOOGLE_CLIENT_ID;
      delete unconfiguredAudiences.PAGEBIN_GOOGLE_MOBILE_CLIENT_IDS;

      expect(
        (
          await worker.fetch(
            new Request("https://api.page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: "x", deviceName: "Phone" }),
            }),
            unconfiguredAudiences as never,
          )
        ).status,
      ).toBe(503);

      const unconfiguredAllowlist = { ...env };
      delete unconfiguredAllowlist.PAGEBIN_ADMIN_GOOGLE_EMAILS;

      expect(
        (
          await worker.fetch(
            new Request("https://admin.page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: "x", deviceName: "Phone" }),
            }),
            unconfiguredAllowlist as never,
          )
        ).status,
      ).toBe(503);

      // Wrong audience -> 401.
      const wrongAudToken = await signGoogleJwt(keyPair.privateKey, kid, {
        sub: "owner-sub",
        email: "owner@example.com",
        email_verified: true,
        iss: "https://accounts.google.com",
        aud: "other-app.apps.googleusercontent.com",
        iat: now,
        exp: now + 3600,
      });

      expect(
        (
          await worker.fetch(
            new Request("https://api.page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: wrongAudToken, deviceName: "Pixel" }),
            }),
            env as never,
          )
        ).status,
      ).toBe(401);

      // Non-allowlisted email -> 403.
      const strangerToken = await signGoogleJwt(keyPair.privateKey, kid, {
        sub: "stranger-sub",
        email: "stranger@example.com",
        email_verified: true,
        iss: "https://accounts.google.com",
        aud: TEST_ANDROID_CLIENT_ID,
        iat: now,
        exp: now + 3600,
      });

      expect(
        (
          await worker.fetch(
            new Request("https://api.page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: strangerToken, deviceName: "Pixel" }),
            }),
            env as never,
          )
        ).status,
      ).toBe(403);

      // Unverified email -> 403.
      const unverifiedToken = await signGoogleJwt(keyPair.privateKey, kid, {
        sub: "unverified-sub",
        email: "owner@example.com",
        email_verified: false,
        iss: "https://accounts.google.com",
        aud: TEST_ANDROID_CLIENT_ID,
        iat: now,
        exp: now + 3600,
      });

      expect(
        (
          await worker.fetch(
            new Request("https://admin.page-bin.com/auth/mobile/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: unverifiedToken, deviceName: "Pixel" }),
            }),
            env as never,
          )
        ).status,
      ).toBe(403);

      // Valid Android client ID token on api.page-bin.com -> 201 pb_dev_...
      const validMobileToken = await signGoogleJwt(keyPair.privateKey, kid, {
        sub: "owner-sub",
        email: "owner@example.com",
        email_verified: true,
        iss: "https://accounts.google.com",
        aud: TEST_ANDROID_CLIENT_ID,
        iat: now,
        exp: now + 3600,
      });

      const exchangeRes = await worker.fetch(
        new Request("https://api.page-bin.com/auth/mobile/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: validMobileToken, deviceName: "Tony Pixel 9" }),
        }),
        env as never,
      );

      expect(exchangeRes.status).toBe(201);
      const exchanged = (await exchangeRes.json()) as { token: string; record: PublicTokenRecord };
      expect(exchanged.token.startsWith("pb_dev_")).toBe(true);
      expect(exchanged.record.kind).toBe("device");
      expect(exchanged.record.scopes).toEqual(["admin", "publish"]);

      // Returned pb_dev_ accesses both /api/dashboard/* and /api/artifacts.
      expect(
        (
          await worker.fetch(
            new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
              headers: { Authorization: `Bearer ${exchanged.token}` },
            }),
            env as never,
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await worker.fetch(
            new Request("https://api.page-bin.com/api/artifacts", {
              headers: { Authorization: `Bearer ${exchanged.token}` },
            }),
            env as never,
          )
        ).status,
      ).toBe(200);

      // Revoking via DELETE /api/dashboard/tokens/:id stops access immediately on both endpoints.
      const revokeRes = await worker.fetch(
        new Request(
          `https://admin.page-bin.com/api/dashboard/tokens/${encodeURIComponent(exchanged.record.id)}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${exchanged.token}` },
          },
        ),
        env as never,
      );

      expect(revokeRes.status).toBe(200);

      expect(
        (
          await worker.fetch(
            new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
              headers: { Authorization: `Bearer ${exchanged.token}` },
            }),
            env as never,
          )
        ).status,
      ).toBe(401);

      expect(
        (
          await worker.fetch(
            new Request("https://api.page-bin.com/api/artifacts", {
              headers: { Authorization: `Bearer ${exchanged.token}` },
            }),
            env as never,
          )
        ).status,
      ).toBe(401);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
