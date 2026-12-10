export const TOKENS_STORE_KEY = "_auth/tokens.json";

const TOKENS_STORE_VERSION = 1;

const TOKEN_WRITE_ATTEMPTS = 4;

const STORE_CONTENT_TYPE = "application/json; charset=utf-8";

const MAX_TOKEN_NAME_LENGTH = 80;

const MAX_EXPIRY_DAYS = 3650;

const DEFAULT_MOBILE_EXPIRY_DAYS = 180;

const MAX_JSON_BODY_BYTES = 16 * 1024;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const TOKEN_SECRET_BYTES = 32;

const TOKEN_ID_BYTES = 16;

const TOKEN_PREFIX_VISIBLE_CHARS = 8;

const CLI_TOKEN_PREFIX = "pb_cli_";

const DEVICE_TOKEN_PREFIX = "pb_dev_";

const UNSAFE_NAME_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

const TOKEN_ROUTE_PREFIX = "/api/dashboard/tokens";

const TOKEN_ID_ROUTE_PATTERN = /^\/api\/dashboard\/tokens\/([^/]+)$/;

export type TokenScope = "publish" | "admin";

export type TokenKind = "cli" | "device";

export interface StoredTokenRecord {
  id: string;
  name: string;
  kind: TokenKind;
  prefix: string;
  scopes: TokenScope[];
  tokenHash: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export type PublicTokenRecord = Omit<StoredTokenRecord, "tokenHash">;

export interface TokenStore {
  version: 1;
  tokens: StoredTokenRecord[];
}

export interface CreateTokenInput {
  name: string;
  kind: TokenKind;
  scopes: TokenScope[];
  expiresInDays?: number | null;
  now?: number;
}

export interface CreateTokenResult {
  token: string;
  record: PublicTokenRecord;
}

export interface RevokeTokenResult {
  revoked: boolean;
  record?: PublicTokenRecord;
}

export interface MobileIdTokenClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
}

export interface MobileExchangeDeps {
  verifyIdToken: (idToken: string) => Promise<MobileIdTokenClaims | null>;
  isAllowedAdmin: (claims: MobileIdTokenClaims) => boolean;
}

export class TokenValidationError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "TokenValidationError";
  }
}

export class TokenStoreConflictError extends Error {
  readonly status = 409;

  constructor(message = "Token store changed concurrently. Retry the request.") {
    super(message);
    this.name = "TokenStoreConflictError";
  }
}

class TokenBodyTooLargeError extends Error {
  readonly status = 413;

  constructor(message = "Request body is too large.") {
    super(message);
    this.name = "TokenBodyTooLargeError";
  }
}

interface StoredTokenStore {
  store: TokenStore;
  etag: string | null;
}

interface StoreMutation<T> {
  store: TokenStore;
  result: T;
  write: boolean;
}

export async function listTokens(bucket: R2Bucket): Promise<PublicTokenRecord[]> {
  const { store } = await readTokenStore(bucket);

  return store.tokens.map(toPublicTokenRecord);
}

export async function createToken(
  bucket: R2Bucket,
  input: CreateTokenInput,
): Promise<CreateTokenResult> {
  const name = validateTokenName(input.name);
  const kind = validateTokenKind(input.kind);
  const scopes = validateTokenScopes(input.scopes);
  const expiresInDays = validateExpiresInDays(input.expiresInDays);
  const nowMs = validateNow(input.now);

  const secret = randomBase64Url(TOKEN_SECRET_BYTES);
  const kindPrefix = kind === "cli" ? CLI_TOKEN_PREFIX : DEVICE_TOKEN_PREFIX;
  const token = `${kindPrefix}${secret}`;
  const prefix = `${kindPrefix}${secret.slice(0, TOKEN_PREFIX_VISIBLE_CHARS)}`;
  const tokenHash = await sha256Hex(token);
  const createdAt = new Date(nowMs).toISOString();

  const expiresAt =
    expiresInDays === null ? null : new Date(nowMs + expiresInDays * MS_PER_DAY).toISOString();

  const record: StoredTokenRecord = {
    id: randomBase64Url(TOKEN_ID_BYTES),
    name,
    kind,
    prefix,
    scopes,
    tokenHash,
    createdAt,
    expiresAt,
    revokedAt: null,
  };

  await mutateTokenStore(bucket, (store) => ({
    store: {
      version: TOKENS_STORE_VERSION,
      tokens: [...store.tokens, record],
    },
    result: undefined,
    write: true,
  }));

  return {
    token,
    record: toPublicTokenRecord(record),
  };
}

