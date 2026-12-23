import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { ObjectStore, mutateObject, r2ObjectStore, type StoredText } from "./object-store";

export const TOKENS_STORE_KEY = "_auth/tokens.json";

const TOKENS_STORE_VERSION = 1;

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

const TokenScopeSchema = Schema.Literals(["publish", "admin"]);

const TokenKindSchema = Schema.Literals(["cli", "device"]);

const IsoDate = Schema.String.check(
  Schema.makeFilter((value) => {
    const parsed = Date.parse(value);

    return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
  }),
);

const StoredTokenRecordSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  kind: TokenKindSchema,
  prefix: Schema.String,
  scopes: Schema.mutable(Schema.Array(TokenScopeSchema)).check(Schema.isMinLength(1)),
  tokenHash: Schema.String.check(Schema.isPattern(SHA256_HEX_PATTERN)),
  createdAt: IsoDate,
  expiresAt: Schema.NullOr(IsoDate),
  revokedAt: Schema.NullOr(IsoDate),
});

const TokenStoreSchema = Schema.Struct({
  version: Schema.Literal(TOKENS_STORE_VERSION),
  tokens: Schema.mutable(Schema.Array(StoredTokenRecordSchema)),
});

// A guard, not a decoder: decoding drops keys the schema does not know, and the next write would
// then erase fields a newer Worker stored.
const isTokenStore = Schema.is(TokenStoreSchema);

export type TokenScope = typeof TokenScopeSchema.Type;

export type TokenKind = typeof TokenKindSchema.Type;

export type StoredTokenRecord = typeof StoredTokenRecordSchema.Type;

export type PublicTokenRecord = Omit<StoredTokenRecord, "tokenHash">;

export type TokenStore = typeof TokenStoreSchema.Type;

const tokenNameField = (field: string) =>
  Schema.String.annotate({ message: `${field} must be a string.` })
    .check(
      Schema.makeFilter((value) => {
        const trimmed = value.trim();

        return (
          (trimmed.length > 0 &&
            trimmed.length <= MAX_TOKEN_NAME_LENGTH &&
            !UNSAFE_NAME_PATTERN.test(trimmed)) ||
          `Token name must be 1 to ${MAX_TOKEN_NAME_LENGTH} printable characters without control characters.`
        );
      }),
    )
    .annotateKey({ messageMissingKey: `${field} must be a string.` });

const SCOPES_MESSAGE = 'scopes must be an array of "publish" and/or "admin".';

const TokenScopes = Schema.mutable(
  Schema.Array(TokenScopeSchema.annotate({ message: SCOPES_MESSAGE })),
)
  .annotate({ message: SCOPES_MESSAGE })
  .check(
    Schema.makeFilter((scopes) => scopes.length > 0 || "Token scopes must be a non-empty array."),
    Schema.makeFilter(
      (scopes) => new Set(scopes).size === scopes.length || "Token scopes must be unique.",
    ),
  )
  .annotateKey({ messageMissingKey: SCOPES_MESSAGE });

const ExpiresInDays = Schema.NullOr(
  Schema.Number.check(
    Schema.makeFilter(
      (days) =>
        (Number.isSafeInteger(days) && days >= 1 && days <= MAX_EXPIRY_DAYS) ||
        `expiresInDays must be null or an integer between 1 and ${MAX_EXPIRY_DAYS}.`,
    ),
  ),
).annotate({ message: "expiresInDays must be a number or null." });

const CreateTokenBody = Schema.Struct({
  name: tokenNameField("name"),
  kind: Schema.optionalKey(
    TokenKindSchema.annotate({ message: 'kind must be "cli" or "device".' }),
  ),
  scopes: TokenScopes,
  expiresInDays: Schema.optionalKey(ExpiresInDays),
}).annotate({
  message: "Request body must be a JSON object.",
  messageUnexpectedKey: "Request body may only contain name, kind, scopes, and expiresInDays.",
});

