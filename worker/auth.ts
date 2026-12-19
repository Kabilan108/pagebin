export interface AuthEnv {
  ARTIFACTS: R2Bucket;
  PAGEBIN_PUBLISH_TOKEN?: string;
  PAGEBIN_GOOGLE_CLIENT_ID?: string;
  PAGEBIN_GOOGLE_CLIENT_SECRET?: string;
  PAGEBIN_SESSION_SECRET?: string;
  PAGEBIN_SESSION_VERSION?: string;
  PAGEBIN_SESSION_COOKIE_DOMAIN?: string;
  PAGEBIN_ADMIN_GOOGLE_EMAILS?: string;
  PAGEBIN_ADMIN_GOOGLE_SUBS?: string;
  PAGEBIN_ADMIN_ORIGIN?: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
}

export interface SessionPayload {
  sub: string;
  email?: string;
  role: "admin";
  iat: number;
  exp: number;
  v: string;
}

export interface GoogleIdTokenClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  nonce?: string;
}

interface OAuthStatePayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  next: string;
  fk?: string;
  exp: number;
}

interface LoginLinkRecord {
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
  usedAt?: string;
}

interface GoogleJwtHeader {
  alg: "RS256";
  kid: string;
}

const SESSION_COOKIE_NAME = "pb_session";

const OAUTH_STATE_COOKIE_NAME = "pb_oauth_state";

const SESSION_SIGNING_CONTEXT = "pb_session.v1.";

const OAUTH_STATE_SIGNING_CONTEXT = "pb_oauth_state.v1.";

const FRAME_GRANT_SIGNING_CONTEXT = "pb_frame.v1.";

export const FRAME_GRANT_TTL_SECONDS = 1800;

const SESSION_TTL_SECONDS = 30 * 86400;

const SESSION_RENEWAL_THRESHOLD_SECONDS = 7 * 86400;

const OAUTH_STATE_TTL_SECONDS = 600;

const LOGIN_LINK_TTL_MS = 120 * 1000;

const LOGIN_LINK_PREFIX = "_auth/login-links/";

const LOGIN_LINK_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const MIN_SESSION_SECRET_BYTES = 32;

const CLOCK_SKEW_SECONDS = 60;

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

const GOOGLE_KEY_CACHE_TTL_MS = 10 * 60 * 1000;

const GOOGLE_KEY_CACHE_MAX_ENTRIES = 64;

const LOGIN_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

// Browsers keep the #fragment of an owner-only viewer URL (such as a PDF citation) across the
// redirect to sign-in, but the server never sees it. Passkey sign-in appends it to next on the
// page. Google sign-in parks it in sessionStorage under a short key and sends only the key, so a
// long citation never bloats pb_oauth_state past the browser cookie limit.
export const LOGIN_FRAGMENT_SCRIPT = [
  "(() => {",
  "  const hash = location.hash;",
  "  if (hash.length < 2) return;",
  '  const google = document.getElementById("googleBtn");',
  "  if (google) {",
  '    google.addEventListener("click", () => {',
  "      const bytes = crypto.getRandomValues(new Uint8Array(8));",
  '      const key = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");',
  "      try {",
  '        sessionStorage.setItem("pb_next_fragment:" + key, hash);',
  "      } catch {",
  "        return;",
  "      }",
  "      const url = new URL(google.href);",
  '      url.searchParams.set("fk", key);',
  "      google.href = url.toString();",
  "    });",
  "  }",
  '  const passkey = document.getElementById("passkeyBtn");',
  '  if (passkey && passkey.dataset.next && !passkey.dataset.next.includes("#")) {',
  "    passkey.dataset.next += hash;",
  "  }",
  "})();",
].join("\n");

// SHA-256 of LOGIN_FRAGMENT_SCRIPT, so the page without passkeys allows only that script.
const LOGIN_FRAGMENT_SCRIPT_HASH = "sha256-Amq7FmlsCoHLBeDeSXlHgy2CNzFYX9vsuj+vl0VrLNQ=";

const LOGIN_PAGE_FRAGMENT_CSP = `default-src 'none'; script-src '${LOGIN_FRAGMENT_SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

// Runs on the admin origin after Google sign-in: appends the fragment parked by
// LOGIN_FRAGMENT_SCRIPT to the server-validated next, so only the #fragment comes from the client.
export const OAUTH_COMPLETE_SCRIPT = [
  "(() => {",
  '  const link = document.getElementById("continue");',
  '  const next = link.getAttribute("href");',
  '  let fragment = "";',
  "  try {",
  '    const key = "pb_next_fragment:" + link.dataset.fk;',
  "    const stored = sessionStorage.getItem(key);",
  "    sessionStorage.removeItem(key);",
  '    if (stored && stored.startsWith("#")) fragment = stored;',
  "  } catch {}",
  "  location.replace(next + fragment);",
  "})();",
].join("\n");

const OAUTH_COMPLETE_SCRIPT_HASH = "sha256-uD3QoguXk7t6DuBl7v5TW4/JSv1GDHEBryCt6DUhEao=";

const OAUTH_COMPLETE_CSP = `default-src 'none'; script-src '${OAUTH_COMPLETE_SCRIPT_HASH}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const FRAGMENT_KEY_PATTERN = /^[0-9a-f]{16}$/;

const LOGIN_PAGE_PASSKEY_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const googleKeyCache = new Map<string, { key: CryptoKey; expiresAt: number }>();

export async function mintSessionCookie(
  request: Request,
  env: AuthEnv,
  identity: { sub: string; email?: string },
): Promise<string> {
  const key = await importSessionHmacKey(env, ["sign"]);

  if (!key) {
    throw new Error("PAGEBIN_SESSION_SECRET must be set and at least 32 UTF-8 bytes.");
  }

  const now = Math.floor(Date.now() / 1000);

  const payload: SessionPayload = {
    sub: identity.sub,
    ...(identity.email ? { email: identity.email } : {}),
    role: "admin",
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
    v: configuredSessionVersion(env),
  };

  const token = await signHmacToken(key, SESSION_SIGNING_CONTEXT, payload);

  return formatSessionSetCookie(request, env, token, SESSION_TTL_SECONDS);
}

export function clearSessionCookie(request: Request, env: AuthEnv): string {
  return formatSessionSetCookie(request, env, "", 0);
}

