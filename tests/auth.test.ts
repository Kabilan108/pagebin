import { describe, expect, test } from "bun:test";

import {
  cleanupExpiredLoginLinks,
  clearSessionCookie,
  isAllowedAdminGoogleIdentity,
  LOGIN_FRAGMENT_SCRIPT,
  mintSessionCookie,
  OAUTH_COMPLETE_SCRIPT,
  readSessionCookie,
  verifyGoogleIdToken,
  type AuthEnv,
} from "../worker/auth";
import worker from "../worker/index";

const TEST_SESSION_SECRET = "0123456789abcdef0123456789abcdef";

const TEST_CLIENT_ID = "pagebin-google-client.apps.googleusercontent.com";

const TEST_CLIENT_SECRET = "google-client-secret-value";

interface StoredObject {
  bytes: ArrayBuffer;
  httpMetadata?: { contentType?: string };
  etag: string;
  uploaded: Date;
}

interface PutPause {
  release: Promise<void>;
  started: () => void;
}

class AuthMemoryR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  pauseBeforeConditionalLoginLinkPut: PutPause | null = null;
  private etagCounter = 0;

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options: {
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    } = {},
  ): Promise<{ etag: string } | null> {
    if (
      options.onlyIf?.etagMatches &&
      key.startsWith("_auth/login-links/") &&
      this.pauseBeforeConditionalLoginLinkPut
    ) {
      const pause = this.pauseBeforeConditionalLoginLinkPut;
      this.pauseBeforeConditionalLoginLinkPut = null;
      pause.started();
      await pause.release;
    }

    if (options.onlyIf?.etagMatches && this.objects.get(key)?.etag !== options.onlyIf.etagMatches) {
      return null;
    }

    if (options.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) {
      return null;
    }

    const bytes = toArrayBuffer(value);
    this.etagCounter += 1;
    const etag = `etag-${this.etagCounter}`;

    this.objects.set(key, {
      bytes,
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

interface TestAuthEnv extends Omit<AuthEnv, "ARTIFACTS"> {
  ARTIFACTS: AuthMemoryR2Bucket;
  PAGEBIN_MAX_BYTES?: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
  PAGEBIN_STAGE_ADMIN?: string;
  PAGEBIN_DEV_ADMIN_HOSTNAMES?: string;
}

interface AuthFixture {
  bucket: AuthMemoryR2Bucket;
  env: TestAuthEnv;
}

function createAuthEnv(overrides: Partial<TestAuthEnv> = {}): AuthFixture {
  const bucket = new AuthMemoryR2Bucket();

  const env: TestAuthEnv = {
    ARTIFACTS: bucket,
    PAGEBIN_MAX_BYTES: "10485760",
    PAGEBIN_PUBLISH_TOKEN: "publish-secret",
    PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
    PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.pagebin-usercontent.com",
    PAGEBIN_GOOGLE_CLIENT_ID: TEST_CLIENT_ID,
    PAGEBIN_GOOGLE_CLIENT_SECRET: TEST_CLIENT_SECRET,
    PAGEBIN_SESSION_SECRET: TEST_SESSION_SECRET,
    PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com",
    PAGEBIN_ADMIN_GOOGLE_EMAILS: "owner@example.com",
    ...overrides,
  };

  return { bucket, env };
}

function toArrayBuffer(value: string | ArrayBuffer | ArrayBufferView): ArrayBuffer {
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

  return value;
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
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

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  corruptSignature = false,
): Promise<string> {
  const encodedHeader = base64Url(new TextEncoder().encode(JSON.stringify(header)));
  const encodedPayload = base64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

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

  return `${signingInput}.${base64Url(signature)}`;
}

async function signRawSessionCookie(
  secret: string,
  payload: Record<string, unknown>,
  context = "pb_session.v1.",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const encodedPayload = base64Url(new TextEncoder().encode(JSON.stringify(payload)));

  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${context}${encodedPayload}`)),
  );

  return `${encodedPayload}.${base64Url(sig)}`;
}

function getSetCookies(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };

  if (typeof withGetSetCookie.getSetCookie === "function") {
    return withGetSetCookie.getSetCookie();
  }

  const single = headers.get("Set-Cookie");

  return single ? [single] : [];
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0] ?? "";
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return base64Url(new Uint8Array(digest));
}

describe("session cookies", () => {
  test("mints, verifies, scopes domains safely, clears, revokes by version, and slides renewal", async () => {
    const { env } = createAuthEnv();
    const adminReq = new Request("https://admin.page-bin.com/");

    const setCookie = await mintSessionCookie(adminReq, env as never, {
      sub: "google-sub-1",
      email: "owner@example.com",
    });

    expect(setCookie).toStartWith("pb_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Domain=page-bin.com");
    expect(setCookie).toContain("Max-Age=2592000");

    const read = await readSessionCookie(
      new Request("https://page-bin.com/p/abc/tok", {
        headers: { Cookie: cookiePair(setCookie) },
      }),
      env as never,
    );

    expect(read?.session.sub).toBe("google-sub-1");
    expect(read?.session.email).toBe("owner@example.com");
    expect(read?.session.role).toBe("admin");
    expect(read?.session.v).toBe("1");
    expect(read?.refreshedCookie).toBeUndefined();

    // Never emit Domain on workers.dev or localhost/IPs, and omit Secure on HTTP.
    const stagingCookie = await mintSessionCookie(
      new Request("https://pagebin-pr-1.example.workers.dev/"),
      env as never,
      { sub: "login-link" },
    );

    expect(stagingCookie).toContain("Secure");
    expect(stagingCookie).not.toContain("Domain=");

    const localCookie = await mintSessionCookie(
      new Request("http://127.0.0.1:8790/"),
      env as never,
      {
        sub: "local",
      },
    );

    expect(localCookie).not.toContain("Secure");
    expect(localCookie).not.toContain("Domain=");

    // clearSessionCookie matches Secure and Domain rules.
    const clearedAdmin = clearSessionCookie(adminReq, env as never);
    expect(clearedAdmin).toContain("pb_session=");
    expect(clearedAdmin).toContain("Max-Age=0");
    expect(clearedAdmin).toContain("Domain=page-bin.com");
    expect(clearedAdmin).toContain("Secure");

    const clearedStaging = clearSessionCookie(
      new Request("https://pagebin-pr-1.example.workers.dev/"),
      env as never,
    );

    expect(clearedStaging).toContain("Max-Age=0");
    expect(clearedStaging).not.toContain("Domain=");

    // Version bump revokes existing sessions.
    const revokedRead = await readSessionCookie(
      new Request("https://admin.page-bin.com/", {
        headers: { Cookie: cookiePair(setCookie) },
      }),
      { ...env, PAGEBIN_SESSION_VERSION: "2" } as never,
    );

    expect(revokedRead).toBeNull();

    // Tampered payload or signature is rejected (flip a decoded signature byte so unused trailing
    // base64url bits can never mask the tamper).
    const [payloadPart, sigPart] = cookiePair(setCookie).slice("pb_session=".length).split(".");
    const sigBytes = Uint8Array.from(Buffer.from(sigPart!, "base64url"));
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 1;

    const tamperedCookie = `pb_session=${payloadPart}.${base64Url(sigBytes)}`;

    expect(
      await readSessionCookie(
        new Request("https://admin.page-bin.com/", { headers: { Cookie: tamperedCookie } }),
        env as never,
      ),
    ).toBeNull();

    // Cross-context cookie (oauth state signed with same secret) cannot be used as pb_session.
    const now = Math.floor(Date.now() / 1000);

    const wrongContext = await signRawSessionCookie(
      TEST_SESSION_SECRET,
      { sub: "admin", role: "admin", iat: now, exp: now + 3600, v: "1" },
      "pb_oauth_state.v1.",
    );

    expect(
      await readSessionCookie(
        new Request("https://admin.page-bin.com/", {
          headers: { Cookie: `pb_session=${wrongContext}` },
        }),
        env as never,
      ),
    ).toBeNull();

    // Expired or future-dated sessions are rejected.
    const expiredToken = await signRawSessionCookie(TEST_SESSION_SECRET, {
      sub: "admin",
      role: "admin",
      iat: now - 7200,
      exp: now - 1,
      v: "1",
    });

    expect(
      await readSessionCookie(
        new Request("https://admin.page-bin.com/", {
          headers: { Cookie: `pb_session=${expiredToken}` },
        }),
        env as never,
      ),
    ).toBeNull();

    const futureToken = await signRawSessionCookie(TEST_SESSION_SECRET, {
      sub: "admin",
      role: "admin",
      iat: now + 120,
      exp: now + 3600,
      v: "1",
    });

    expect(
      await readSessionCookie(
        new Request("https://admin.page-bin.com/", {
          headers: { Cookie: `pb_session=${futureToken}` },
        }),
        env as never,
      ),
    ).toBeNull();

    // Sliding renewal triggers when iat is >= 7 days old.
    const oldToken = await signRawSessionCookie(TEST_SESSION_SECRET, {
      sub: "google-sub-1",
      email: "owner@example.com",
      role: "admin",
      iat: now - 8 * 86400,
      exp: now + 22 * 86400,
      v: "1",
    });

    const renewed = await readSessionCookie(
      new Request("https://admin.page-bin.com/", {
        headers: { Cookie: `pb_session=${oldToken}` },
      }),
      env as never,
    );

    expect(renewed?.session.sub).toBe("google-sub-1");
    expect(renewed?.refreshedCookie).toContain("pb_session=");
    expect(renewed?.refreshedCookie).toContain("Domain=page-bin.com");

    const reRead = await readSessionCookie(
      new Request("https://admin.page-bin.com/", {
        headers: { Cookie: cookiePair(renewed!.refreshedCookie!) },
      }),
      env as never,
    );

    expect(reRead?.session.exp).toBeGreaterThanOrEqual(now + 29 * 86400);
    expect(reRead?.refreshedCookie).toBeUndefined();
  });

  test("fails closed when PAGEBIN_SESSION_SECRET is missing or shorter than 32 UTF-8 bytes", async () => {
    const { env } = createAuthEnv({ PAGEBIN_SESSION_SECRET: "too-short-secret" });

    await expect(
      mintSessionCookie(new Request("https://admin.page-bin.com/"), env as never, { sub: "x" }),
    ).rejects.toThrow();

    expect(
      await readSessionCookie(
        new Request("https://admin.page-bin.com/", { headers: { Cookie: "pb_session=a.b" } }),
        env as never,
      ),
    ).toBeNull();

    const { env: missingEnv } = createAuthEnv();
    delete missingEnv.PAGEBIN_SESSION_SECRET;

    await expect(
      mintSessionCookie(new Request("https://admin.page-bin.com/"), missingEnv as never, {
        sub: "x",
      }),
    ).rejects.toThrow();
  });
});

describe("Google ID token verification and allowlist", () => {
  test("verifies valid RS256 Google ID tokens and rejects spoofed alg/iss/aud/nonce/exp/sig", async () => {
    const { keyPair, publicJwk } = await generateRsaKeyPair();
    const kid = "google-test-kid-1";
    const jwksUrl = "https://jwks.test/google-certs-1";
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(jwksUrl);
      fetchCount += 1;

      return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
    }) as typeof fetch;

    const now = Math.floor(Date.now() / 1000);

    const baseClaims = {
      sub: "1122334455",
      email: "owner@example.com",
      email_verified: true,
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      exp: now + 3600,
      iat: now,
      nonce: "nonce-abc",
    };

    try {
      const validToken = await signJwt(keyPair.privateKey, { alg: "RS256", kid }, baseClaims);

      const verified = await verifyGoogleIdToken(validToken, {
        expectedAudiences: [TEST_CLIENT_ID],
        expectedNonce: "nonce-abc",
        jwksUrl,
      });

      expect(verified?.sub).toBe("1122334455");
      expect(verified?.email).toBe("owner@example.com");
      expect(verified?.email_verified).toBe(true);
      expect(fetchCount).toBe(1);

      // Accounts issuer without https:// is also valid per Google OIDC spec; JWKS key stays cached.
      const altIssToken = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, iss: "accounts.google.com" },
      );

      expect(
        await verifyGoogleIdToken(altIssToken, {
          expectedAudiences: [TEST_CLIENT_ID],
          expectedNonce: "nonce-abc",
          jwksUrl,
        }),
      ).not.toBeNull();
      expect(fetchCount).toBe(1);

      // Rejects alg != RS256, wrong iss, wrong aud, wrong nonce, expired, future iat/nbf, bad sig.
      const noneAlg = await signJwt(keyPair.privateKey, { alg: "none", kid }, baseClaims);
      const hs256Alg = await signJwt(keyPair.privateKey, { alg: "HS256", kid }, baseClaims);

      const badIss = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, iss: "https://evil.example" },
      );

      const badAud = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, aud: "other-client" },
      );

      const badNonce = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, nonce: "wrong-nonce" },
      );

      const expired = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, exp: now - 120 },
      );

      const futureNbf = await signJwt(
        keyPair.privateKey,
        { alg: "RS256", kid },
        { ...baseClaims, nbf: now + 120 },
      );

      const badSig = await signJwt(keyPair.privateKey, { alg: "RS256", kid }, baseClaims, true);

      for (const candidate of [
        noneAlg,
        hs256Alg,
        badIss,
        badAud,
        badNonce,
        expired,
        futureNbf,
        badSig,
      ]) {
        expect(
          await verifyGoogleIdToken(candidate, {
            expectedAudiences: [TEST_CLIENT_ID],
            expectedNonce: "nonce-abc",
            jwksUrl,
          }),
        ).toBeNull();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("enforces fail-closed allowlist and requires email_verified === true for email matches", () => {
    const { env: emptyEnv } = createAuthEnv();
    delete emptyEnv.PAGEBIN_ADMIN_GOOGLE_EMAILS;
    delete emptyEnv.PAGEBIN_ADMIN_GOOGLE_SUBS;

    const claims = {
      sub: "sub-123",
      email: "Owner@Example.com",
      email_verified: true,
      iss: "https://accounts.google.com",
      aud: TEST_CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
    };

    expect(isAllowedAdminGoogleIdentity(claims, emptyEnv as never)).toBe(false);

    const { env: emailEnv } = createAuthEnv({
      PAGEBIN_ADMIN_GOOGLE_EMAILS: "other@example.com, owner@example.com ",
    });

    expect(isAllowedAdminGoogleIdentity(claims, emailEnv as never)).toBe(true);
    expect(
      isAllowedAdminGoogleIdentity({ ...claims, email_verified: false }, emailEnv as never),
    ).toBe(false);

    const { email_verified: _omitted, ...unverifiedClaims } = claims;
    expect(isAllowedAdminGoogleIdentity(unverifiedClaims, emailEnv as never)).toBe(false);

    const { env: subEnv } = createAuthEnv({
      PAGEBIN_ADMIN_GOOGLE_SUBS: "sub-123, sub-456",
    });

    delete subEnv.PAGEBIN_ADMIN_GOOGLE_EMAILS;
    expect(isAllowedAdminGoogleIdentity(unverifiedClaims, subEnv as never)).toBe(true);
    expect(
      isAllowedAdminGoogleIdentity({ ...unverifiedClaims, sub: "sub-999" }, subEnv as never),
    ).toBe(false);
  });
});

describe("Google OIDC PKCE routes", () => {
  test("renders strict-CSP login page, sanitizes ?next= and ?error=, and completes PKCE login + logout", async () => {
    const { env } = createAuthEnv();
    const { keyPair, publicJwk } = await generateRsaKeyPair();
    const kid = "google-oidc-flow-kid";

    // Login page with open-redirect attempt and untrusted error string.
    const loginRes = await worker.fetch(
      new Request(
        "https://admin.page-bin.com/auth/login?next=//evil.example/phish&error=%3Cscript%3Ealert(1)%3C/script%3E",
      ),
      env as never,
    );

    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain('href="/auth/google"');
    expect(loginHtml).not.toContain("evil.example");
    expect(loginHtml).not.toContain("<script>");

    // Known error code renders fixed message and preserves safe relative next.
    const errorLoginRes = await worker.fetch(
      new Request(
        "https://admin.page-bin.com/auth/login?error=invalid_state&next=%2F%3Fview%3Dmedia",
      ),
      env as never,
    );

    const errorHtml = await errorLoginRes.text();
    expect(errorHtml).toContain("Sign-in session expired or did not match.");
    expect(errorHtml).toContain('href="/auth/google?next=%2F%3Fview%3Dmedia"');

    // Step 1: GET /auth/google starts PKCE flow and sets host-only pb_oauth_state cookie.
    const googleRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/google?next=%2F%3Fview%3Dmedia"),
      env as never,
    );

    expect(googleRes.status).toBe(302);
    const googleUrl = new URL(googleRes.headers.get("Location")!);
    expect(googleUrl.origin + googleUrl.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(googleUrl.searchParams.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(googleUrl.searchParams.get("redirect_uri")).toBe(
      "https://admin.page-bin.com/auth/callback",
    );
    expect(googleUrl.searchParams.get("scope")).toBe("openid email");
    expect(googleUrl.searchParams.get("prompt")).toBe("select_account");
    expect(googleUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const state = googleUrl.searchParams.get("state")!;
    const nonce = googleUrl.searchParams.get("nonce")!;
    const codeChallenge = googleUrl.searchParams.get("code_challenge")!;
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(nonce.length).toBeGreaterThanOrEqual(32);
    expect(codeChallenge.length).toBeGreaterThanOrEqual(32);

    const stateSetCookies = getSetCookies(googleRes.headers);
    expect(stateSetCookies).toHaveLength(1);
    const stateSetCookie = stateSetCookies[0]!;
    expect(stateSetCookie).toStartWith("pb_oauth_state=");
    expect(stateSetCookie).toContain("HttpOnly");
    expect(stateSetCookie).toContain("Path=/auth");
    expect(stateSetCookie).toContain("SameSite=Lax");
    expect(stateSetCookie).toContain("Secure");
    expect(stateSetCookie).not.toContain("Domain=");

    const stateCookieHeader = cookiePair(stateSetCookie);

    // Step 2: Callback rejects state mismatch (OAuth CSRF) and clears pb_oauth_state.
    const csrfRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/callback?code=abc&state=wrong-state", {
        headers: { Cookie: stateCookieHeader },
      }),
      env as never,
    );

    expect(csrfRes.status).toBe(302);
    expect(csrfRes.headers.get("Location")).toBe("/auth/login?error=invalid_state");
    expect(getSetCookies(csrfRes.headers).some((c) => c.includes("pb_oauth_state=;"))).toBe(true);

    // Step 3: Callback happy path verifies PKCE code_verifier matches code_challenge and mints pb_session.
    const originalFetch = globalThis.fetch;
    let capturedVerifier = "";

    const validIdToken = await signJwt(
      keyPair.privateKey,
      { alg: "RS256", kid },
      {
        sub: "google-owner-sub",
        email: "owner@example.com",
        email_verified: true,
        iss: "https://accounts.google.com",
        aud: TEST_CLIENT_ID,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        nonce,
      },
    );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);

      if (target === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("code")).toBe("auth-code-123");
        expect(params.get("client_id")).toBe(TEST_CLIENT_ID);
        expect(params.get("client_secret")).toBe(TEST_CLIENT_SECRET);
        expect(params.get("redirect_uri")).toBe("https://admin.page-bin.com/auth/callback");
        expect(params.get("grant_type")).toBe("authorization_code");
        capturedVerifier = params.get("code_verifier") ?? "";

        return Response.json({ id_token: validIdToken });
      }

      if (target === "https://www.googleapis.com/oauth2/v3/certs") {
        return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
      }

      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    try {
      const cbRes = await worker.fetch(
        new Request(
          `https://admin.page-bin.com/auth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: stateCookieHeader } },
        ),
        env as never,
      );

      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get("Location")).toBe("/?view=media");
      expect(await sha256Base64Url(capturedVerifier)).toBe(codeChallenge);

      const cbCookies = getSetCookies(cbRes.headers);
      expect(
        cbCookies.some((c) => c.startsWith("pb_oauth_state=;") && c.includes("Max-Age=0")),
      ).toBe(true);
      const sessionSetCookie = cbCookies.find((c) => c.startsWith("pb_session="))!;
      expect(sessionSetCookie).toContain("Domain=page-bin.com");

      // Already authenticated GET /auth/login redirects to sanitized next and blocks dot-segment
      // open-redirect bypasses.
      const alreadyAuthed = await worker.fetch(
        new Request("https://admin.page-bin.com/auth/login?next=%2F%3Fview%3Dfiles", {
          headers: { Cookie: cookiePair(sessionSetCookie) },
        }),
        env as never,
      );

      expect(alreadyAuthed.status).toBe(302);
      expect(alreadyAuthed.headers.get("Location")).toBe("/?view=files");

      for (const craftedNext of [
        "/a/..//evil.example/phish",
        "/.//evil.example",
        "/%2e%2e//evil.example",
        "/a/..//auth/login",
      ]) {
        const craftedLogin = await worker.fetch(
          new Request(
            `https://admin.page-bin.com/auth/login?next=${encodeURIComponent(craftedNext)}`,
            { headers: { Cookie: cookiePair(sessionSetCookie) } },
          ),
          env as never,
        );

        expect(craftedLogin.status).toBe(302);
        expect(craftedLogin.headers.get("Location")).toBe("/");

        const craftedGoogle = await worker.fetch(
          new Request(
            `https://admin.page-bin.com/auth/google?next=${encodeURIComponent(craftedNext)}`,
          ),
          env as never,
        );

        const craftedUrl = new URL(craftedGoogle.headers.get("Location")!);
        const craftedState = craftedUrl.searchParams.get("state")!;
        const craftedNonce = craftedUrl.searchParams.get("nonce")!;
        const craftedStateCookie = cookiePair(getSetCookies(craftedGoogle.headers)[0]!);

        const craftedIdToken = await signJwt(
          keyPair.privateKey,
          { alg: "RS256", kid },
          {
            sub: "google-owner-sub",
            email: "owner@example.com",
            email_verified: true,
            iss: "https://accounts.google.com",
            aud: TEST_CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) + 3600,
            iat: Math.floor(Date.now() / 1000),
            nonce: craftedNonce,
          },
        );

        const prevFetch = globalThis.fetch;

        globalThis.fetch = (async (input: RequestInfo | URL) => {
          if (String(input) === "https://oauth2.googleapis.com/token") {
            return Response.json({ id_token: craftedIdToken });
          }

          return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
        }) as typeof fetch;

        try {
          const craftedCb = await worker.fetch(
            new Request(
              `https://admin.page-bin.com/auth/callback?code=auth-code-crafted&state=${encodeURIComponent(craftedState)}`,
              { headers: { Cookie: craftedStateCookie } },
            ),
            env as never,
          );

          expect(craftedCb.status).toBe(302);
          expect(craftedCb.headers.get("Location")).toBe("/");
        } finally {
          globalThis.fetch = prevFetch;
        }
      }

      // Authenticated dashboard GET / succeeds with unchanged CSP and Sign out button.
      const dashRes = await worker.fetch(
        new Request("https://admin.page-bin.com/", {
          headers: { Cookie: cookiePair(sessionSetCookie) },
        }),
        env as never,
      );

      expect(dashRes.status).toBe(200);
      expect(dashRes.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain("Sign out");
      expect(dashHtml).toContain("Session expired.");

      // POST /auth/logout requires X-PageBin-Dashboard: 1 and clears pb_session.
      const logoutForbidden = await worker.fetch(
        new Request("https://admin.page-bin.com/auth/logout", {
          method: "POST",
          headers: { Cookie: cookiePair(sessionSetCookie) },
        }),
        env as never,
      );

      expect(logoutForbidden.status).toBe(403);

      const logoutOk = await worker.fetch(
        new Request("https://admin.page-bin.com/auth/logout", {
          method: "POST",
          headers: {
            Cookie: cookiePair(sessionSetCookie),
            "X-PageBin-Dashboard": "1",
          },
        }),
        env as never,
      );

      expect(logoutOk.status).toBe(200);
      expect(await logoutOk.json()).toEqual({ ok: true });
      const logoutCookie = getSetCookies(logoutOk.headers)[0]!;
      expect(logoutCookie).toContain("pb_session=;");
      expect(logoutCookie).toContain("Max-Age=0");
      expect(logoutCookie).toContain("Domain=page-bin.com");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("restores a 4KB+ PDF citation fragment after Google sign-in without putting it in pb_oauth_state", async () => {
    const { env } = createAuthEnv();
    const { keyPair, publicJwk } = await generateRsaKeyPair();
    const kid = "google-oidc-fragment-kid";
    const viewerUrl = "https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/viewer-token/v/2";
    const fragment = `#page=8&quote=${"net%20revenue%20grew%20".repeat(160)}&note=${"x".repeat(800)}`;

    expect(fragment.length).toBeGreaterThan(4096);

    const loginRes = await worker.fetch(
      new Request(`https://admin.page-bin.com/auth/login?next=${encodeURIComponent(viewerUrl)}`),
      env as never,
    );

    const loginHtml = await loginRes.text();

    const loginHref = /id="googleBtn" href="([^"]+)"/
      .exec(loginHtml)?.[1]
      ?.replaceAll("&amp;", "&");

    expect(loginHtml).toContain(`<script>${LOGIN_FRAGMENT_SCRIPT}</script>`);

    // The login page's script parks the fragment in sessionStorage when Google is clicked.
    const storage = new Map<string, string>();

    const sessionStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    };

    const clicks: (() => void)[] = [];

    const google = {
      href: new URL(loginHref!, "https://admin.page-bin.com").toString(),
      addEventListener: (type: string, listener: () => void) => {
        if (type === "click") clicks.push(listener);
      },
    };

    new Function("location", "document", "sessionStorage", LOGIN_FRAGMENT_SCRIPT)(
      { hash: fragment },
      { getElementById: (id: string) => (id === "googleBtn" ? google : null) },
      sessionStorage,
    );
    clicks.forEach((listener) => listener());

    const googleHref = new URL(google.href);
    const fragmentKey = googleHref.searchParams.get("fk")!;

    expect(fragmentKey).toMatch(/^[0-9a-f]{16}$/);
    expect(googleHref.searchParams.get("next")).toBe(viewerUrl);
    expect(storage.get(`pb_next_fragment:${fragmentKey}`)).toBe(fragment);

    const googleRes = await worker.fetch(new Request(google.href), env as never);
    const stateSetCookie = getSetCookies(googleRes.headers)[0]!;

    expect(stateSetCookie).toStartWith("pb_oauth_state=");
    expect(stateSetCookie.length).toBeLessThan(1024);
    expect(stateSetCookie).not.toContain("quote");

    const googleUrl = new URL(googleRes.headers.get("Location")!);

    const idToken = await signJwt(
      keyPair.privateKey,
      { alg: "RS256", kid },
      {
        sub: "google-owner-sub",
        email: "owner@example.com",
        email_verified: true,
        iss: "https://accounts.google.com",
        aud: TEST_CLIENT_ID,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        nonce: googleUrl.searchParams.get("nonce")!,
      },
    );

    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const target = String(input);

      if (target === "https://oauth2.googleapis.com/token") {
        return Response.json({ id_token: idToken });
      }

      if (target === "https://www.googleapis.com/oauth2/v3/certs") {
        return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
      }

      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    let callback: Response;

    try {
      callback = await worker.fetch(
        new Request(
          `https://admin.page-bin.com/auth/callback?code=auth-code-fragment&state=${encodeURIComponent(googleUrl.searchParams.get("state")!)}`,
          { headers: { Cookie: cookiePair(stateSetCookie) } },
        ),
        env as never,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(callback.status).toBe(200);
    expect(callback.headers.get("Location")).toBeNull();

    const cookies = getSetCookies(callback.headers);

    expect(cookies.some((c) => c.startsWith("pb_oauth_state=;") && c.includes("Max-Age=0"))).toBe(
      true,
    );
    expect(cookies.some((c) => c.startsWith("pb_session="))).toBe(true);

    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(OAUTH_COMPLETE_SCRIPT)),
    );

    expect(callback.headers.get("Content-Security-Policy")).toContain(
      `script-src 'sha256-${btoa(String.fromCharCode(...digest))}'`,
    );

    const completeHtml = await callback.text();

    expect(completeHtml).toContain(`<script>${OAUTH_COMPLETE_SCRIPT}</script>`);
    expect(completeHtml).toContain(`<meta http-equiv="refresh" content="0;url=${viewerUrl}">`);

    const link = /<a id="continue" href="([^"]+)" data-fk="([^"]+)">/.exec(completeHtml);

    expect(link?.[1]).toBe(viewerUrl);
    expect(link?.[2]).toBe(fragmentKey);

    const runComplete = (stored: string | null): string[] => {
      storage.clear();

      if (stored !== null) storage.set(`pb_next_fragment:${fragmentKey}`, stored);

      const destinations: string[] = [];

      new Function("location", "document", "sessionStorage", OAUTH_COMPLETE_SCRIPT)(
        { replace: (target: string) => destinations.push(target) },
        {
          getElementById: () => ({
            getAttribute: () => link![1],
            dataset: { fk: link![2] },
          }),
        },
        sessionStorage,
      );

      return destinations;
    };

    expect(runComplete(fragment)).toEqual([`${viewerUrl}${fragment}`]);
    expect(storage.size).toBe(0);
    // Only a #fragment is appended, so a tampered entry can never change where sign-in lands.
    expect(runComplete("//evil.example/phish")).toEqual([viewerUrl]);
    expect(runComplete(null)).toEqual([viewerUrl]);
  });

  test("drops a #fragment and a malformed fragment key from pb_oauth_state", async () => {
    const { env } = createAuthEnv();
    const next = `https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/viewer-token#page=2&quote=${"q".repeat(5000)}`;

    const googleRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/auth/google?next=${encodeURIComponent(next)}&fk=not-a-key`,
      ),
      env as never,
    );

    const stateSetCookie = getSetCookies(googleRes.headers)[0]!;
    const signed = decodeURIComponent(cookiePair(stateSetCookie).split("=")[1]!);

    const payload = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(signed.split(".")[0]!.replaceAll("-", "+").replaceAll("_", "/")),
          (c) => c.charCodeAt(0),
        ),
      ),
    );

    expect(stateSetCookie.length).toBeLessThan(1024);
    expect(payload.next).toBe("https://page-bin.com/p/AAAAAAAAAAAAAAAAAAAAAA/viewer-token");
    expect(payload.fk).toBeUndefined();
  });

  test("returns 403 HTML without pb_session when Google identity is unauthorized or unverified", async () => {
    const { env } = createAuthEnv();
    const { keyPair, publicJwk } = await generateRsaKeyPair();
    const kid = "google-oidc-unauth-kid";

    const googleRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/google"),
      env as never,
    );

    const googleUrl = new URL(googleRes.headers.get("Location")!);
    const state = googleUrl.searchParams.get("state")!;
    const nonce = googleUrl.searchParams.get("nonce")!;
    const stateCookie = cookiePair(getSetCookies(googleRes.headers)[0]!);

    const unverifiedToken = await signJwt(
      keyPair.privateKey,
      { alg: "RS256", kid },
      {
        sub: "attacker-sub",
        email: "owner@example.com",
        email_verified: false,
        iss: "https://accounts.google.com",
        aud: TEST_CLIENT_ID,
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        nonce,
      },
    );

    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return Response.json({ id_token: unverifiedToken });
      }

      return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
    }) as typeof fetch;

    try {
      const cbRes = await worker.fetch(
        new Request(
          `https://admin.page-bin.com/auth/callback?code=code-1&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: stateCookie } },
        ),
        env as never,
      );

      expect(cbRes.status).toBe(403);
      expect(cbRes.headers.get("Content-Type")).toContain("text/html");
      expect(await cbRes.text()).toContain("not authorized");
      const cookies = getSetCookies(cbRes.headers);
      expect(cookies.some((c) => c.startsWith("pb_session="))).toBe(false);
      expect(cookies.some((c) => c.startsWith("pb_oauth_state=;") && c.includes("Max-Age=0"))).toBe(
        true,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("redirects to config error when Google OAuth or allowlist is not configured", async () => {
    const { env } = createAuthEnv();
    delete env.PAGEBIN_ADMIN_GOOGLE_EMAILS;

    const res = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/google"),
      env as never,
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/login?error=config");
  });

  test("shows the Google button only where Google login is fully configured", async () => {
    const loginHtml = async (env: TestAuthEnv, origin: string): Promise<string> => {
      const res = await worker.fetch(new Request(`${origin}/auth/login`), env as never);

      expect(res.status).toBe(200);

      return res.text();
    };

    const { env: prodEnv } = createAuthEnv();
    const prodHtml = await loginHtml(prodEnv, "https://admin.page-bin.com");

    expect(prodHtml).toContain(
      '<a class="btn" id="googleBtn" href="/auth/google">Sign in with Google</a>',
    );
    expect(prodHtml).toContain("Sign in with your authorized Google account to manage artifacts.");

    const { env: previewEnv } = createAuthEnv({ PAGEBIN_STAGE_ADMIN: "1" });

    for (const key of [
      "PAGEBIN_GOOGLE_CLIENT_ID",
      "PAGEBIN_GOOGLE_CLIENT_SECRET",
      "PAGEBIN_ADMIN_GOOGLE_EMAILS",
      "PAGEBIN_SESSION_COOKIE_DOMAIN",
      "PAGEBIN_PUBLIC_ORIGIN",
      "PAGEBIN_USERCONTENT_ORIGIN",
    ] as const) {
      delete previewEnv[key];
    }

    const previewHtml = await loginHtml(
      previewEnv,
      "https://feature-x-pagebin.example.workers.dev",
    );

    expect(previewHtml).not.toContain("/auth/google");
    expect(previewHtml).not.toContain("Sign in with Google");
    expect(previewHtml).toContain("<code>pagebin auth login-link</code>");

    const { env: noAllowlistEnv } = createAuthEnv();
    delete noAllowlistEnv.PAGEBIN_ADMIN_GOOGLE_EMAILS;

    expect(await loginHtml(noAllowlistEnv, "https://admin.page-bin.com")).not.toContain(
      "Sign in with Google",
    );

    const { env: blankSecretEnv } = createAuthEnv({ PAGEBIN_GOOGLE_CLIENT_SECRET: " " });

    expect(await loginHtml(blankSecretEnv, "https://admin.page-bin.com")).not.toContain(
      "Sign in with Google",
    );

    const { env: shortSessionSecretEnv } = createAuthEnv({ PAGEBIN_SESSION_SECRET: "too-short" });

    expect(await loginHtml(shortSessionSecretEnv, "https://admin.page-bin.com")).not.toContain(
      "Sign in with Google",
    );
  });
});