export async function revokeToken(
  bucket: R2Bucket,
  id: string,
  now?: number,
): Promise<RevokeTokenResult> {
  const nowMs = validateNow(now);

  if (!id) {
    return { revoked: false };
  }

  return mutateTokenStore<RevokeTokenResult>(bucket, (store) => {
    const index = store.tokens.findIndex((entry) => entry.id === id);

    if (index === -1) {
      return {
        store,
        result: { revoked: false },
        write: false,
      };
    }

    const existing = store.tokens[index];

    if (!existing) {
      return {
        store,
        result: { revoked: false },
        write: false,
      };
    }

    if (existing.revokedAt !== null) {
      return {
        store,
        result: { revoked: true, record: toPublicTokenRecord(existing) },
        write: false,
      };
    }

    const updated: StoredTokenRecord = {
      ...existing,
      revokedAt: new Date(nowMs).toISOString(),
    };

    const nextTokens = [...store.tokens];

    nextTokens[index] = updated;

    return {
      store: {
        version: TOKENS_STORE_VERSION,
        tokens: nextTokens,
      },
      result: { revoked: true, record: toPublicTokenRecord(updated) },
      write: true,
    };
  });
}

export async function verifyBearerToken(
  bucket: R2Bucket,
  rawToken: string,
  requiredScope: TokenScope,
  now?: number,
): Promise<PublicTokenRecord | null> {
  if (!rawToken.startsWith(CLI_TOKEN_PREFIX) && !rawToken.startsWith(DEVICE_TOKEN_PREFIX)) {
    return null;
  }

  const nowMs = validateNow(now);
  const candidateHash = await sha256Hex(rawToken);
  const { store } = await readTokenStore(bucket);

  let matched: StoredTokenRecord | null = null;

  for (const record of store.tokens) {
    const hashMatches = timingSafeEqualHex(candidateHash, record.tokenHash);

    if (
      hashMatches &&
      record.revokedAt === null &&
      (record.expiresAt === null || nowMs < Date.parse(record.expiresAt)) &&
      record.scopes.includes(requiredScope)
    ) {
      matched = record;
    }
  }

  return matched ? toPublicTokenRecord(matched) : null;
}

export async function handleTokenManagementRoute(
  request: Request,
  bucket: R2Bucket,
  pathname: string,
): Promise<Response | null> {
  if (pathname === TOKEN_ROUTE_PREFIX) {
    if (request.method === "GET") {
      const tokens = await listTokens(bucket);

      return tokenJson({ tokens }, 200);
    }

    if (request.method === "POST") {
      return handleTokenErrors(async () => {
        const input = parseCreateTokenRequest(await readJsonObject(request));
        const created = await createToken(bucket, input);

        return tokenJson(created, 201);
      });
    }

    return methodNotAllowed("GET, POST");
  }

  const deleteMatch = TOKEN_ID_ROUTE_PATTERN.exec(pathname);

  if (deleteMatch?.[1]) {
    if (request.method !== "DELETE") {
      return methodNotAllowed("DELETE");
    }

    return handleTokenErrors(async () => {
      const id = decodeTokenIdSegment(deleteMatch[1]!);
      const result = await revokeToken(bucket, id);

      if (!result.revoked || !result.record) {
        return tokenJson({ error: "Token not found." }, 404);
      }

      return tokenJson({ revoked: true, record: result.record }, 200);
    });
  }

  return null;
}

export async function handleMobileExchange(
  request: Request,
  bucket: R2Bucket,
  deps: MobileExchangeDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return methodNotAllowed("POST");
  }

  return handleTokenErrors(async () => {
    const parsed = parseMobileExchangeRequest(await readJsonObject(request));
    const claims = await deps.verifyIdToken(parsed.idToken);

    if (!claims) {
      return tokenJson({ error: "Invalid ID token." }, 401);
    }

    if (!deps.isAllowedAdmin(claims)) {
      return tokenJson({ error: "Account is not authorized for admin access." }, 403);
    }

    const created = await createToken(bucket, {
      name: parsed.deviceName,
      kind: "device",
      scopes: ["admin", "publish"],
      expiresInDays: parsed.expiresInDays,
    });

    return tokenJson(created, 201);
  });
}