const CreateTokenOptions = Schema.Struct({
  ...CreateTokenBody.fields,
  kind: TokenKindSchema,
  now: Schema.optional(Schema.Finite.annotate({ message: "Timestamp must be a finite number." })),
});

const ID_TOKEN_MESSAGE = "idToken must be a non-empty string.";

const MobileExchangeBody = Schema.Struct({
  idToken: Schema.String.annotate({ message: ID_TOKEN_MESSAGE })
    .check(Schema.makeFilter((value) => value.trim().length > 0 || ID_TOKEN_MESSAGE))
    .annotateKey({ messageMissingKey: ID_TOKEN_MESSAGE }),
  deviceName: tokenNameField("deviceName"),
  expiresInDays: Schema.optionalKey(ExpiresInDays),
}).annotate({
  message: "Request body must be a JSON object.",
  messageUnexpectedKey: "Request body may only contain idToken, deviceName, and expiresInDays.",
});

export type CreateTokenInput = typeof CreateTokenOptions.Type;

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

export class TokenValidationError extends Data.TaggedError("TokenValidationError")<{
  readonly message: string;
}> {
  readonly status = 400;
}

export class TokenStoreConflictError extends Data.TaggedError("TokenStoreConflictError")<{
  readonly message: string;
}> {
  readonly status = 409;
}

class TokenBodyTooLargeError extends Data.TaggedError("TokenBodyTooLargeError")<{
  readonly message: string;
}> {
  readonly status = 413;
}

class TokenStoreCorruptError extends Data.TaggedError("TokenStoreCorruptError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface StoreMutation<Result> {
  readonly result: Result;
  /** The next token list, or null when nothing changed. */
  readonly tokens: StoredTokenRecord[] | null;
}

const formatSchemaIssue = SchemaIssue.makeFormatterStandardSchemaV1();

const invalid = (message: string): TokenValidationError => new TokenValidationError({ message });

const schemaErrorToValidation = (error: Schema.SchemaError): TokenValidationError =>
  invalid(formatSchemaIssue(error.issue).issues[0]?.message ?? "Request is invalid.");

const parseTokenStore = Effect.fn("tokens.parseTokenStore")(function* (stored: StoredText | null) {
  if (!stored) return { version: TOKENS_STORE_VERSION, tokens: [] } satisfies TokenStore;

  const parsed: unknown = yield* Effect.try({
    try: () => JSON.parse(stored.text),
    catch: (cause) =>
      new TokenStoreCorruptError({
        message: "Stored token file in R2 contains invalid JSON.",
        cause,
      }),
  });

  if (!isTokenStore(parsed)) {
    return yield* new TokenStoreCorruptError({
      message: "Stored token file in R2 does not match token store version 1.",
    });
  }

  return parsed;
});

const readTokenStore = Effect.fn("tokens.readTokenStore")(function* () {
  const objects = yield* ObjectStore;

  return yield* parseTokenStore(yield* objects.get(TOKENS_STORE_KEY));
});

const mutateTokenStore = Effect.fn("tokens.mutateTokenStore")(
  <Result>(mutate: (store: TokenStore) => StoreMutation<Result>) =>
    mutateObject(TOKENS_STORE_KEY, STORE_CONTENT_TYPE, (stored) =>
      Effect.map(parseTokenStore(stored), (store) => {
        const { result, tokens } = mutate(store);

        return {
          result,
          write: tokens && JSON.stringify({ version: TOKENS_STORE_VERSION, tokens }),
        };
      }),
    ).pipe(
      Effect.catchTag("WriteConflict", () =>
        Effect.fail(
          new TokenStoreConflictError({
            message: "Token store changed concurrently. Retry the request.",
          }),
        ),
      ),
    ),
);

const listTokensEffect = Effect.fn("tokens.list")(function* () {
  const { tokens } = yield* readTokenStore();

  return tokens.map(toPublicTokenRecord);
});