export async function readSessionCookie(
  request: Request,
  env: AuthEnv,
): Promise<{ session: SessionPayload; refreshedCookie?: string } | null> {
  const key = await importSessionHmacKey(env, ["verify"]);

  if (!key) {
    return null;
  }

  const candidates = readAllCookies(request.headers.get("Cookie"), SESSION_COOKIE_NAME);

  if (candidates.length === 0) {
    return null;
  }

  const expectedVersion = configuredSessionVersion(env);
  const now = Math.floor(Date.now() / 1000);

  for (const token of candidates) {
    const raw = await verifyHmacToken(key, SESSION_SIGNING_CONTEXT, token);

    if (raw === null) {
      continue;
    }

    const session = parseSessionPayload(raw);

    if (!session) {
      continue;
    }

    if (
      session.role !== "admin" ||
      session.v !== expectedVersion ||
      session.exp <= now ||
      session.iat > now + CLOCK_SKEW_SECONDS ||
      session.exp <= session.iat
    ) {
      continue;
    }

    if (now - session.iat >= SESSION_RENEWAL_THRESHOLD_SECONDS) {
      const refreshedCookie = await mintSessionCookie(request, env, {
        sub: session.sub,
        ...(session.email ? { email: session.email } : {}),
      });

      return { session, refreshedCookie };
    }

    return { session };
  }

  return null;
}

export async function verifyGoogleIdToken(
  token: string,
  options: { expectedAudiences: string[]; expectedNonce?: string; jwksUrl?: string },
): Promise<GoogleIdTokenClaims | null> {
  try {
    const expectedAudiences = options.expectedAudiences.flatMap((value) => {
      const trimmed = value.trim();

      return trimmed ? [trimmed] : [];
    });

    if (expectedAudiences.length === 0) {
      return null;
    }

    const parts = token.split(".");

    if (parts.length !== 3) {
      return null;
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;

    if (!encodedHeader || !encodedPayload || !encodedSignature) {
      return null;
    }

    const headerBytes = decodeBase64Url(encodedHeader);
    const payloadBytes = decodeBase64Url(encodedPayload);
    const signature = decodeBase64Url(encodedSignature);

    if (!headerBytes || !payloadBytes || !signature) {
      return null;
    }

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    const header = parseGoogleJwtHeader(JSON.parse(decoder.decode(headerBytes)));
    const claims = parseGoogleIdTokenClaims(JSON.parse(decoder.decode(payloadBytes)));

    if (!header || !claims) {
      return null;
    }

    const now = Date.now() / 1000;

    if (
      !GOOGLE_ISSUERS.has(claims.iss) ||
      claims.exp <= now - CLOCK_SKEW_SECONDS ||
      (claims.nbf !== undefined && claims.nbf > now + CLOCK_SKEW_SECONDS) ||
      (claims.iat !== undefined && claims.iat > now + CLOCK_SKEW_SECONDS)
    ) {
      return null;
    }

    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];

    if (!audiences.some((aud) => expectedAudiences.includes(aud))) {
      return null;
    }

    if (options.expectedNonce !== undefined) {
      if (claims.nonce === undefined || !constantTimeEqual(claims.nonce, options.expectedNonce)) {
        return null;
      }
    }

    const jwksUrl = options.jwksUrl ?? GOOGLE_JWKS_URL;
    const cacheKey = `${jwksUrl}\0${header.kid}`;
    const hadCachedKey = (googleKeyCache.get(cacheKey)?.expiresAt ?? 0) > Date.now();
    let key = await fetchGoogleSigningKey(jwksUrl, header.kid, false);

    if (!key) {
      return null;
    }

    const signedBytes = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);

    let valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signedBytes);

    if (!valid && hadCachedKey) {
      key = await fetchGoogleSigningKey(jwksUrl, header.kid, true);

      if (key) {
        valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signedBytes);
      }
    }

    return valid ? claims : null;
  } catch {
    return null;
  }
}

export function isAllowedAdminGoogleIdentity(
  claims: Pick<GoogleIdTokenClaims, "sub" | "email" | "email_verified">,
  env: AuthEnv,
): boolean {
  const allowedSubs = parseCommaList(env.PAGEBIN_ADMIN_GOOGLE_SUBS, false);
  const allowedEmails = parseCommaList(env.PAGEBIN_ADMIN_GOOGLE_EMAILS, true);

  if (allowedSubs.length === 0 && allowedEmails.length === 0) {
    return false;
  }

  if (allowedSubs.includes(claims.sub)) {
    return true;
  }

  if (claims.email_verified === true && claims.email !== undefined) {
    const normalizedEmail = claims.email.trim().toLowerCase();

    if (normalizedEmail.length > 0 && allowedEmails.includes(normalizedEmail)) {
      return true;
    }
  }

  return false;
}

export interface RouteAuthOptions {
  hasPasskeys?: () => Promise<boolean>;
}

export async function routeAuth(
  request: Request,
  env: AuthEnv,
  url: URL,
  options?: RouteAuthOptions,
): Promise<Response | null> {
  if (request.method === "GET" && url.pathname === "/auth/login") {
    return handleAuthLogin(request, env, url, options);
  }

  if (request.method === "GET" && url.pathname === "/auth/google") {
    return handleAuthGoogle(request, env, url);
  }

  if (request.method === "GET" && url.pathname === "/auth/callback") {
    return handleAuthCallback(request, env, url);
  }

  if (request.method === "POST" && url.pathname === "/auth/logout") {
    return handleAuthLogout(request, env);
  }

  if (request.method === "GET" && url.pathname === "/auth/redeem") {
    return handleAuthRedeem(request, env, url);
  }

  return null;
}