async function handleTokenErrors(action: () => Promise<Response>): Promise<Response> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof TokenValidationError ||
      error instanceof TokenStoreConflictError ||
      error instanceof TokenBodyTooLargeError
    ) {
      return tokenJson({ error: error.message }, error.status);
    }

    throw error;
  }
}

function decodeTokenIdSegment(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment);

    if (!decoded) {
      throw new TokenValidationError("Token id must not be empty.");
    }

    return decoded;
  } catch (error) {
    if (error instanceof TokenValidationError) {
      throw error;
    }

    throw new TokenValidationError("Token id is not valid URL encoding.");
  }
}

async function mutateTokenStore<T>(
  bucket: R2Bucket,
  mutator: (store: TokenStore) => StoreMutation<T>,
): Promise<T> {
  for (let attempt = 0; attempt < TOKEN_WRITE_ATTEMPTS; attempt += 1) {
    const { store, etag } = await readTokenStore(bucket);
    const mutation = mutator(store);

    if (!mutation.write) {
      return mutation.result;
    }

    const written = await bucket.put(TOKENS_STORE_KEY, JSON.stringify(mutation.store), {
      httpMetadata: { contentType: STORE_CONTENT_TYPE },
      onlyIf: etag !== null ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
    });

    if (written !== null) {
      return mutation.result;
    }
  }

  throw new TokenStoreConflictError();
}

async function readTokenStore(bucket: R2Bucket): Promise<StoredTokenStore> {
  const stored = await bucket.get(TOKENS_STORE_KEY);

  if (!stored) {
    return {
      store: { version: TOKENS_STORE_VERSION, tokens: [] },
      etag: null,
    };
  }

  const serialized = await stored.text();
  const parsed = parseStoredTokenStore(serialized);

  return {
    store: parsed,
    etag: stored.etag,
  };
}

function toPublicTokenRecord(record: StoredTokenRecord): PublicTokenRecord {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    prefix: record.prefix,
    scopes: [...record.scopes],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
  };
}

function validateTokenName(value: string): string {
  const trimmed = value.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TOKEN_NAME_LENGTH ||
    UNSAFE_NAME_PATTERN.test(trimmed)
  ) {
    throw new TokenValidationError(
      `Token name must be 1 to ${MAX_TOKEN_NAME_LENGTH} printable characters without control characters.`,
    );
  }

  return trimmed;
}

function validateTokenKind(value: TokenKind): TokenKind {
  if (value !== "cli" && value !== "device") {
    throw new TokenValidationError('Token kind must be "cli" or "device".');
  }

  return value;
}

function validateTokenScopes(scopes: TokenScope[]): TokenScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new TokenValidationError("Token scopes must be a non-empty array.");
  }

  const seen = new Set<TokenScope>();
  const validated: TokenScope[] = [];

  for (const scope of scopes) {
    if (scope !== "publish" && scope !== "admin") {
      throw new TokenValidationError('Token scopes may only contain "publish" or "admin".');
    }

    if (seen.has(scope)) {
      throw new TokenValidationError("Token scopes must be unique.");
    }

    seen.add(scope);
    validated.push(scope);
  }

  return validated;
}

function validateExpiresInDays(value: number | null | undefined): number | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_EXPIRY_DAYS) {
    throw new TokenValidationError(
      `expiresInDays must be null or an integer between 1 and ${MAX_EXPIRY_DAYS}.`,
    );
  }

  return value;
}

function validateNow(now: number | undefined): number {
  if (now === undefined) {
    return Date.now();
  }

  if (!Number.isFinite(now)) {
    throw new TokenValidationError("Timestamp must be a finite number.");
  }

  return now;
}

function randomBase64Url(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let diff = 0;

  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return diff === 0;
}

function tokenHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers({
    ...extra,
    "Content-Type": "application/json; charset=utf-8",
  });

  headers.set("Cache-Control", "private, max-age=0, no-store, no-transform");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");

  return headers;
}

function tokenJson<T>(payload: T, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: tokenHeaders(extra),
  });
}

function methodNotAllowed(allow: string): Response {
  return tokenJson({ error: "Method not allowed." }, 405, { Allow: allow });
}

// These helpers validate untrusted JSON request bodies and stored token payloads.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isTokenScope(value: unknown): value is TokenScope {
  return value === "publish" || value === "admin";
}