const createTokenEffect = Effect.fn("tokens.create")(function* (options: CreateTokenInput) {
  const input = yield* Schema.decodeUnknownEffect(CreateTokenOptions)(options).pipe(
    Effect.mapError(schemaErrorToValidation),
  );

  const nowMs = input.now ?? (yield* Clock.currentTimeMillis);
  const expiresInDays = input.expiresInDays ?? null;
  const secret = randomBase64Url(TOKEN_SECRET_BYTES);
  const kindPrefix = input.kind === "cli" ? CLI_TOKEN_PREFIX : DEVICE_TOKEN_PREFIX;
  const token = `${kindPrefix}${secret}`;

  const record: StoredTokenRecord = {
    id: randomBase64Url(TOKEN_ID_BYTES),
    name: input.name.trim(),
    kind: input.kind,
    prefix: `${kindPrefix}${secret.slice(0, TOKEN_PREFIX_VISIBLE_CHARS)}`,
    scopes: input.scopes,
    tokenHash: yield* sha256Hex(token),
    createdAt: new Date(nowMs).toISOString(),
    expiresAt:
      expiresInDays === null ? null : new Date(nowMs + expiresInDays * MS_PER_DAY).toISOString(),
    revokedAt: null,
  };

  yield* mutateTokenStore((store) => ({
    result: undefined,
    tokens: [...store.tokens, record],
  }));

  return { token, record: toPublicTokenRecord(record) } satisfies CreateTokenResult;
});

const revokeTokenEffect = Effect.fn("tokens.revoke")(function* (id: string, now?: number) {
  const revokedAt = new Date(now ?? (yield* Clock.currentTimeMillis)).toISOString();

  return yield* mutateTokenStore((store): StoreMutation<RevokeTokenResult> => {
    const existing = store.tokens.find((entry) => entry.id === id);

    if (!existing) return { result: { revoked: false }, tokens: null };

    if (existing.revokedAt !== null) {
      return { result: { revoked: true, record: toPublicTokenRecord(existing) }, tokens: null };
    }

    const updated: StoredTokenRecord = { ...existing, revokedAt };

    return {
      result: { revoked: true, record: toPublicTokenRecord(updated) },
      tokens: store.tokens.map((entry) => (entry === existing ? updated : entry)),
    };
  });
});

const verifyBearerTokenEffect = Effect.fn("tokens.verifyBearer")(function* (
  rawToken: string,
  requiredScope: TokenScope,
  now?: number,
) {
  if (!rawToken.startsWith(CLI_TOKEN_PREFIX) && !rawToken.startsWith(DEVICE_TOKEN_PREFIX)) {
    return null;
  }

  const nowMs = now ?? (yield* Clock.currentTimeMillis);
  const candidateHash = yield* sha256Hex(rawToken);
  const { tokens } = yield* readTokenStore();
  let matched: StoredTokenRecord | null = null;

  for (const record of tokens) {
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
});

const readJsonBody = Effect.fn("tokens.readJsonBody")(function* <S extends Schema.Decoder<unknown>>(
  request: Request,
  schema: S,
) {
  const raw = yield* Effect.promise(() => request.text());

  if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BODY_BYTES) {
    return yield* new TokenBodyTooLargeError({ message: "Request body is too large." });
  }

  const parsed: unknown = yield* Effect.try({
    try: () => JSON.parse(raw),
    catch: () => invalid("Request body must be valid JSON."),
  });

  return yield* Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(parsed).pipe(
    Effect.mapError(schemaErrorToValidation),
  );
});

const decodeTokenIdSegment = Effect.fn("tokens.decodeTokenIdSegment")((segment: string) =>
  Effect.try({
    try: () => decodeURIComponent(segment),
    catch: () => invalid("Token id is not valid URL encoding."),
  }),
);

const requestErrorToResponse = (
  error: TokenValidationError | TokenStoreConflictError | TokenBodyTooLargeError,
): Effect.Effect<Response> => Effect.succeed(tokenJson({ error: error.message }, error.status));

