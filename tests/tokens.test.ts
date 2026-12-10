import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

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