describe("single-use login links, staging admin, and origin isolation", () => {
  test("creates single-use login link, prevents concurrent double-redemption, and prunes expired links", async () => {
    const { bucket, env } = createAuthEnv({
      PAGEBIN_STAGE_ADMIN: "1",
    });

    const stagingOrigin = "https://pagebin-pr-7.example.workers.dev";

    // Staging requires auth (PAGEBIN_STAGE_ADMIN is NOT a dev bypass).
    const unauthDash = await worker.fetch(
      new Request(`${stagingOrigin}/?view=media`),
      env as never,
    );

    expect(unauthDash.status).toBe(302);
    expect(unauthDash.headers.get("Location")).toBe("/auth/login?next=%2F%3Fview%3Dmedia");

    const unauthApi = await worker.fetch(
      new Request(`${stagingOrigin}/api/dashboard/artifacts`),
      env as never,
    );

    expect(unauthApi.status).toBe(401);

    // Creating login link requires valid Bearer publish token.
    expect(
      (
        await worker.fetch(
          new Request(`${stagingOrigin}/api/auth/login-link`, { method: "POST" }),
          env as never,
        )
      ).status,
    ).toBe(401);

    const createRes = await worker.fetch(
      new Request(`${stagingOrigin}/api/auth/login-link`, {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { url: string; expiresAt: string };
    expect(created.url).toStartWith(`${stagingOrigin}/auth/redeem?id=`);

    // Simulate concurrent double-redeem race using conditional ETag pause.
    let releaseFirst!: () => void;
    let firstPaused!: () => void;

    const firstPausedPromise = new Promise<void>((resolve) => {
      firstPaused = resolve;
    });

    bucket.pauseBeforeConditionalLoginLinkPut = {
      started: firstPaused,
      release: new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
    };

    const redeemOnePromise = worker.fetch(new Request(created.url), env as never);
    await firstPausedPromise;

    const redeemTwoPromise = worker.fetch(new Request(created.url), env as never);
    releaseFirst();

    const [resOne, resTwo] = await Promise.all([redeemOnePromise, redeemTwoPromise]);
    const statuses = [resOne, resTwo].map((r) => r.headers.get("Location")).sort();
    expect(statuses).toEqual(["/", "/auth/login?error=redeem_failed"]);

    const winner = resOne.headers.get("Location") === "/" ? resOne : resTwo;
    const loser = winner === resOne ? resTwo : resOne;
    const winnerCookie = getSetCookies(winner.headers).find((c) => c.startsWith("pb_session="))!;
    expect(winnerCookie).toContain("Secure");
    expect(winnerCookie).not.toContain("Domain=");
    expect(getSetCookies(loser.headers).some((c) => c.startsWith("pb_session="))).toBe(false);

    // Winner cookie grants dashboard access on staging.
    const authedDash = await worker.fetch(
      new Request(`${stagingOrigin}/api/dashboard/artifacts`, {
        headers: { Cookie: cookiePair(winnerCookie) },
      }),
      env as never,
    );

    expect(authedDash.status).toBe(200);

    // Replay after redemption fails.
    const replay = await worker.fetch(new Request(created.url), env as never);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("Location")).toBe("/auth/login?error=redeem_failed");

    // Expired link fails redemption and is cleaned up by scheduled cron.
    await bucket.put(
      "_auth/login-links/expiredlink123456.json",
      JSON.stringify({
        tokenHash: "0".repeat(64),
        createdAt: new Date(Date.now() - 300_000).toISOString(),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );

    await bucket.put(
      "_auth/login-links/validlink12345678.json",
      JSON.stringify({
        tokenHash: "1".repeat(64),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );

    await bucket.put("_auth/login-links/corruptlink123456.json", "{not-json");

    await cleanupExpiredLoginLinks(env as never);
    expect(bucket.objects.has("_auth/login-links/expiredlink123456.json")).toBe(false);
    expect(bucket.objects.has("_auth/login-links/corruptlink123456.json")).toBe(false);
    expect(bucket.objects.has("_auth/login-links/validlink12345678.json")).toBe(true);
  });

  test("disables login-link endpoints with 404 when PAGEBIN_PUBLISH_TOKEN is unset and enforces origin isolation", async () => {
    const { env } = createAuthEnv();

    // api.page-bin.com creates admin.page-bin.com redeem URL.
    const apiLinkRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/auth/login-link", {
        method: "POST",
        headers: { Authorization: "Bearer publish-secret" },
      }),
      env as never,
    );

    expect(apiLinkRes.status).toBe(201);
    const apiLink = (await apiLinkRes.json()) as { url: string };
    expect(apiLink.url).toStartWith("https://admin.page-bin.com/auth/redeem?id=");

    // page-bin.com rejects /api/auth/login-link with 421 and /auth/* with 404.
    expect(
      (
        await worker.fetch(
          new Request("https://page-bin.com/api/auth/login-link", {
            method: "POST",
            headers: { Authorization: "Bearer publish-secret" },
          }),
          env as never,
        )
      ).status,
    ).toBe(421);

    for (const host of [
      "https://page-bin.com",
      "https://api.page-bin.com",
      "https://abc123.pagebin-usercontent.com",
    ]) {
      expect((await worker.fetch(new Request(`${host}/auth/login`), env as never)).status).toBe(
        404,
      );
      expect((await worker.fetch(new Request(`${host}/auth/google`), env as never)).status).toBe(
        404,
      );
      expect((await worker.fetch(new Request(`${host}/auth/redeem`), env as never)).status).toBe(
        404,
      );
    }

    // Even if PAGEBIN_STAGE_ADMIN="1" were set, page-bin.com never exposes /auth/*.
    expect(
      (
        await worker.fetch(new Request("https://page-bin.com/auth/login"), {
          ...env,
          PAGEBIN_STAGE_ADMIN: "1",
        } as never)
      ).status,
    ).toBe(404);

    // Unset PAGEBIN_PUBLISH_TOKEN disables both endpoints with 404.
    const { env: retiredEnv } = createAuthEnv();
    delete retiredEnv.PAGEBIN_PUBLISH_TOKEN;

    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/auth/login-link", {
            method: "POST",
            headers: { Authorization: "Bearer publish-secret" },
          }),
          retiredEnv as never,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await worker.fetch(
          new Request(
            "https://admin.page-bin.com/auth/redeem?id=abcdefghijklmnop&token=1234567890123456",
          ),
          retiredEnv as never,
        )
      ).status,
    ).toBe(404);
  });

  test("recognizes .page-bin.com pb_session for isOwner viewer detection, rollback, and sliding renewal", async () => {
    const { env } = createAuthEnv();

    // Publish v1 and v2.
    const form1 = new FormData();
    form1.set("file", new File(["<!doctype html><p>v1</p>"], "v1.html", { type: "text/html" }));

    const pubRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/publish", {
        method: "POST",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": "1024",
        },
        body: form1,
      }),
      env as never,
    );

    expect(pubRes.status).toBe(201);
    const pub = (await pubRes.json()) as { id: string; url: string };
    const token = new URL(pub.url).pathname.split("/")[3]!;

    const form2 = new FormData();
    form2.set("file", new File(["<!doctype html><p>v2</p>"], "v2.html", { type: "text/html" }));

    const updRes = await worker.fetch(
      new Request(`https://api.page-bin.com/api/artifacts/${pub.id}/content`, {
        method: "PUT",
        headers: {
          Authorization: "Bearer publish-secret",
          "Content-Length": "1024",
        },
        body: form2,
      }),
      env as never,
    );

    expect(updRes.status).toBe(200);

    // Unauthenticated viewer does not get owner controls and rollback is 401.
    const anonViewer = await worker.fetch(new Request(pub.url), env as never);
    expect(await anonViewer.text()).not.toContain('class="pb-restore"');

    const rollbackUrl = `https://page-bin.com/api/artifacts/${pub.id}/rollback/${token}`;

    expect(
      (
        await worker.fetch(
          new Request(rollbackUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-PageBin-Dashboard": "1" },
            body: JSON.stringify({ version: 1 }),
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    // Create an 8-day-old pb_session to verify both isOwner and sliding renewal on page-bin.com.
    const now = Math.floor(Date.now() / 1000);

    const agedSession = await signRawSessionCookie(TEST_SESSION_SECRET, {
      sub: "google-owner-sub",
      email: "owner@example.com",
      role: "admin",
      iat: now - 8 * 86400,
      exp: now + 22 * 86400,
      v: "1",
    });

    const ownerViewer = await worker.fetch(
      new Request(pub.url, { headers: { Cookie: `pb_session=${agedSession}` } }),
      env as never,
    );

    expect(ownerViewer.status).toBe(200);
    expect(await ownerViewer.text()).toContain('class="pb-restore"');

    const viewerRefresh = getSetCookies(ownerViewer.headers).find((c) =>
      c.startsWith("pb_session="),
    );

    expect(viewerRefresh).toContain("Domain=page-bin.com");

    // Owner rollback requires X-PageBin-Dashboard: 1 and succeeds with pb_session.
    const missingHeader = await worker.fetch(
      new Request(rollbackUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `pb_session=${agedSession}`,
        },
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
          Cookie: `pb_session=${agedSession}`,
          "X-PageBin-Dashboard": "1",
        },
        body: JSON.stringify({ version: 1 }),
      }),
      env as never,
    );

    expect(ownerRollback.status).toBe(200);
    expect(await ownerRollback.json()).toMatchObject({ version: 1, revision: 3 });
    expect(getSetCookies(ownerRollback.headers).some((c) => c.startsWith("pb_session="))).toBe(
      true,
    );
  });
});