const answerRequestErrors = Effect.catchTags({
  TokenValidationError: requestErrorToResponse,
  TokenStoreConflictError: requestErrorToResponse,
  TokenBodyTooLargeError: requestErrorToResponse,
});

const createTokenRoute = Effect.fn("tokens.createRoute")(function* (request: Request) {
  const body = yield* readJsonBody(request, CreateTokenBody);
  const created = yield* createTokenEffect({ ...body, kind: body.kind ?? "cli" });

  return tokenJson(created, 201);
}, answerRequestErrors);

const revokeTokenRoute = Effect.fn("tokens.revokeRoute")(function* (segment: string) {
  const result = yield* revokeTokenEffect(yield* decodeTokenIdSegment(segment));

  return result.record
    ? tokenJson({ revoked: true, record: result.record }, 200)
    : tokenJson({ error: "Token not found." }, 404);
}, answerRequestErrors);

const mobileExchangeRoute = Effect.fn("tokens.mobileExchangeRoute")(function* (
  request: Request,
  deps: MobileExchangeDeps,
) {
  const body = yield* readJsonBody(request, MobileExchangeBody);
  const claims = yield* Effect.promise(() => deps.verifyIdToken(body.idToken.trim()));

  if (!claims) return tokenJson({ error: "Invalid ID token." }, 401);

  if (!deps.isAllowedAdmin(claims)) {
    return tokenJson({ error: "Account is not authorized for admin access." }, 403);
  }

  const created = yield* createTokenEffect({
    name: body.deviceName,
    kind: "device",
    scopes: ["admin", "publish"],
    expiresInDays:
      body.expiresInDays === undefined ? DEFAULT_MOBILE_EXPIRY_DAYS : body.expiresInDays,
  });

  return tokenJson(created, 201);
}, answerRequestErrors);

// The rest of the Worker is still Promise-based, so these run each effect against its bucket.
function run<A, E>(bucket: R2Bucket, effect: Effect.Effect<A, E, ObjectStore>): Promise<A> {
  return Effect.runPromise(Effect.provideService(effect, ObjectStore, r2ObjectStore(bucket)));
}

export function listTokens(bucket: R2Bucket): Promise<PublicTokenRecord[]> {
  return run(bucket, listTokensEffect());
}

export function createToken(bucket: R2Bucket, input: CreateTokenInput): Promise<CreateTokenResult> {
  return run(bucket, createTokenEffect(input));
}

export function revokeToken(
  bucket: R2Bucket,
  id: string,
  now?: number,
): Promise<RevokeTokenResult> {
  return run(bucket, revokeTokenEffect(id, now));
}

export function verifyBearerToken(
  bucket: R2Bucket,
  rawToken: string,
  requiredScope: TokenScope,
  now?: number,
): Promise<PublicTokenRecord | null> {
  return run(bucket, verifyBearerTokenEffect(rawToken, requiredScope, now));
}

export async function handleTokenManagementRoute(
  request: Request,
  bucket: R2Bucket,
  pathname: string,
): Promise<Response | null> {
  if (pathname === TOKEN_ROUTE_PREFIX) {
    if (request.method === "GET") return tokenJson({ tokens: await listTokens(bucket) }, 200);

    if (request.method === "POST") return run(bucket, createTokenRoute(request));

    return methodNotAllowed("GET, POST");
  }

  const segment = TOKEN_ID_ROUTE_PATTERN.exec(pathname)?.[1];

  if (!segment) return null;

  if (request.method !== "DELETE") return methodNotAllowed("DELETE");

  return run(bucket, revokeTokenRoute(segment));
}

export async function handleMobileExchange(
  request: Request,
  bucket: R2Bucket,
  deps: MobileExchangeDeps,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");

  return run(bucket, mobileExchangeRoute(request, deps));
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

function randomBase64Url(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const sha256Hex = Effect.fn("tokens.sha256Hex")(function* (value: string) {
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
});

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