function isTokenKind(value: unknown): value is TokenKind {
  return value === "cli" || value === "device";
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const parsed = Date.parse(value);

  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function isStoredTokenRecord(value: unknown): value is StoredTokenRecord {
  return (
    isPlainObject(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    isTokenKind(value.kind) &&
    typeof value.prefix === "string" &&
    Array.isArray(value.scopes) &&
    value.scopes.length > 0 &&
    value.scopes.every(isTokenScope) &&
    typeof value.tokenHash === "string" &&
    SHA256_HEX_PATTERN.test(value.tokenHash) &&
    isIsoDate(value.createdAt) &&
    (value.expiresAt === null || isIsoDate(value.expiresAt)) &&
    (value.revokedAt === null || isIsoDate(value.revokedAt))
  );
}

function isTokenStore(value: unknown): value is TokenStore {
  return (
    isPlainObject(value) &&
    value.version === TOKENS_STORE_VERSION &&
    Array.isArray(value.tokens) &&
    value.tokens.every(isStoredTokenRecord)
  );
}

function parseStoredTokenStore(serialized: string): TokenStore {
  let parsed: unknown;

  try {
    parsed = JSON.parse(serialized);
  } catch (error) {
    throw new SyntaxError("Stored token file in R2 contains invalid JSON.", { cause: error });
  }

  if (!isTokenStore(parsed)) {
    throw new Error("Stored token file in R2 does not match token store version 1.");
  }

  return parsed;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();

  if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BODY_BYTES) {
    throw new TokenBodyTooLargeError();
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TokenValidationError("Request body must be valid JSON.");
  }

  if (!isPlainObject(parsed)) {
    throw new TokenValidationError("Request body must be a JSON object.");
  }

  return parsed;
}

function parseCreateTokenRequest(body: Record<string, unknown>): CreateTokenInput {
  if (!hasOnlyKeys(body, ["name", "kind", "scopes", "expiresInDays"])) {
    throw new TokenValidationError(
      "Request body may only contain name, kind, scopes, and expiresInDays.",
    );
  }

  if (typeof body.name !== "string") {
    throw new TokenValidationError("name must be a string.");
  }

  let kind: TokenKind = "cli";

  if (Object.hasOwn(body, "kind") && body.kind !== undefined) {
    if (!isTokenKind(body.kind)) {
      throw new TokenValidationError('kind must be "cli" or "device".');
    }

    kind = body.kind;
  }

  if (!Array.isArray(body.scopes) || !body.scopes.every(isTokenScope)) {
    throw new TokenValidationError('scopes must be an array of "publish" and/or "admin".');
  }

  let expiresInDays: number | null | undefined;

  if (Object.hasOwn(body, "expiresInDays") && body.expiresInDays !== undefined) {
    if (body.expiresInDays !== null && typeof body.expiresInDays !== "number") {
      throw new TokenValidationError("expiresInDays must be a number or null.");
    }

    expiresInDays = body.expiresInDays;
  }

  return {
    name: validateTokenName(body.name),
    kind,
    scopes: validateTokenScopes(body.scopes),
    ...(expiresInDays === undefined ? {} : { expiresInDays: validateExpiresInDays(expiresInDays) }),
  };
}

interface ParsedMobileExchangeRequest {
  idToken: string;
  deviceName: string;
  expiresInDays: number | null;
}

function parseMobileExchangeRequest(body: Record<string, unknown>): ParsedMobileExchangeRequest {
  if (!hasOnlyKeys(body, ["idToken", "deviceName", "expiresInDays"])) {
    throw new TokenValidationError(
      "Request body may only contain idToken, deviceName, and expiresInDays.",
    );
  }

  if (typeof body.idToken !== "string" || body.idToken.trim().length === 0) {
    throw new TokenValidationError("idToken must be a non-empty string.");
  }

  if (typeof body.deviceName !== "string") {
    throw new TokenValidationError("deviceName must be a string.");
  }

  const deviceName = validateTokenName(body.deviceName);
  let expiresInDays: number | null = DEFAULT_MOBILE_EXPIRY_DAYS;

  if (Object.hasOwn(body, "expiresInDays") && body.expiresInDays !== undefined) {
    if (body.expiresInDays !== null && typeof body.expiresInDays !== "number") {
      throw new TokenValidationError("expiresInDays must be a number or null.");
    }

    expiresInDays = validateExpiresInDays(body.expiresInDays);
  }

  return {
    idToken: body.idToken.trim(),
    deviceName,
    expiresInDays,
  };
}
// oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