export async function handleCreateLoginLink(
  request: Request,
  env: AuthEnv,
  url: URL,
): Promise<Response> {
  const publishToken = env.PAGEBIN_PUBLISH_TOKEN?.trim();

  if (!publishToken) {
    return authJson({ error: "Not found." }, 404);
  }

  if (!(await isValidPublishBearer(request, publishToken))) {
    return authJson({ error: "Unauthorized." }, 401);
  }

  if (!hasValidSessionSecret(env)) {
    return authJson({ error: "Session authentication is not configured." }, 503);
  }

  const adminOrigin = resolveAdminOrigin(env, url);

  if (!adminOrigin) {
    return authJson({ error: "Invalid PAGEBIN_ADMIN_ORIGIN configuration." }, 500);
  }

  const id = randomBase64Url(16);
  const token = randomBase64Url(32);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + LOGIN_LINK_TTL_MS).toISOString();

  const record: LoginLinkRecord = {
    tokenHash: await sha256Hex(token),
    expiresAt,
    createdAt,
  };

  await env.ARTIFACTS.put(loginLinkKey(id), JSON.stringify(record), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  return authJson(
    {
      url: `${adminOrigin}/auth/redeem?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
      expiresAt,
    },
    201,
  );
}

export async function cleanupExpiredLoginLinks(env: AuthEnv): Promise<void> {
  let cursor: string | undefined;

  do {
    const options: R2ListOptions = cursor
      ? { cursor, prefix: LOGIN_LINK_PREFIX }
      : { prefix: LOGIN_LINK_PREFIX };

    const result = await env.ARTIFACTS.list(options);

    cursor = result.truncated ? result.cursor : undefined;

    for (const object of result.objects) {
      try {
        const stored = await env.ARTIFACTS.get(object.key);

        if (!stored) {
          continue;
        }

        const record = parseLoginLinkRecord(JSON.parse(await stored.text()));
        const expiresAtMs = record ? Date.parse(record.expiresAt) : Number.NaN;

        if (!record || record.usedAt || Number.isNaN(expiresAtMs) || Date.now() >= expiresAtMs) {
          await env.ARTIFACTS.delete(object.key);
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          await env.ARTIFACTS.delete(object.key).catch((deleteError) => {
            console.error("Failed to delete malformed login link.", object.key, deleteError);
          });
          continue;
        }

        console.error("Failed to clean up login link.", object.key, error);
      }
    }
  } while (cursor);
}

async function handleAuthLogin(
  request: Request,
  env: AuthEnv,
  url: URL,
  options?: RouteAuthOptions,
): Promise<Response> {
  const next = sanitizeNextPath(url.searchParams.get("next"), env);
  const existing = await readSessionCookie(request, env);

  if (existing) {
    const headers = authSecureHeaders({ Location: next });

    if (existing.refreshedCookie) {
      headers.append("Set-Cookie", existing.refreshedCookie);
    }

    return new Response(null, { status: 302, headers });
  }

  const errorCode = url.searchParams.get("error");

  const hasPasskeys = options?.hasPasskeys ? await options.hasPasskeys() : false;

  return renderLoginPageResponse(errorCode, next, 200, {
    google: isGoogleLoginConfigured(env),
    passkeys: hasPasskeys,
    publicOrigin: configuredPublicOrigin(env),
  });
}

async function handleAuthGoogle(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const clientId = env.PAGEBIN_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.PAGEBIN_GOOGLE_CLIENT_SECRET?.trim();
  const key = await importSessionHmacKey(env, ["sign"]);

  if (!clientId || !clientSecret || !key || !hasAdminGoogleAllowlist(env)) {
    return redirectResponse("/auth/login?error=config");
  }

  const state = randomBase64Url(32);
  const nonce = randomBase64Url(32);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const next = withoutFragment(sanitizeNextPath(url.searchParams.get("next"), env));
  const fragmentKey = url.searchParams.get("fk");
  const now = Math.floor(Date.now() / 1000);

  const statePayload: OAuthStatePayload = {
    state,
    nonce,
    codeVerifier,
    next,
    ...(next !== "/" && fragmentKey && FRAGMENT_KEY_PATTERN.test(fragmentKey)
      ? { fk: fragmentKey }
      : {}),
    exp: now + OAUTH_STATE_TTL_SECONDS,
  };

  const signedState = await signHmacToken(key, OAUTH_STATE_SIGNING_CONTEXT, statePayload);

  const googleUrl = new URL(GOOGLE_AUTH_URL);
  googleUrl.searchParams.set("client_id", clientId);
  googleUrl.searchParams.set("redirect_uri", `${url.origin}/auth/callback`);
  googleUrl.searchParams.set("response_type", "code");
  googleUrl.searchParams.set("scope", "openid email");
  googleUrl.searchParams.set("state", state);
  googleUrl.searchParams.set("nonce", nonce);
  googleUrl.searchParams.set("code_challenge", codeChallenge);
  googleUrl.searchParams.set("code_challenge_method", "S256");
  googleUrl.searchParams.set("prompt", "select_account");

  const headers = authSecureHeaders({ Location: googleUrl.toString() });
  headers.append(
    "Set-Cookie",
    formatOAuthStateSetCookie(request, signedState, OAUTH_STATE_TTL_SECONDS),
  );

  return new Response(null, { status: 302, headers });
}

async function handleAuthCallback(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const clearState = formatOAuthStateSetCookie(request, "", 0);

  const failRedirect = (errorCode: string): Response => {
    const headers = authSecureHeaders({ Location: `/auth/login?error=${errorCode}` });
    headers.append("Set-Cookie", clearState);

    return new Response(null, { status: 302, headers });
  };

  const clientId = env.PAGEBIN_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.PAGEBIN_GOOGLE_CLIENT_SECRET?.trim();
  const verifyKey = await importSessionHmacKey(env, ["verify"]);

  if (!clientId || !clientSecret || !verifyKey || !hasAdminGoogleAllowlist(env)) {
    return failRedirect("config");
  }

  const oauthError = url.searchParams.get("error");

  if (oauthError) {
    return failRedirect(oauthError === "access_denied" ? "access_denied" : "exchange_failed");
  }

  const stateParam = url.searchParams.get("state");
  const codeParam = url.searchParams.get("code");
  const stateCookie = readFirstCookie(request.headers.get("Cookie"), OAUTH_STATE_COOKIE_NAME);

  if (!stateParam || !codeParam || !stateCookie) {
    return failRedirect("invalid_state");
  }

  const rawState = await verifyHmacToken(verifyKey, OAUTH_STATE_SIGNING_CONTEXT, stateCookie);
  const statePayload = rawState === null ? null : parseOAuthStatePayload(rawState);
  const now = Math.floor(Date.now() / 1000);

  if (
    !statePayload ||
    statePayload.exp <= now ||
    !constantTimeEqual(stateParam, statePayload.state)
  ) {
    return failRedirect("invalid_state");
  }

  const tokenBody = new URLSearchParams({
    code: codeParam,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: `${url.origin}/auth/callback`,
    grant_type: "authorization_code",
    code_verifier: statePayload.codeVerifier,
  });

  let idToken: string | null = null;

  try {
    const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody.toString(),
    });

    if (!tokenResponse.ok) {
      return failRedirect("exchange_failed");
    }

    idToken = parseTokenEndpointIdToken(await tokenResponse.json());
  } catch {
    return failRedirect("exchange_failed");
  }

  if (!idToken) {
    return failRedirect("exchange_failed");
  }

  const claims = await verifyGoogleIdToken(idToken, {
    expectedAudiences: [clientId],
    expectedNonce: statePayload.nonce,
  });

  if (!claims) {
    return failRedirect("exchange_failed");
  }

  if (!isAllowedAdminGoogleIdentity(claims, env)) {
    const response = renderLoginPageResponse("unauthorized", "/", 403, {
      google: true,
      passkeys: false,
      publicOrigin: null,
    });

    const headers = new Headers(response.headers);
    headers.append("Set-Cookie", clearState);

    return new Response(response.body, { status: 403, headers });
  }

  const sessionCookie = await mintSessionCookie(request, env, {
    sub: claims.sub,
    ...(claims.email ? { email: claims.email } : {}),
  });

  const next = withoutFragment(sanitizeNextPath(statePayload.next, env));

  if (statePayload.fk) {
    const page = renderOAuthCompletePage(next, statePayload.fk);
    page.headers.append("Set-Cookie", clearState);
    page.headers.append("Set-Cookie", sessionCookie);

    return page;
  }

  const headers = authSecureHeaders({ Location: next });
  headers.append("Set-Cookie", clearState);
  headers.append("Set-Cookie", sessionCookie);

  return new Response(null, { status: 302, headers });
}

function withoutFragment(next: string): string {
  const hashIndex = next.indexOf("#");

  return hashIndex === -1 ? next : next.slice(0, hashIndex);
}

function renderOAuthCompletePage(next: string, fragmentKey: string): Response {
  const safeNext = escapeHtml(next);

  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow,noarchive">
<noscript><meta http-equiv="refresh" content="0;url=${safeNext}"></noscript>
<title>Signing in · PageBin</title>
<style>:root{color-scheme:dark}body{margin:0;padding:24px;background:#000;color:#a1a1aa;font:14px/1.5 ui-sans-serif,system-ui,sans-serif}a{color:#60a5fa}</style>
</head>
<body>
<p>Signed in. <a id="continue" href="${safeNext}" data-fk="${escapeHtml(fragmentKey)}">Continue</a></p>
<script>${OAUTH_COMPLETE_SCRIPT}</script>
</body>
</html>`;

  return new Response(body, {
    status: 200,
    headers: authSecureHeaders({
      "Content-Security-Policy": OAUTH_COMPLETE_CSP,
      "Content-Type": "text/html; charset=utf-8",
    }),
  });
}

function handleAuthLogout(request: Request, env: AuthEnv): Response {
  if (request.headers.get("X-PageBin-Dashboard") !== "1") {
    return authJson({ error: "Missing dashboard mutation header." }, 403);
  }

  const headers = authSecureHeaders({ "Content-Type": "application/json; charset=utf-8" });
  headers.append("Set-Cookie", clearSessionCookie(request, env));

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function handleAuthRedeem(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  if (!env.PAGEBIN_PUBLISH_TOKEN?.trim() || !hasValidSessionSecret(env)) {
    return new Response("Not found.\n", {
      status: 404,
      headers: authSecureHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
    });
  }

  const id = url.searchParams.get("id");
  const token = url.searchParams.get("token");

  if (!id || !token || !LOGIN_LINK_ID_PATTERN.test(id) || token.length < 16 || token.length > 256) {
    return redirectResponse("/auth/login?error=redeem_failed");
  }

  const key = loginLinkKey(id);
  const object = await env.ARTIFACTS.get(key);

  if (!object) {
    return redirectResponse("/auth/login?error=redeem_failed");
  }

  let record: LoginLinkRecord | null = null;

  try {
    record = parseLoginLinkRecord(JSON.parse(await object.text()));
  } catch {
    record = null;
  }

  const expiresAtMs = record ? Date.parse(record.expiresAt) : Number.NaN;

  if (
    !record ||
    record.usedAt ||
    Number.isNaN(expiresAtMs) ||
    Date.now() >= expiresAtMs ||
    !constantTimeEqual(await sha256Hex(token), record.tokenHash)
  ) {
    return redirectResponse("/auth/login?error=redeem_failed");
  }

  const consumed: LoginLinkRecord = {
    ...record,
    usedAt: new Date().toISOString(),
  };

  const claimed = await env.ARTIFACTS.put(key, JSON.stringify(consumed), {
    onlyIf: { etagMatches: object.etag },
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  if (!claimed) {
    return redirectResponse("/auth/login?error=redeem_failed");
  }

  await env.ARTIFACTS.delete(key).catch(() => undefined);

  const sessionCookie = await mintSessionCookie(request, env, { sub: "login-link" });
  const headers = authSecureHeaders({ Location: "/" });
  headers.append("Set-Cookie", sessionCookie);

  return new Response(null, { status: 302, headers });
}

function loginErrorMessage(code: string | null): string | undefined {
  switch (code) {
    case "access_denied":
      return "Google sign-in was cancelled or denied.";
    case "unauthorized":
      return "This Google account is not authorized to access PageBin.";
    case "invalid_state":
      return "Sign-in session expired or did not match. Please try again.";
    case "config":
      return "Google sign-in is not configured for this environment.";
    case "redeem_failed":
      return "Login link is invalid, expired, or has already been used.";
    case "exchange_failed":
      return "Unable to complete Google sign-in. Please try again.";
    default:
      return undefined;
  }
}

interface LoginMethods {
  google: boolean;
  passkeys: boolean;
  publicOrigin: string | null;
}

function loginSubtitle({ google, passkeys }: LoginMethods): string {
  if (google && passkeys) {
    return "Sign in with a passkey or your authorized Google account to manage artifacts.";
  }

  if (google) return "Sign in with your authorized Google account to manage artifacts.";

  if (passkeys) return "Sign in with a passkey to manage artifacts.";

  return "Sign in with a one-time link from <code>pagebin auth login-link</code>.";
}

function renderLoginPageResponse(
  errorCode: string | null,
  next: string,
  status: number,
  methods: LoginMethods,
): Response {
  const hasPasskeys = methods.passkeys;
  const safeError = loginErrorMessage(errorCode);

  const googleHref =
    next !== "/" ? `/auth/google?next=${encodeURIComponent(next)}` : "/auth/google";

  const googleButton = methods.google
    ? `<a class="btn" id="googleBtn" href="${escapeHtml(googleHref)}">Sign in with Google</a>`
    : "";

  const errorBlock = hasPasskeys
    ? `<p class="error" id="loginError" role="alert"${safeError ? "" : " hidden"}>${safeError ? escapeHtml(safeError) : ""}</p>`
    : safeError
      ? `<p class="error" role="alert">${escapeHtml(safeError)}</p>`
      : "";

  const subtitle = loginSubtitle(methods);

  const actionsBlock = hasPasskeys
    ? `<div class="actions">
<button type="button" class="btn btn-primary" id="passkeyBtn" data-next="${escapeHtml(next)}" data-public-origin="${escapeHtml(methods.publicOrigin ?? "")}">Sign in with Passkey</button>
${googleButton}
</div>`
    : googleButton;

  const passkeyScript = hasPasskeys
    ? `
<script>
(() => {
  const btn = document.getElementById("passkeyBtn");
  const errEl = document.getElementById("loginError");
  if (!btn) return;
  if (!window.PublicKeyCredential || !navigator.credentials || typeof navigator.credentials.get !== "function") {
    btn.hidden = true;
    return;
  }
  function b64uToBytes(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function bytesToB64u(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  }
  function setError(message) {
    if (!errEl) return;
    errEl.textContent = message || "";
    errEl.hidden = !message;
  }
  let busy = false;
  btn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    btn.textContent = "Waiting for passkey…";
    setError("");
    try {
      const optRes = await fetch("/auth/passkeys/login/options", { method: "POST" });
      const optData = await optRes.json().catch(() => null);
      if (!optRes.ok || !optData || !optData.options || !optData.challengeId) {
        throw new Error((optData && optData.error) || "Unable to start passkey sign-in.");
      }
      const opts = optData.options;
      const publicKey = {
        ...opts,
        challenge: b64uToBytes(opts.challenge),
        allowCredentials: Array.isArray(opts.allowCredentials)
          ? opts.allowCredentials.map((cred) => ({ ...cred, id: b64uToBytes(cred.id) }))
          : [],
      };
      const credential = await navigator.credentials.get({ publicKey });
      if (!credential || !credential.response) {
        throw new Error("Passkey sign-in was cancelled.");
      }
      const assertion = credential.response;
      const body = {
        challengeId: optData.challengeId,
        mode: "session",
        response: {
          id: credential.id,
          rawId: bytesToB64u(new Uint8Array(credential.rawId)),
          response: {
            clientDataJSON: bytesToB64u(new Uint8Array(assertion.clientDataJSON)),
            authenticatorData: bytesToB64u(new Uint8Array(assertion.authenticatorData)),
            signature: bytesToB64u(new Uint8Array(assertion.signature)),
            ...(assertion.userHandle ? { userHandle: bytesToB64u(new Uint8Array(assertion.userHandle)) } : {}),
          },
        },
      };
      const verifyRes = await fetch("/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const verifyData = await verifyRes.json().catch(() => null);
      if (!verifyRes.ok) {
        throw new Error((verifyData && verifyData.error) || "Passkey verification failed.");
      }
      const nextPath = btn.dataset.next || "/";
      const publicOrigin = btn.dataset.publicOrigin || "";
      const isLocalPath = nextPath.startsWith("/") && !nextPath.startsWith("//");
      const isViewerUrl = publicOrigin !== "" && nextPath.startsWith(publicOrigin + "/");
      location.assign(isLocalPath || isViewerUrl ? nextPath : "/");
    } catch (error) {
      if (error && error.name === "NotAllowedError") {
        setError("Passkey sign-in was cancelled or timed out.");
      } else {
        setError((error && error.message) || "Passkey sign-in failed.");
      }
      busy = false;
      btn.disabled = false;
      btn.textContent = "Sign in with Passkey";
    }
  });
})();
</script>`
    : "";

  const carriesFragment = next !== "/" && (methods.google || hasPasskeys);
  const fragmentScript = carriesFragment ? `\n<script>${LOGIN_FRAGMENT_SCRIPT}</script>` : "";

  const csp = hasPasskeys
    ? LOGIN_PAGE_PASSKEY_CSP
    : carriesFragment
      ? LOGIN_PAGE_FRAGMENT_CSP
      : LOGIN_PAGE_CSP;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Sign in · PageBin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{min-height:100dvh;margin:0;display:grid;place-items:center;padding:24px;background:#000000;color:#fafafa;font:14px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(100%,380px);padding:32px;border:1px solid #1e1e24;border-radius:12px;background:#09090b}
.brand{display:inline-flex;align-items:center;gap:8px;margin-bottom:20px;font-size:15px;font-weight:600;letter-spacing:-.02em;color:#fafafa}
.brand img{width:20px;height:20px;display:block;border-radius:5px}
h1{margin:0 0 8px;font-size:20px;font-weight:600;line-height:1.2;letter-spacing:-.02em}
p{margin:0 0 22px;color:#a1a1aa}
.error{margin:0 0 18px;padding:10px 12px;border:1px solid rgba(248,113,113,.32);border-radius:8px;background:rgba(248,113,113,.1);color:#fca5a5;font-size:13px}
.actions{display:flex;flex-direction:column;gap:10px}
.btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:40px;padding:0 16px;border:1px solid #2c2c36;border-radius:8px;background:#121216;color:#fafafa;font-family:inherit;font-size:14px;font-weight:500;line-height:1;text-decoration:none;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.btn:hover:not(:disabled){background:#17171d;border-color:#60a5fa}
.btn-primary{border-color:rgba(96,165,250,.45);background:rgba(96,165,250,.14)}
.btn-primary:hover:not(:disabled){background:rgba(96,165,250,.22);border-color:#60a5fa}
.btn:disabled{opacity:.6;cursor:default}
.btn:focus-visible{outline:2px solid #60a5fa;outline-offset:2px}
</style>
</head>
<body>
<main>
<div class="brand"><img src="/icons/pagebin.svg" alt="" width="20" height="20"><span>PageBin</span></div>
<h1>Admin sign in</h1>
<p>${subtitle}</p>
${errorBlock}
${actionsBlock}
</main>${fragmentScript}${passkeyScript}
</body>
</html>`;

  return new Response(html, {
    status,
    headers: authSecureHeaders({
      "Content-Security-Policy": csp,
      "Content-Type": "text/html; charset=utf-8",
    }),
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: authSecureHeaders({ Location: location }),
  });
}

function authJson<T>(payload: T, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: authSecureHeaders({ "Content-Type": "application/json; charset=utf-8" }),
  });
}

function authSecureHeaders(headers: HeadersInit = {}): Headers {
  const next = new Headers(headers);

  next.set("Cache-Control", "private, max-age=0, no-store, no-transform");
  next.set("Referrer-Policy", "no-referrer");
  next.set("X-Content-Type-Options", "nosniff");
  next.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  next.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");

  return next;
}

// next is a same-origin path, or an absolute URL on the public viewer origin so that signing in
// from an owner-only artifact on page-bin.com lands back on that artifact.
export function sanitizeNextPath(raw: string | null | undefined, env: AuthEnv): string {
  if (!raw || raw.includes("\\") || hasControlCharacter(raw)) {
    return "/";
  }

  const viewerOrigin = configuredPublicOrigin(env);

  if (!raw.startsWith("/")) {
    return viewerOrigin ? sanitizeViewerUrl(raw, viewerOrigin) : "/";
  }

  if (raw.startsWith("//")) {
    return "/";
  }

  try {
    const parsed = new URL(raw, "https://pagebin.invalid");

    if (parsed.origin !== "https://pagebin.invalid" || !isAllowedNextPathname(parsed.pathname)) {
      return "/";
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function sanitizeViewerUrl(raw: string, viewerOrigin: string): string {
  if (!raw.toLowerCase().startsWith(`${viewerOrigin.toLowerCase()}/`)) {
    return "/";
  }

  try {
    const parsed = new URL(raw);

    if (
      parsed.origin !== viewerOrigin ||
      parsed.username ||
      parsed.password ||
      !isAllowedNextPathname(parsed.pathname)
    ) {
      return "/";
    }

    return parsed.toString();
  } catch {
    return "/";
  }
}

function isAllowedNextPathname(pathname: string): boolean {
  return !pathname.startsWith("//") && pathname !== "/auth" && !pathname.startsWith("/auth/");
}

function configuredPublicOrigin(env: AuthEnv): string | null {
  const configured = env.PAGEBIN_PUBLIC_ORIGIN?.trim();

  if (!configured) return null;

  try {
    const url = new URL(configured);

    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

function formatSessionSetCookie(
  request: Request,
  env: AuthEnv,
  value: string,
  maxAge: number,
): string {
  const url = new URL(request.url);
  const parts = [`${SESSION_COOKIE_NAME}=${value}`, "HttpOnly", "Path=/", "SameSite=Lax"];

  if (url.protocol === "https:") {
    parts.push("Secure");
  }

  const domain = sessionCookieDomain(url.hostname, env);

  if (domain) {
    parts.push(`Domain=${domain}`);
  }

  parts.push(`Max-Age=${maxAge}`);

  return parts.join("; ");
}

function formatOAuthStateSetCookie(request: Request, value: string, maxAge: number): string {
  const url = new URL(request.url);
  const parts = [`${OAUTH_STATE_COOKIE_NAME}=${value}`, "HttpOnly", "Path=/auth", "SameSite=Lax"];

  if (url.protocol === "https:") {
    parts.push("Secure");
  }

  parts.push(`Max-Age=${maxAge}`);

  return parts.join("; ");
}

function sessionCookieDomain(requestHostname: string, env: AuthEnv): string | null {
  const configured = env.PAGEBIN_SESSION_COOKIE_DOMAIN?.trim().toLowerCase().replace(/^\.+/, "");

  if (!configured || !configured.includes(".") || isIpOrLocalhost(configured)) {
    return null;
  }

  if (configured === "workers.dev" || configured.endsWith(".workers.dev")) {
    return null;
  }

  const host = requestHostname.toLowerCase().replace(/\.+$/, "");

  if (!host || isIpOrLocalhost(host) || host === "workers.dev" || host.endsWith(".workers.dev")) {
    return null;
  }

  if (host === configured || host.endsWith(`.${configured}`)) {
    return configured;
  }

  return null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }

  return false;
}

function isIpOrLocalhost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return true;
  }

  if (hostname.includes(":") || hostname.startsWith("[")) {
    return true;
  }

  return /^\d+(?:\.\d+){3}$/.test(hostname);
}

function configuredSessionVersion(env: AuthEnv): string {
  return env.PAGEBIN_SESSION_VERSION?.trim() || "1";
}

export function hasValidSessionSecret(env: AuthEnv): boolean {
  const secret = env.PAGEBIN_SESSION_SECRET;

  if (!secret || secret.trim().length === 0) {
    return false;
  }

  return new TextEncoder().encode(secret).byteLength >= MIN_SESSION_SECRET_BYTES;
}

function isGoogleLoginConfigured(env: AuthEnv): boolean {
  return (
    Boolean(env.PAGEBIN_GOOGLE_CLIENT_ID?.trim() && env.PAGEBIN_GOOGLE_CLIENT_SECRET?.trim()) &&
    hasAdminGoogleAllowlist(env) &&
    hasValidSessionSecret(env)
  );
}

export function hasAdminGoogleAllowlist(env: AuthEnv): boolean {
  return (
    parseCommaList(env.PAGEBIN_ADMIN_GOOGLE_SUBS, false).length > 0 ||
    parseCommaList(env.PAGEBIN_ADMIN_GOOGLE_EMAILS, true).length > 0
  );
}

async function importSessionHmacKey(
  env: AuthEnv,
  usages: ("sign" | "verify")[],
): Promise<CryptoKey | null> {
  if (!hasValidSessionSecret(env) || !env.PAGEBIN_SESSION_SECRET) {
    return null;
  }

  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.PAGEBIN_SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

// "frame" grants open standard documents on the frame origin; "raw" grants open strict-sandbox
// documents, which load through /raw/ in an opaque-origin iframe that sends no session cookie.
export type FrameGrantRoute = "frame" | "raw";

export interface FrameGrantBinding {
  id: string;
  version: number;
  tokenHash: string;
  route: FrameGrantRoute;
  // Identifies the bytes the grant opens, so a version number reused by replaced content never
  // inherits an older grant.
  contentIdentity: string;
}

interface FrameGrantPayload {
  id: string;
  v: number;
  r: FrameGrantRoute;
  exp: number;
}

let ephemeralFrameKey: Promise<CryptoKey> | null = null;

// Owner-only documents load their frame on another origin that never sees the session cookie, so
// the viewer hands the frame a short-lived grant instead of the capability token. Grants are signed
// with the session secret and bound to the token hash, so a reissue revokes them. Without a session
// secret only local dev hosts, which skip sign-in anyway, may use a per-isolate key.
async function frameGrantKey(env: AuthEnv, allowEphemeralKey: boolean): Promise<CryptoKey | null> {
  if (hasValidSessionSecret(env) && env.PAGEBIN_SESSION_SECRET) {
    return crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.PAGEBIN_SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }

  if (!allowEphemeralKey) return null;

  ephemeralFrameKey ??= crypto.subtle.importKey(
    "raw",
    crypto.getRandomValues(new Uint8Array(32)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

  return ephemeralFrameKey;
}

function frameGrantContext(binding: FrameGrantBinding): string {
  return `${FRAME_GRANT_SIGNING_CONTEXT}${binding.tokenHash}.${binding.contentIdentity}.`;
}

export function isFrameGrant(credential: string): boolean {
  return credential.includes(".");
}

export interface MintedFrameGrant {
  grant: string;
  expiresAt: number;
}

export async function mintFrameGrant(
  env: AuthEnv,
  binding: FrameGrantBinding,
  allowEphemeralKey: boolean,
): Promise<MintedFrameGrant | null> {
  const key = await frameGrantKey(env, allowEphemeralKey);

  if (!key) return null;

  const exp = Math.floor(Date.now() / 1000) + FRAME_GRANT_TTL_SECONDS;

  const payload: FrameGrantPayload = {
    id: binding.id,
    v: binding.version,
    r: binding.route,
    exp,
  };

  return {
    grant: await signHmacToken(key, frameGrantContext(binding), payload),
    expiresAt: exp * 1000,
  };
}

export async function verifyFrameGrant(
  env: AuthEnv,
  grant: string,
  binding: FrameGrantBinding,
  allowEphemeralKey: boolean,
): Promise<boolean> {
  const key = await frameGrantKey(env, allowEphemeralKey);

  if (!key) return false;

  const payload = parseFrameGrantPayload(
    await verifyHmacToken(key, frameGrantContext(binding), grant),
  );

  return (
    payload !== null &&
    payload.id === binding.id &&
    payload.v === binding.version &&
    payload.r === binding.route &&
    Math.floor(Date.now() / 1000) < payload.exp
  );
}

async function signHmacToken<T>(key: CryptoKey, context: string, payload: T): Promise<string> {
  const encodedPayload = base64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = new TextEncoder().encode(`${context}${encodedPayload}`);
  const signature = await crypto.subtle.sign("HMAC", key, signingInput);

  return `${encodedPayload}.${base64Url(new Uint8Array(signature))}`;
}

// Verifies HMAC-SHA256 signature and decodes JSON payload for subsequent strict schema validation.
// oxlint-disable-next-line anti-slop/no-unknown-returns -- Callers pass the decoded JSON value directly into a strict validator.
async function verifyHmacToken(key: CryptoKey, context: string, token: string): Promise<unknown> {
  const parts = token.split(".");

  if (parts.length !== 2) {
    return null;
  }

  const [encodedPayload, encodedSignature] = parts;

  if (!encodedPayload || !encodedSignature) {
    return null;
  }

  const signature = decodeBase64Url(encodedSignature);
  const payloadBytes = decodeBase64Url(encodedPayload);

  if (!signature || !payloadBytes) {
    return null;
  }

  const signingInput = new TextEncoder().encode(`${context}${encodedPayload}`);
  const valid = await crypto.subtle.verify("HMAC", key, signature, signingInput);

  if (!valid) {
    return null;
  }

  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes),
    );
  } catch {
    return null;
  }
}

async function fetchGoogleSigningKey(
  jwksUrl: string,
  kid: string,
  forceRefresh: boolean,
): Promise<CryptoKey | null> {
  const cacheKey = `${jwksUrl}\0${kid}`;
  const nowMs = Date.now();

  if (!forceRefresh) {
    const cached = googleKeyCache.get(cacheKey);

    if (cached && cached.expiresAt > nowMs) {
      return cached.key;
    }

    if (cached) {
      googleKeyCache.delete(cacheKey);
    }
  }

  const certsResponse = await fetch(jwksUrl, {
    cf: forceRefresh ? { cacheTtl: 0 } : { cacheTtl: 3600, cacheEverything: true },
  });

  if (!certsResponse.ok) {
    return null;
  }

  const jwk = parseGoogleJwk(await certsResponse.json(), kid);

  if (!jwk) {
    return null;
  }

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

  setBoundedCache(
    googleKeyCache,
    cacheKey,
    { key, expiresAt: nowMs + GOOGLE_KEY_CACHE_TTL_MS },
    GOOGLE_KEY_CACHE_MAX_ENTRIES,
  );

  return key;
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;

    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }

  cache.set(key, value);
}

function resolveAdminOrigin(env: AuthEnv, url: URL): string | null {
  const configured = env.PAGEBIN_ADMIN_ORIGIN?.trim();

  if (configured) {
    try {
      const parsed = new URL(configured);

      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
    } catch {
      return null;
    }
  }

  if (url.hostname === "api.page-bin.com") {
    return "https://admin.page-bin.com";
  }

  return url.origin;
}

async function isValidPublishBearer(request: Request, expectedToken: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);

  if (!match?.[1]) {
    return false;
  }

  const providedHash = await sha256Hex(match[1]);
  const expectedHash = await sha256Hex(expectedToken);

  return constantTimeEqual(providedHash, expectedHash);
}

function loginLinkKey(id: string): string {
  return `${LOGIN_LINK_PREFIX}${id}.json`;
}

function parseCommaList(raw: string | undefined, lowercase: boolean): string[] {
  if (!raw) {
    return [];
  }

  const entries: string[] = [];

  for (const part of raw.split(",")) {
    const trimmed = part.trim();

    if (trimmed) {
      entries.push(lowercase ? trimmed.toLowerCase() : trimmed);
    }
  }

  return entries;
}

function readAllCookies(header: string | null, name: string): string[] {
  if (!header) {
    return [];
  }

  const values: string[] = [];

  for (const part of header.split(";")) {
    const eqIndex = part.indexOf("=");

    if (eqIndex <= 0) {
      continue;
    }

    const key = part.slice(0, eqIndex).trim();

    if (key === name) {
      const value = part.slice(eqIndex + 1).trim();

      if (value) {
        values.push(value);
      }
    }
  }

  return values;
}

function readFirstCookie(header: string | null, name: string): string | null {
  return readAllCookies(header, name)[0] ?? null;
}

// Validate untrusted JSON structures from cookies, OIDC tokens, JWKS responses, and R2 login links.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSessionPayload(value: unknown): SessionPayload | null {
  if (
    !isPlainObject(value) ||
    typeof value.sub !== "string" ||
    !value.sub ||
    value.role !== "admin" ||
    typeof value.iat !== "number" ||
    !Number.isFinite(value.iat) ||
    typeof value.exp !== "number" ||
    !Number.isFinite(value.exp) ||
    typeof value.v !== "string" ||
    !value.v
  ) {
    return null;
  }

  if (value.email !== undefined && typeof value.email !== "string") {
    return null;
  }

  return {
    sub: value.sub,
    ...(value.email !== undefined ? { email: value.email } : {}),
    role: "admin",
    iat: value.iat,
    exp: value.exp,
    v: value.v,
  };
}

function parseFrameGrantPayload(value: unknown): FrameGrantPayload | null {
  if (
    !isPlainObject(value) ||
    typeof value.id !== "string" ||
    typeof value.v !== "number" ||
    !Number.isSafeInteger(value.v) ||
    (value.r !== "frame" && value.r !== "raw") ||
    typeof value.exp !== "number" ||
    !Number.isSafeInteger(value.exp)
  ) {
    return null;
  }

  return { id: value.id, v: value.v, r: value.r, exp: value.exp };
}

function parseOAuthStatePayload(value: unknown): OAuthStatePayload | null {
  if (
    !isPlainObject(value) ||
    typeof value.state !== "string" ||
    !value.state ||
    typeof value.nonce !== "string" ||
    !value.nonce ||
    typeof value.codeVerifier !== "string" ||
    !value.codeVerifier ||
    typeof value.next !== "string" ||
    (value.fk !== undefined &&
      (typeof value.fk !== "string" || !FRAGMENT_KEY_PATTERN.test(value.fk))) ||
    typeof value.exp !== "number" ||
    !Number.isFinite(value.exp)
  ) {
    return null;
  }

  return {
    state: value.state,
    nonce: value.nonce,
    codeVerifier: value.codeVerifier,
    next: value.next,
    ...(value.fk !== undefined ? { fk: value.fk } : {}),
    exp: value.exp,
  };
}

function parseGoogleJwtHeader(value: unknown): GoogleJwtHeader | null {
  if (
    !isPlainObject(value) ||
    value.alg !== "RS256" ||
    typeof value.kid !== "string" ||
    !value.kid
  ) {
    return null;
  }

  return { alg: "RS256", kid: value.kid };
}

function parseGoogleIdTokenClaims(value: unknown): GoogleIdTokenClaims | null {
  if (
    !isPlainObject(value) ||
    typeof value.sub !== "string" ||
    !value.sub ||
    typeof value.iss !== "string" ||
    typeof value.exp !== "number" ||
    !Number.isFinite(value.exp)
  ) {
    return null;
  }

  const aud = value.aud;

  if (
    typeof aud !== "string" &&
    !(Array.isArray(aud) && aud.every((item): item is string => typeof item === "string"))
  ) {
    return null;
  }

  if (value.email !== undefined && typeof value.email !== "string") {
    return null;
  }

  if (value.email_verified !== undefined && typeof value.email_verified !== "boolean") {
    return null;
  }

  if (value.nonce !== undefined && typeof value.nonce !== "string") {
    return null;
  }

  if (value.iat !== undefined && (typeof value.iat !== "number" || !Number.isFinite(value.iat))) {
    return null;
  }

  if (value.nbf !== undefined && (typeof value.nbf !== "number" || !Number.isFinite(value.nbf))) {
    return null;
  }

  return {
    sub: value.sub,
    iss: value.iss,
    aud,
    exp: value.exp,
    ...(value.email !== undefined ? { email: value.email } : {}),
    ...(value.email_verified !== undefined ? { email_verified: value.email_verified } : {}),
    ...(value.iat !== undefined ? { iat: value.iat } : {}),
    ...(value.nbf !== undefined ? { nbf: value.nbf } : {}),
    ...(value.nonce !== undefined ? { nonce: value.nonce } : {}),
  };
}

function parseGoogleJwk(value: unknown, kid: string): JsonWebKey | null {
  if (!isPlainObject(value) || !Array.isArray(value.keys)) {
    return null;
  }

  const key = value.keys.find((entry) => isPlainObject(entry) && entry.kid === kid);

  if (
    !isPlainObject(key) ||
    key.kty !== "RSA" ||
    typeof key.n !== "string" ||
    typeof key.e !== "string"
  ) {
    return null;
  }

  if (key.use !== undefined && key.use !== "sig") {
    return null;
  }

  if (key.alg !== undefined && key.alg !== "RS256") {
    return null;
  }

  return { kty: "RSA", n: key.n, e: key.e };
}

function parseTokenEndpointIdToken(value: unknown): string | null {
  if (!isPlainObject(value) || typeof value.id_token !== "string" || !value.id_token) {
    return null;
  }

  return value.id_token;
}

function parseLoginLinkRecord(value: unknown): LoginLinkRecord | null {
  if (
    !isPlainObject(value) ||
    typeof value.tokenHash !== "string" ||
    !value.tokenHash ||
    typeof value.expiresAt !== "string" ||
    typeof value.createdAt !== "string"
  ) {
    return null;
  }

  if (value.usedAt !== undefined && typeof value.usedAt !== "string") {
    return null;
  }

  return {
    tokenHash: value.tokenHash,
    expiresAt: value.expiresAt,
    createdAt: value.createdAt,
    ...(value.usedAt !== undefined ? { usedAt: value.usedAt } : {}),
  };
}
// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);

  return base64Url(bytes);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return base64Url(new Uint8Array(digest));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!value || !BASE64URL_PATTERN.test(value)) {
    return null;
  }

  try {
    const padded = value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");

    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }

    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.max(leftBytes.length, rightBytes.length);
  let difference = leftBytes.length ^ rightBytes.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }

  return difference === 0;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
