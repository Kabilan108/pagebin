export const PASSKEYS_STORE_KEY = "_auth/passkeys.json";

export const PASSKEYS_CHALLENGE_PREFIX = "_auth/challenges/";

export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const STORE_WRITE_ATTEMPTS = 5;

const CLEANUP_CONCURRENCY = 6;

const MAX_CBOR_DEPTH = 16;

const MAX_CREDENTIAL_ID_BYTES = 1023;

const MAX_USER_ID_BYTES = 64;

const MAX_PASSKEY_NAME_LENGTH = 128;

const MIN_RSA_MODULUS_BYTES = 256;

const CHALLENGE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const TRANSPORT_PATTERN = /^[a-z0-9-]{1,32}$/;

const UNSAFE_NAME_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const ANDROID_SHA256_FINGERPRINT_PATTERN = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){31}$/;

const ANDROID_LOGIN_CREDS_RELATION = "delegate_permission/common.get_login_creds";

const TEXT_ENCODER = new TextEncoder();

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type PasskeyAlgorithm = -7 | -257;

export type ChallengeKind = "register" | "login";

export type PasskeyErrorCode =
  | "invalid_input"
  | "invalid_cbor"
  | "invalid_client_data"
  | "invalid_auth_data"
  | "invalid_signature"
  | "unsupported_algorithm"
  | "challenge_invalid"
  | "challenge_expired"
  | "challenge_used"
  | "challenge_kind_mismatch"
  | "origin_mismatch"
  | "rpid_mismatch"
  | "user_presence_required"
  | "user_verification_required"
  | "duplicate_credential"
  | "unknown_credential"
  | "sign_count_regression"
  | "store_corrupt"
  | "store_conflict";

export class PasskeyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 409 | 500,
    readonly code: PasskeyErrorCode,
  ) {
    super(message);
    this.name = "PasskeyError";
  }
}

export interface StoredPasskey {
  id: string;
  credentialId: string;
  name: string;
  alg: PasskeyAlgorithm;
  publicKeyJwk: JsonWebKey;
  signCount: number;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export type PublicPasskey = Omit<StoredPasskey, "publicKeyJwk">;

export interface StoredChallenge {
  challenge: string;
  kind: ChallengeKind;
  rpId: string;
  origin: string;
  expiresAt: string;
  usedAt?: string;
}

interface StoredPasskeyStore {
  version: 1;
  passkeys: StoredPasskey[];
}

export interface PublicKeyCredentialDescriptorJSON {
  type: "public-key";
  id: string;
  transports?: string[];
}

export interface PublicKeyCredentialCreationOptionsJSON {
  rp: {
    id: string;
    name: string;
  };
  user: {
    id: string;
    name: string;
    displayName: string;
  };
  challenge: string;
  pubKeyCredParams: Array<{
    type: "public-key";
    alg: PasskeyAlgorithm;
  }>;
  excludeCredentials: PublicKeyCredentialDescriptorJSON[];
  authenticatorSelection: {
    residentKey: "preferred";
    userVerification: "required";
  };
  attestation: "none";
  timeout: number;
}

export interface PublicKeyCredentialRequestOptionsJSON {
  challenge: string;
  rpId: string;
  allowCredentials: PublicKeyCredentialDescriptorJSON[];
  userVerification: "required";
  timeout: number;
}

export interface CreateRegistrationOptionsInput {
  rpId: string;
  rpName: string;
  origin: string;
  userName: string;
  userId: string;
  userDisplayName?: string;
  now?: Date;
}

export interface RegistrationOptionsResult {
  challengeId: string;
  options: PublicKeyCredentialCreationOptionsJSON;
}

export interface RegistrationCredentialResponse {
  id: string;
  rawId: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface VerifyRegistrationInput {
  challengeId: string;
  name: string;
  response: RegistrationCredentialResponse;
  expectedRpId: string;
  expectedOrigin: string;
  now?: Date;
}

export interface CreateAuthenticationOptionsInput {
  rpId: string;
  origin: string;
  now?: Date;
}

export interface AuthenticationOptionsResult {
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
}

export interface AuthenticationCredentialResponse {
  id: string;
  rawId: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export interface VerifyAuthenticationInput {
  challengeId: string;
  response: AuthenticationCredentialResponse;
  expectedRpId: string;
  expectedOrigin: string;
  additionalAllowedOrigins?: readonly string[];
  now?: Date;
}

export type CborMapKey = string | number;

export type CborValue =
  | number
  | string
  | Uint8Array
  | boolean
  | null
  | CborValue[]
  | Map<CborMapKey, CborValue>;

export interface ParsedAttestedCredentialData {
  aaguid: Uint8Array;
  credentialId: Uint8Array;
  cosePublicKey: Map<CborMapKey, CborValue>;
}

export interface ParsedAuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  hasAttestedCredentialData: boolean;
  hasExtensionData: boolean;
  signCount: number;
  attestedCredentialData?: ParsedAttestedCredentialData;
}

interface ParsedClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

interface DecodedCborItem {
  value: CborValue;
  nextOffset: number;
}

interface DecodedCborArgument {
  value: number;
  nextOffset: number;
}

interface DecodedDerInteger {
  value: Uint8Array;
  nextOffset: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);

  new Uint8Array(copy).set(bytes);

  return copy;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const combined = new Uint8Array(left.byteLength + right.byteLength);

  combined.set(left, 0);
  combined.set(right, left.byteLength);

  return combined;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";

  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(encoded: string, fieldName: string): Uint8Array {
  if (encoded.length === 0 || encoded.length % 4 === 1 || !BASE64URL_PATTERN.test(encoded)) {
    throw new PasskeyError(`Invalid base64url encoding for ${fieldName}.`, 400, "invalid_input");
  }

  const padded = encoded
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(encoded.length / 4) * 4, "=");

  let binary: string;

  try {
    binary = atob(padded);
  } catch {
    throw new PasskeyError(`Invalid base64url encoding for ${fieldName}.`, 400, "invalid_input");
  }

  const output = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index);
  }

  return output;
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);

  crypto.getRandomValues(bytes);

  return base64UrlEncode(bytes);
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  const maxLength = Math.max(left.byteLength, right.byteLength);
  let diff = left.byteLength ^ right.byteLength;

  for (let index = 0; index < maxLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }

  return diff === 0;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));

  return new Uint8Array(digest);
}

function challengeKey(challengeId: string): string {
  if (!CHALLENGE_ID_PATTERN.test(challengeId)) {
    throw new PasskeyError("Invalid challenge identifier.", 400, "challenge_invalid");
  }

  return `${PASSKEYS_CHALLENGE_PREFIX}${challengeId}.json`;
}

function toPublicPasskey(passkey: StoredPasskey): PublicPasskey {
  return {
    id: passkey.id,
    credentialId: passkey.credentialId,
    name: passkey.name,
    alg: passkey.alg,
    signCount: passkey.signCount,
    transports: [...passkey.transports],
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
  };
}

function toCredentialDescriptor(passkey: StoredPasskey): PublicKeyCredentialDescriptorJSON {
  if (passkey.transports.length > 0) {
    return {
      type: "public-key",
      id: passkey.credentialId,
      transports: [...passkey.transports],
    };
  }

  return {
    type: "public-key",
    id: passkey.credentialId,
  };
}

function requireNonEmptyString(value: string, label: string): string {
  const trimmed = value.trim();

  if (trimmed.length === 0) {
    throw new PasskeyError(`${label} must not be empty.`, 400, "invalid_input");
  }

  return trimmed;
}

function validatePasskeyName(rawName: string): string {
  const trimmed = rawName.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PASSKEY_NAME_LENGTH ||
    UNSAFE_NAME_PATTERN.test(trimmed)
  ) {
    throw new PasskeyError(
      `Passkey name must be 1-${MAX_PASSKEY_NAME_LENGTH} printable characters.`,
      400,
      "invalid_input",
    );
  }

  return trimmed;
}

function sanitizeTransports(transports: string[] | undefined): string[] {
  if (!transports || transports.length === 0) return [];

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const rawTransport of transports) {
    const candidate = rawTransport.trim().toLowerCase();

    if (TRANSPORT_PATTERN.test(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      normalized.push(candidate);
    }
  }

  return normalized;
}

function stripLeadingZeros(bytes: Uint8Array): Uint8Array {
  let offset = 0;

  while (offset < bytes.byteLength - 1 && bytes[offset] === 0) {
    offset += 1;
  }

  return bytes.subarray(offset);
}

function readCborArgument(
  bytes: Uint8Array,
  view: DataView,
  additionalInfo: number,
  offset: number,
): DecodedCborArgument {
  if (additionalInfo < 24) {
    return { value: additionalInfo, nextOffset: offset };
  }

  if (additionalInfo === 24) {
    if (offset + 1 > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR 1-byte argument.", 400, "invalid_cbor");
    }

    return { value: view.getUint8(offset), nextOffset: offset + 1 };
  }

  if (additionalInfo === 25) {
    if (offset + 2 > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR 2-byte argument.", 400, "invalid_cbor");
    }

    return { value: view.getUint16(offset, false), nextOffset: offset + 2 };
  }

  if (additionalInfo === 26) {
    if (offset + 4 > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR 4-byte argument.", 400, "invalid_cbor");
    }

    return { value: view.getUint32(offset, false), nextOffset: offset + 4 };
  }

  if (additionalInfo === 27) {
    if (offset + 8 > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR 8-byte argument.", 400, "invalid_cbor");
    }

    const high = view.getUint32(offset, false);
    const low = view.getUint32(offset + 4, false);

    if (high > 0x001fffff) {
      throw new PasskeyError("CBOR integer exceeds safe integer range.", 400, "invalid_cbor");
    }

    return { value: high * 0x100000000 + low, nextOffset: offset + 8 };
  }

  if (additionalInfo === 31) {
    throw new PasskeyError("Indefinite-length CBOR items are not allowed.", 400, "invalid_cbor");
  }

  throw new PasskeyError("Invalid CBOR additional info.", 400, "invalid_cbor");
}

function isCborMapKey(value: CborValue): value is CborMapKey {
  return typeof value === "string" || typeof value === "number";
}

function isCborString(value: CborValue | undefined): value is string {
  return typeof value === "string";
}

function decodeCborItem(
  bytes: Uint8Array,
  view: DataView,
  startOffset: number,
  depth: number,
): DecodedCborItem {
  if (startOffset >= bytes.byteLength) {
    throw new PasskeyError("Unexpected end of CBOR input.", 400, "invalid_cbor");
  }

  const initialByte = bytes[startOffset] ?? 0;
  const majorType = initialByte >> 5;
  const additionalInfo = initialByte & 0x1f;
  const afterHeader = startOffset + 1;

  if (majorType === 0) {
    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);

    return { value: arg.value, nextOffset: arg.nextOffset };
  }

  if (majorType === 1) {
    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);

    if (arg.value >= Number.MAX_SAFE_INTEGER) {
      throw new PasskeyError("CBOR negative integer exceeds safe range.", 400, "invalid_cbor");
    }

    return { value: -1 - arg.value, nextOffset: arg.nextOffset };
  }

  if (majorType === 2) {
    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);
    const endOffset = arg.nextOffset + arg.value;

    if (endOffset > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR byte string.", 400, "invalid_cbor");
    }

    return { value: bytes.slice(arg.nextOffset, endOffset), nextOffset: endOffset };
  }

  if (majorType === 3) {
    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);
    const endOffset = arg.nextOffset + arg.value;

    if (endOffset > bytes.byteLength) {
      throw new PasskeyError("Truncated CBOR text string.", 400, "invalid_cbor");
    }

    let decoded: string;

    try {
      decoded = TEXT_DECODER.decode(bytes.subarray(arg.nextOffset, endOffset));
    } catch {
      throw new PasskeyError("Invalid UTF-8 in CBOR text string.", 400, "invalid_cbor");
    }

    return { value: decoded, nextOffset: endOffset };
  }

  if (majorType === 4) {
    const nextDepth = depth + 1;

    if (nextDepth > MAX_CBOR_DEPTH) {
      throw new PasskeyError("CBOR nesting depth exceeds limit.", 400, "invalid_cbor");
    }

    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);
    const remaining = bytes.byteLength - arg.nextOffset;

    if (arg.value > remaining) {
      throw new PasskeyError("CBOR array length exceeds remaining bytes.", 400, "invalid_cbor");
    }

    const items: CborValue[] = [];
    let cursor = arg.nextOffset;

    for (let index = 0; index < arg.value; index += 1) {
      const element = decodeCborItem(bytes, view, cursor, nextDepth);

      items.push(element.value);
      cursor = element.nextOffset;
    }

    return { value: items, nextOffset: cursor };
  }

  if (majorType === 5) {
    const nextDepth = depth + 1;

    if (nextDepth > MAX_CBOR_DEPTH) {
      throw new PasskeyError("CBOR nesting depth exceeds limit.", 400, "invalid_cbor");
    }

    const arg = readCborArgument(bytes, view, additionalInfo, afterHeader);
    const remaining = bytes.byteLength - arg.nextOffset;

    if (arg.value * 2 > remaining) {
      throw new PasskeyError("CBOR map length exceeds remaining bytes.", 400, "invalid_cbor");
    }

    const map = new Map<CborMapKey, CborValue>();
    let cursor = arg.nextOffset;

    for (let index = 0; index < arg.value; index += 1) {
      const keyItem = decodeCborItem(bytes, view, cursor, nextDepth);

      if (!isCborMapKey(keyItem.value)) {
        throw new PasskeyError(
          "CBOR map keys must be integers or text strings.",
          400,
          "invalid_cbor",
        );
      }

      if (map.has(keyItem.value)) {
        throw new PasskeyError("Duplicate key in CBOR map.", 400, "invalid_cbor");
      }

      const valItem = decodeCborItem(bytes, view, keyItem.nextOffset, nextDepth);

      map.set(keyItem.value, valItem.value);
      cursor = valItem.nextOffset;
    }

    return { value: map, nextOffset: cursor };
  }

  if (majorType === 7) {
    if (additionalInfo === 20) return { value: false, nextOffset: afterHeader };

    if (additionalInfo === 21) return { value: true, nextOffset: afterHeader };

    if (additionalInfo === 22) return { value: null, nextOffset: afterHeader };
  }

  throw new PasskeyError(`Unsupported CBOR major type ${majorType}.`, 400, "invalid_cbor");
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  if (bytes.byteLength === 0) {
    throw new PasskeyError("Empty CBOR payload.", 400, "invalid_cbor");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoded = decodeCborItem(bytes, view, 0, 0);

  if (decoded.nextOffset !== bytes.byteLength) {
    throw new PasskeyError("Trailing bytes after CBOR payload.", 400, "invalid_cbor");
  }

  return decoded.value;
}

export function parseAuthenticatorData(bytes: Uint8Array): ParsedAuthenticatorData {
  if (bytes.byteLength < 37) {
    throw new PasskeyError(
      "Authenticator data is shorter than 37 bytes.",
      400,
      "invalid_auth_data",
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rpIdHash = bytes.slice(0, 32);
  const flags = bytes[32] ?? 0;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const hasAttestedCredentialData = (flags & 0x40) !== 0;
  const hasExtensionData = (flags & 0x80) !== 0;
  const signCount = view.getUint32(33, false);
  let offset = 37;
  let attestedCredentialData: ParsedAttestedCredentialData | undefined;

  if (hasAttestedCredentialData) {
    if (offset + 18 > bytes.byteLength) {
      throw new PasskeyError(
        "Truncated attested credential data header.",
        400,
        "invalid_auth_data",
      );
    }

    const aaguid = bytes.slice(offset, offset + 16);
    const credentialIdLength = view.getUint16(offset + 16, false);

    offset += 18;

    if (credentialIdLength === 0 || credentialIdLength > MAX_CREDENTIAL_ID_BYTES) {
      throw new PasskeyError("Invalid credential ID length.", 400, "invalid_auth_data");
    }

    if (offset + credentialIdLength > bytes.byteLength) {
      throw new PasskeyError(
        "Truncated credential ID in authenticator data.",
        400,
        "invalid_auth_data",
      );
    }

    const credentialId = bytes.slice(offset, offset + credentialIdLength);

    offset += credentialIdLength;

    const coseItem = decodeCborItem(bytes, view, offset, 0);

    if (!(coseItem.value instanceof Map)) {
      throw new PasskeyError("COSE public key must be a CBOR map.", 400, "invalid_auth_data");
    }

    attestedCredentialData = {
      aaguid,
      credentialId,
      cosePublicKey: coseItem.value,
    };

    offset = coseItem.nextOffset;
  }

  if (hasExtensionData) {
    if (offset >= bytes.byteLength) {
      throw new PasskeyError("Missing CBOR extension data.", 400, "invalid_auth_data");
    }

    const extensionItem = decodeCborItem(bytes, view, offset, 0);

    if (!(extensionItem.value instanceof Map)) {
      throw new PasskeyError(
        "Authenticator extension data must be a CBOR map.",
        400,
        "invalid_auth_data",
      );
    }

    offset = extensionItem.nextOffset;
  }

  if (offset !== bytes.byteLength) {
    throw new PasskeyError(
      "Unexpected trailing bytes in authenticator data.",
      400,
      "invalid_auth_data",
    );
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    hasAttestedCredentialData,
    hasExtensionData,
    signCount,
    ...(attestedCredentialData === undefined ? {} : { attestedCredentialData }),
  };
}

async function cosePublicKeyToJwk(
  coseMap: Map<CborMapKey, CborValue>,
): Promise<{ alg: PasskeyAlgorithm; publicKeyJwk: JsonWebKey }> {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  if (kty === 2 && alg === -7) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);

    if (
      crv !== 1 ||
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.byteLength !== 32 ||
      y.byteLength !== 32
    ) {
      throw new PasskeyError("Invalid ES256 P-256 COSE public key.", 400, "invalid_auth_data");
    }

    const publicKeyJwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: base64UrlEncode(x),
      y: base64UrlEncode(y),
      ext: true,
    };

    try {
      await crypto.subtle.importKey(
        "jwk",
        publicKeyJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
    } catch {
      throw new PasskeyError(
        "ES256 public key failed WebCrypto validation.",
        400,
        "invalid_auth_data",
      );
    }

    return { alg: -7, publicKeyJwk };
  }

  if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);

    if (
      !(n instanceof Uint8Array) ||
      !(e instanceof Uint8Array) ||
      n.byteLength === 0 ||
      e.byteLength === 0
    ) {
      throw new PasskeyError("Invalid RS256 COSE public key.", 400, "invalid_auth_data");
    }

    const strippedN = stripLeadingZeros(n);
    const strippedE = stripLeadingZeros(e);

    if (strippedN.byteLength < MIN_RSA_MODULUS_BYTES) {
      throw new PasskeyError(
        "RS256 public key modulus must be at least 2048 bits.",
        400,
        "invalid_auth_data",
      );
    }

    if (strippedE.byteLength === 1 && strippedE[0] === 0) {
      throw new PasskeyError("RS256 public exponent must be non-zero.", 400, "invalid_auth_data");
    }

    const publicKeyJwk: JsonWebKey = {
      kty: "RSA",
      n: base64UrlEncode(strippedN),
      e: base64UrlEncode(strippedE),
      alg: "RS256",
      ext: true,
    };

    try {
      await crypto.subtle.importKey(
        "jwk",
        publicKeyJwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
    } catch {
      throw new PasskeyError(
        "RS256 public key failed WebCrypto validation.",
        400,
        "invalid_auth_data",
      );
    }

    return { alg: -257, publicKeyJwk };
  }

  throw new PasskeyError(
    "Unsupported COSE public key algorithm; only ES256 (-7) and RS256 (-257) are supported.",
    400,
    "unsupported_algorithm",
  );
}

function readDerPositiveInteger(
  bytes: Uint8Array,
  offset: number,
  coordinateLength: number,
): DecodedDerInteger {
  if (offset + 2 > bytes.byteLength || bytes[offset] !== 0x02) {
    throw new PasskeyError(
      "Expected ASN.1 DER INTEGER in ECDSA signature.",
      401,
      "invalid_signature",
    );
  }

  const length = bytes[offset + 1] ?? 0;

  if (length === 0 || (length & 0x80) !== 0) {
    throw new PasskeyError("Invalid ASN.1 DER INTEGER length.", 401, "invalid_signature");
  }

  const valueStart = offset + 2;
  const valueEnd = valueStart + length;

  if (valueEnd > bytes.byteLength) {
    throw new PasskeyError("Truncated ASN.1 DER INTEGER.", 401, "invalid_signature");
  }

  const raw = bytes.subarray(valueStart, valueEnd);
  const firstByte = raw[0] ?? 0;

  if ((firstByte & 0x80) !== 0) {
    throw new PasskeyError(
      "Negative ASN.1 DER INTEGER in ECDSA signature.",
      401,
      "invalid_signature",
    );
  }

  if (raw.byteLength > 1 && firstByte === 0x00 && ((raw[1] ?? 0) & 0x80) === 0) {
    throw new PasskeyError(
      "Non-minimal ASN.1 DER INTEGER encoding in ECDSA signature.",
      401,
      "invalid_signature",
    );
  }

  const unsigned = firstByte === 0x00 && raw.byteLength > 1 ? raw.subarray(1) : raw;

  if (unsigned.byteLength === 0 || unsigned.byteLength > coordinateLength) {
    throw new PasskeyError(
      "ECDSA signature component exceeds curve coordinate length.",
      401,
      "invalid_signature",
    );
  }

  let allZero = true;

  for (let index = 0; index < unsigned.byteLength; index += 1) {
    if (unsigned[index] !== 0) {
      allZero = false;
      break;
    }
  }

  if (allZero) {
    throw new PasskeyError("Zero ECDSA signature component.", 401, "invalid_signature");
  }

  return { value: unsigned, nextOffset: valueEnd };
}

export function derEcdsaSignatureToP1363(signature: Uint8Array, coordinateLength = 32): Uint8Array {
  if (signature.byteLength < 8 || signature[0] !== 0x30) {
    throw new PasskeyError("Invalid ASN.1 DER ECDSA signature header.", 401, "invalid_signature");
  }

  const sequenceLength = signature[1] ?? 0;

  if ((sequenceLength & 0x80) !== 0 || 2 + sequenceLength !== signature.byteLength) {
    throw new PasskeyError("Invalid ASN.1 DER ECDSA sequence length.", 401, "invalid_signature");
  }

  const rPart = readDerPositiveInteger(signature, 2, coordinateLength);
  const sPart = readDerPositiveInteger(signature, rPart.nextOffset, coordinateLength);

  if (sPart.nextOffset !== signature.byteLength) {
    throw new PasskeyError(
      "Trailing bytes in ASN.1 DER ECDSA signature.",
      401,
      "invalid_signature",
    );
  }

  const p1363 = new Uint8Array(coordinateLength * 2);

  p1363.set(rPart.value, coordinateLength - rPart.value.byteLength);
  p1363.set(sPart.value, coordinateLength * 2 - sPart.value.byteLength);

  return p1363;
}

async function verifyWebAuthnSignature(
  passkey: StoredPasskey,
  signedData: Uint8Array,
  signatureBytes: Uint8Array,
): Promise<boolean> {
  if (passkey.alg === -7) {
    const p1363 = derEcdsaSignatureToP1363(signatureBytes, 32);

    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      passkey.publicKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );

    return crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      toArrayBuffer(p1363),
      toArrayBuffer(signedData),
    );
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    passkey.publicKeyJwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

  return crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    cryptoKey,
    toArrayBuffer(signatureBytes),
    toArrayBuffer(signedData),
  );
}

async function readPasskeyStore(
  bucket: R2Bucket,
): Promise<{ store: StoredPasskeyStore; etag: string | null }> {
  const stored = await bucket.get(PASSKEYS_STORE_KEY);

  if (!stored) {
    return {
      store: { version: 1, passkeys: [] },
      etag: null,
    };
  }

  const serialized = await stored.text();
  const store = parseStoredPasskeyStore(serialized);

  return { store, etag: stored.etag };
}

async function mutatePasskeyStore<T>(
  bucket: R2Bucket,
  mutator: (passkeys: StoredPasskey[]) => { changed: boolean; result: T },
): Promise<T> {
  for (let attempt = 0; attempt < STORE_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, (15 + Math.random() * 35) * attempt));
    }

    const { store, etag } = await readPasskeyStore(bucket);
    const cloned: StoredPasskey[] = [];

    for (const entry of store.passkeys) {
      cloned.push({
        ...entry,
        publicKeyJwk: { ...entry.publicKeyJwk },
        transports: [...entry.transports],
      });
    }

    const outcome = mutator(cloned);

    if (!outcome.changed) {
      return outcome.result;
    }

    const nextStore: StoredPasskeyStore = {
      version: 1,
      passkeys: cloned,
    };

    const written = await bucket.put(PASSKEYS_STORE_KEY, JSON.stringify(nextStore), {
      httpMetadata: { contentType: JSON_CONTENT_TYPE },
      onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
    });

    if (written !== null) {
      return outcome.result;
    }
  }

  throw new PasskeyError(
    "Concurrent modification to passkey store; please retry.",
    409,
    "store_conflict",
  );
}

async function storeChallenge(
  bucket: R2Bucket,
  challengeId: string,
  record: StoredChallenge,
): Promise<void> {
  const written = await bucket.put(challengeKey(challengeId), JSON.stringify(record), {
    httpMetadata: { contentType: JSON_CONTENT_TYPE },
    onlyIf: { etagDoesNotMatch: "*" },
  });

  if (written === null) {
    throw new PasskeyError("Challenge identifier collision; please retry.", 409, "store_conflict");
  }
}

async function consumeChallenge(
  bucket: R2Bucket,
  challengeId: string,
  expectedKind: ChallengeKind,
  expectedRpId: string,
  expectedOrigin: string,
  now: Date,
): Promise<StoredChallenge> {
  const key = challengeKey(challengeId);
  const stored = await bucket.get(key);

  if (!stored) {
    throw new PasskeyError("Challenge not found or already used.", 401, "challenge_invalid");
  }

  const serialized = await stored.text();
  const record = parseStoredChallenge(serialized);

  if (!record) {
    throw new PasskeyError("Stored challenge record is invalid.", 400, "challenge_invalid");
  }

  if (record.usedAt !== undefined) {
    throw new PasskeyError("Challenge has already been used.", 401, "challenge_used");
  }

  const expiresMs = Date.parse(record.expiresAt);

  if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
    await bucket.delete(key).catch((error) => {
      console.error(`Failed to delete expired challenge ${challengeId}.`, error);
    });

    throw new PasskeyError("Challenge has expired.", 401, "challenge_expired");
  }

  // Atomically claim the challenge with an ETag precondition before deleting so concurrent
  // verification attempts cannot both redeem the same challenge.
  const claimed: StoredChallenge = {
    ...record,
    usedAt: now.toISOString(),
  };

  const claimedObject = await bucket.put(key, JSON.stringify(claimed), {
    httpMetadata: { contentType: JSON_CONTENT_TYPE },
    onlyIf: { etagMatches: stored.etag },
  });

  if (claimedObject === null) {
    throw new PasskeyError("Challenge has already been used.", 401, "challenge_used");
  }

  await bucket.delete(key).catch((error) => {
    console.error(`Failed to delete claimed challenge ${challengeId}.`, error);
  });

  if (record.kind !== expectedKind) {
    throw new PasskeyError("Challenge kind mismatch.", 400, "challenge_kind_mismatch");
  }

  if (record.rpId !== expectedRpId) {
    throw new PasskeyError("Relying party ID mismatch.", 401, "rpid_mismatch");
  }

  if (record.origin !== expectedOrigin) {
    throw new PasskeyError("Origin mismatch.", 401, "origin_mismatch");
  }

  return record;
}

function validateCredentialIdMatch(id: string, rawId: string): Uint8Array {
  const idBytes = base64UrlDecode(id, "response.id");
  const rawIdBytes = base64UrlDecode(rawId, "response.rawId");

  if (!timingSafeEqual(idBytes, rawIdBytes)) {
    throw new PasskeyError("Credential id and rawId do not match.", 400, "invalid_input");
  }

  return rawIdBytes;
}

function validateClientData(
  clientDataBytes: Uint8Array,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  allowedOrigins: readonly string[],
): ParsedClientData {
  let decodedText: string;

  try {
    decodedText = TEXT_DECODER.decode(clientDataBytes);
  } catch {
    throw new PasskeyError("clientDataJSON is not valid UTF-8.", 400, "invalid_client_data");
  }

  const clientData = parseClientDataJson(decodedText);

  if (clientData.type !== expectedType) {
    throw new PasskeyError("Unexpected WebAuthn clientDataJSON type.", 400, "invalid_client_data");
  }

  const actualChallengeBytes = TEXT_ENCODER.encode(clientData.challenge);
  const expectedChallengeBytes = TEXT_ENCODER.encode(expectedChallenge);

  if (!timingSafeEqual(actualChallengeBytes, expectedChallengeBytes)) {
    throw new PasskeyError("WebAuthn challenge mismatch.", 401, "challenge_invalid");
  }

  if (!allowedOrigins.includes(clientData.origin)) {
    throw new PasskeyError("WebAuthn origin mismatch.", 401, "origin_mismatch");
  }

  if (clientData.crossOrigin === true) {
    throw new PasskeyError(
      "Cross-origin WebAuthn requests are not allowed.",
      401,
      "origin_mismatch",
    );
  }

  return clientData;
}

export async function createRegistrationOptions(
  bucket: R2Bucket,
  input: CreateRegistrationOptionsInput,
): Promise<RegistrationOptionsResult> {
  const rpId = requireNonEmptyString(input.rpId, "rpId");
  const rpName = requireNonEmptyString(input.rpName, "rpName");
  const origin = requireNonEmptyString(input.origin, "origin");
  const userName = requireNonEmptyString(input.userName, "userName");
  const userId = requireNonEmptyString(input.userId, "userId");
  const userIdBytes = TEXT_ENCODER.encode(userId);

  if (userIdBytes.byteLength > MAX_USER_ID_BYTES) {
    throw new PasskeyError(
      `userId must be at most ${MAX_USER_ID_BYTES} UTF-8 bytes.`,
      400,
      "invalid_input",
    );
  }

  const displayName =
    input.userDisplayName === undefined
      ? userName
      : requireNonEmptyString(input.userDisplayName, "userDisplayName");

  const now = input.now ?? new Date();
  const { store } = await readPasskeyStore(bucket);
  const excludeCredentials = store.passkeys.map(toCredentialDescriptor);
  const challengeId = randomBase64Url(24);
  const challenge = randomBase64Url(32);

  await storeChallenge(bucket, challengeId, {
    challenge,
    kind: "register",
    rpId,
    origin,
    expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString(),
  });

  return {
    challengeId,
    options: {
      rp: { id: rpId, name: rpName },
      user: {
        id: base64UrlEncode(userIdBytes),
        name: userName,
        displayName,
      },
      challenge,
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      excludeCredentials,
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
      attestation: "none",
      timeout: PASSKEY_CHALLENGE_TTL_MS,
    },
  };
}

export async function verifyRegistrationResponse(
  bucket: R2Bucket,
  input: VerifyRegistrationInput,
): Promise<PublicPasskey> {
  const name = validatePasskeyName(input.name);
  const expectedRpId = requireNonEmptyString(input.expectedRpId, "expectedRpId");
  const expectedOrigin = requireNonEmptyString(input.expectedOrigin, "expectedOrigin");
  const rawIdBytes = validateCredentialIdMatch(input.response.id, input.response.rawId);
  const now = input.now ?? new Date();

  const storedChallenge = await consumeChallenge(
    bucket,
    input.challengeId,
    "register",
    expectedRpId,
    expectedOrigin,
    now,
  );

  const clientDataBytes = base64UrlDecode(
    input.response.response.clientDataJSON,
    "response.clientDataJSON",
  );

  validateClientData(clientDataBytes, "webauthn.create", storedChallenge.challenge, [
    expectedOrigin,
  ]);

  const attestationBytes = base64UrlDecode(
    input.response.response.attestationObject,
    "response.attestationObject",
  );

  const attestationValue = decodeCbor(attestationBytes);

  if (!(attestationValue instanceof Map)) {
    throw new PasskeyError("attestationObject must be a CBOR map.", 400, "invalid_cbor");
  }

  const fmt = attestationValue.get("fmt");
  const attStmt = attestationValue.get("attStmt");
  const authDataBytes = attestationValue.get("authData");

  if (!isCborString(fmt) || !(attStmt instanceof Map) || !(authDataBytes instanceof Uint8Array)) {
    throw new PasskeyError(
      "attestationObject must include fmt, attStmt, and authData.",
      400,
      "invalid_cbor",
    );
  }

  const parsedAuthData = parseAuthenticatorData(authDataBytes);
  const expectedRpIdHash = await sha256(TEXT_ENCODER.encode(expectedRpId));

  if (!timingSafeEqual(parsedAuthData.rpIdHash, expectedRpIdHash)) {
    throw new PasskeyError("Authenticator rpIdHash mismatch.", 401, "rpid_mismatch");
  }

  if (!parsedAuthData.userPresent) {
    throw new PasskeyError(
      "Authenticator user presence flag is not set.",
      401,
      "user_presence_required",
    );
  }

  if (!parsedAuthData.userVerified) {
    throw new PasskeyError(
      "Authenticator user verification flag is not set.",
      401,
      "user_verification_required",
    );
  }

  if (!parsedAuthData.hasAttestedCredentialData || !parsedAuthData.attestedCredentialData) {
    throw new PasskeyError(
      "Authenticator data does not contain attested credential data.",
      400,
      "invalid_auth_data",
    );
  }

  if (!timingSafeEqual(parsedAuthData.attestedCredentialData.credentialId, rawIdBytes)) {
    throw new PasskeyError(
      "Attested credential ID does not match response rawId.",
      400,
      "invalid_auth_data",
    );
  }

  const { alg, publicKeyJwk } = await cosePublicKeyToJwk(
    parsedAuthData.attestedCredentialData.cosePublicKey,
  );

  const credentialId = base64UrlEncode(parsedAuthData.attestedCredentialData.credentialId);
  const transports = sanitizeTransports(input.response.response.transports);

  return mutatePasskeyStore(bucket, (passkeys) => {
    for (const existing of passkeys) {
      if (existing.credentialId === credentialId) {
        throw new PasskeyError(
          "Passkey credential is already registered.",
          409,
          "duplicate_credential",
        );
      }
    }

    const storedPasskey: StoredPasskey = {
      id: randomBase64Url(16),
      credentialId,
      name,
      alg,
      publicKeyJwk,
      signCount: parsedAuthData.signCount,
      transports,
      createdAt: now.toISOString(),
      lastUsedAt: null,
    };

    passkeys.push(storedPasskey);

    return { changed: true, result: toPublicPasskey(storedPasskey) };
  });
}

export async function createAuthenticationOptions(
  bucket: R2Bucket,
  input: CreateAuthenticationOptionsInput,
): Promise<AuthenticationOptionsResult> {
  const rpId = requireNonEmptyString(input.rpId, "rpId");
  const origin = requireNonEmptyString(input.origin, "origin");
  const now = input.now ?? new Date();
  const { store } = await readPasskeyStore(bucket);
  const allowCredentials = store.passkeys.map(toCredentialDescriptor);
  const challengeId = randomBase64Url(24);
  const challenge = randomBase64Url(32);

  await storeChallenge(bucket, challengeId, {
    challenge,
    kind: "login",
    rpId,
    origin,
    expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS).toISOString(),
  });

  return {
    challengeId,
    options: {
      challenge,
      rpId,
      allowCredentials,
      userVerification: "required",
      timeout: PASSKEY_CHALLENGE_TTL_MS,
    },
  };
}

export async function verifyAuthenticationResponse(
  bucket: R2Bucket,
  input: VerifyAuthenticationInput,
): Promise<PublicPasskey> {
  const expectedRpId = requireNonEmptyString(input.expectedRpId, "expectedRpId");
  const expectedOrigin = requireNonEmptyString(input.expectedOrigin, "expectedOrigin");
  const rawIdBytes = validateCredentialIdMatch(input.response.id, input.response.rawId);
  const credentialId = base64UrlEncode(rawIdBytes);
  const now = input.now ?? new Date();

  const storedChallenge = await consumeChallenge(
    bucket,
    input.challengeId,
    "login",
    expectedRpId,
    expectedOrigin,
    now,
  );

  const clientDataBytes = base64UrlDecode(
    input.response.response.clientDataJSON,
    "response.clientDataJSON",
  );

  const allowedOrigins: string[] = [expectedOrigin];

  if (input.additionalAllowedOrigins) {
    for (const candidate of input.additionalAllowedOrigins) {
      const trimmed = candidate.trim();

      if (trimmed.length > 0 && !allowedOrigins.includes(trimmed)) {
        allowedOrigins.push(trimmed);
      }
    }
  }

  validateClientData(clientDataBytes, "webauthn.get", storedChallenge.challenge, allowedOrigins);

  const { store } = await readPasskeyStore(bucket);
  const storedPasskey = store.passkeys.find((entry) => entry.credentialId === credentialId);

  if (!storedPasskey) {
    throw new PasskeyError("Unknown passkey credential.", 401, "unknown_credential");
  }

  const authDataBytes = base64UrlDecode(
    input.response.response.authenticatorData,
    "response.authenticatorData",
  );

  const parsedAuthData = parseAuthenticatorData(authDataBytes);
  const expectedRpIdHash = await sha256(TEXT_ENCODER.encode(expectedRpId));

  if (!timingSafeEqual(parsedAuthData.rpIdHash, expectedRpIdHash)) {
    throw new PasskeyError("Authenticator rpIdHash mismatch.", 401, "rpid_mismatch");
  }

  if (!parsedAuthData.userPresent) {
    throw new PasskeyError(
      "Authenticator user presence flag is not set.",
      401,
      "user_presence_required",
    );
  }

  if (!parsedAuthData.userVerified) {
    throw new PasskeyError(
      "Authenticator user verification flag is not set.",
      401,
      "user_verification_required",
    );
  }

  const signatureBytes = base64UrlDecode(input.response.response.signature, "response.signature");
  const clientDataHash = await sha256(clientDataBytes);
  const signedData = concatBytes(authDataBytes, clientDataHash);
  const verified = await verifyWebAuthnSignature(storedPasskey, signedData, signatureBytes);

  if (!verified) {
    throw new PasskeyError("Passkey signature verification failed.", 401, "invalid_signature");
  }

  return mutatePasskeyStore(bucket, (passkeys) => {
    const target = passkeys.find((entry) => entry.credentialId === credentialId);

    if (!target) {
      throw new PasskeyError("Unknown passkey credential.", 401, "unknown_credential");
    }

    const incomingSignCount = parsedAuthData.signCount;

    if ((target.signCount > 0 || incomingSignCount > 0) && incomingSignCount <= target.signCount) {
      throw new PasskeyError(
        "Authenticator sign count did not advance; possible cloned credential.",
        401,
        "sign_count_regression",
      );
    }

    target.signCount = incomingSignCount;
    target.lastUsedAt = now.toISOString();

    return { changed: true, result: toPublicPasskey(target) };
  });
}

export async function listPasskeys(bucket: R2Bucket): Promise<PublicPasskey[]> {
  const { store } = await readPasskeyStore(bucket);

  return store.passkeys.map(toPublicPasskey);
}

export async function deletePasskey(bucket: R2Bucket, id: string): Promise<boolean> {
  if (id.trim().length === 0) return false;

  return mutatePasskeyStore(bucket, (passkeys) => {
    const index = passkeys.findIndex((entry) => entry.id === id);

    if (index === -1) {
      return { changed: false, result: false };
    }

    passkeys.splice(index, 1);

    return { changed: true, result: true };
  });
}

export async function cleanupExpiredChallenges(
  bucket: R2Bucket,
  now: Date = new Date(),
): Promise<void> {
  const nowMs = now.getTime();
  let cursor: string | undefined;

  for (;;) {
    const listed = await bucket.list(
      cursor === undefined
        ? { prefix: PASSKEYS_CHALLENGE_PREFIX }
        : { prefix: PASSKEYS_CHALLENGE_PREFIX, cursor },
    );

    let nextIndex = 0;

    const processNext = async (): Promise<void> => {
      while (nextIndex < listed.objects.length) {
        const position = nextIndex;

        nextIndex += 1;
        const objectInfo = listed.objects[position];

        if (!objectInfo) continue;

        const stored = await bucket.get(objectInfo.key);

        if (!stored) continue;

        const serialized = await stored.text();
        const record = parseStoredChallenge(serialized);

        if (!record) {
          await bucket.delete(objectInfo.key);
          continue;
        }

        const expiresMs = Date.parse(record.expiresAt);

        if (record.usedAt !== undefined || Number.isNaN(expiresMs) || expiresMs <= nowMs) {
          await bucket.delete(objectInfo.key);
        }
      }
    };

    const workerCount = Math.min(CLEANUP_CONCURRENCY, listed.objects.length);

    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, processNext));
    }

    if (!listed.truncated) break;

    cursor = listed.cursor;
  }
}

export function androidOriginsFromAssetLinks(rawConfig: string | undefined): string[] {
  if (rawConfig === undefined || rawConfig.trim().length === 0) {
    return [];
  }

  const parsed = parseAssetLinksArray(rawConfig);

  if (!parsed) {
    return [];
  }

  const fingerprints = extractAndroidLoginFingerprints(parsed);
  const seen = new Set<string>();
  const origins: string[] = [];

  for (const fingerprint of fingerprints) {
    const parts = fingerprint.split(":");
    const bytes = new Uint8Array(32);

    for (let index = 0; index < 32; index += 1) {
      bytes[index] = Number.parseInt(parts[index] ?? "00", 16);
    }

    const origin = `android:apk-key-hash:${base64UrlEncode(bytes)}`;

    if (!seen.has(origin)) {
      seen.add(origin);
      origins.push(origin);
    }
  }

  return origins;
}

export function serveAssetLinks(rawConfig: string | undefined): Response {
  if (rawConfig === undefined || rawConfig.trim().length === 0) {
    return new Response("Not Found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const parsed = parseAssetLinksArray(rawConfig);

  if (!parsed) {
    console.error("Invalid PAGEBIN_ANDROID_ASSETLINKS configuration; expected a JSON array.");

    return new Response("Not Found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return new Response(JSON.stringify(parsed), {
    status: 200,
    headers: {
      "Content-Type": JSON_CONTENT_TYPE,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// External JSON and stored R2 record validators narrow untrusted JSON into typed contracts.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidPublicKeyJwk(value: unknown, alg: PasskeyAlgorithm): value is JsonWebKey {
  if (!isPlainObject(value)) return false;

  if (alg === -7) {
    return (
      value.kty === "EC" &&
      value.crv === "P-256" &&
      isNonEmptyString(value.x) &&
      isNonEmptyString(value.y)
    );
  }

  return value.kty === "RSA" && isNonEmptyString(value.n) && isNonEmptyString(value.e);
}

function parseStoredPasskey(value: unknown): StoredPasskey | null {
  if (!isPlainObject(value)) return null;

  const alg = value.alg;

  if (alg !== -7 && alg !== -257) return null;

  if (
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.credentialId) ||
    !isNonEmptyString(value.name) ||
    !isValidPublicKeyJwk(value.publicKeyJwk, alg) ||
    !isNonNegativeSafeInt(value.signCount) ||
    !Array.isArray(value.transports) ||
    !isNonEmptyString(value.createdAt) ||
    !(value.lastUsedAt === null || isNonEmptyString(value.lastUsedAt))
  ) {
    return null;
  }

  const transports: string[] = [];

  for (const item of value.transports) {
    if (typeof item !== "string") return null;

    transports.push(item);
  }

  return {
    id: value.id,
    credentialId: value.credentialId,
    name: value.name,
    alg,
    publicKeyJwk: value.publicKeyJwk,
    signCount: value.signCount,
    transports,
    createdAt: value.createdAt,
    lastUsedAt: value.lastUsedAt,
  };
}

function parseStoredPasskeyStore(serialized: string): StoredPasskeyStore {
  let parsed: unknown;

  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new PasskeyError("Stored passkey registry is not valid JSON.", 500, "store_corrupt");
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.passkeys)) {
    throw new PasskeyError("Stored passkey registry has an invalid schema.", 500, "store_corrupt");
  }

  const passkeys: StoredPasskey[] = [];

  for (const item of parsed.passkeys) {
    const entry = parseStoredPasskey(item);

    if (!entry) {
      throw new PasskeyError("Stored passkey entry is malformed.", 500, "store_corrupt");
    }

    passkeys.push(entry);
  }

  return { version: 1, passkeys };
}

function parseStoredChallenge(serialized: string): StoredChallenge | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;

  const kind = parsed.kind;

  if (kind !== "register" && kind !== "login") return null;

  if (
    !isNonEmptyString(parsed.challenge) ||
    !isNonEmptyString(parsed.rpId) ||
    !isNonEmptyString(parsed.origin) ||
    !isNonEmptyString(parsed.expiresAt)
  ) {
    return null;
  }

  if (parsed.usedAt !== undefined && !isNonEmptyString(parsed.usedAt)) {
    return null;
  }

  return {
    challenge: parsed.challenge,
    kind,
    rpId: parsed.rpId,
    origin: parsed.origin,
    expiresAt: parsed.expiresAt,
    ...(parsed.usedAt === undefined ? {} : { usedAt: parsed.usedAt }),
  };
}

function parseClientDataJson(serialized: string): ParsedClientData {
  let parsed: unknown;

  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new PasskeyError("clientDataJSON is not valid JSON.", 400, "invalid_client_data");
  }

  if (
    !isPlainObject(parsed) ||
    !isNonEmptyString(parsed.type) ||
    !isNonEmptyString(parsed.challenge) ||
    !isNonEmptyString(parsed.origin)
  ) {
    throw new PasskeyError(
      "clientDataJSON is missing required fields.",
      400,
      "invalid_client_data",
    );
  }

  if (parsed.crossOrigin !== undefined && typeof parsed.crossOrigin !== "boolean") {
    throw new PasskeyError(
      "clientDataJSON.crossOrigin must be a boolean.",
      400,
      "invalid_client_data",
    );
  }

  return {
    type: parsed.type,
    challenge: parsed.challenge,
    origin: parsed.origin,
    ...(parsed.crossOrigin === undefined ? {} : { crossOrigin: parsed.crossOrigin }),
  };
}

function parseAssetLinksArray(rawConfig: string): Record<string, unknown>[] | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawConfig);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed)) return null;

  const statements: Record<string, unknown>[] = [];

  for (const item of parsed) {
    if (!isPlainObject(item)) return null;

    statements.push(item);
  }

  return statements;
}

function extractAndroidLoginFingerprints(statements: Record<string, unknown>[]): string[] {
  const fingerprints: string[] = [];

  for (const statement of statements) {
    if (
      !Array.isArray(statement.relation) ||
      !statement.relation.includes(ANDROID_LOGIN_CREDS_RELATION)
    ) {
      continue;
    }

    if (!isPlainObject(statement.target)) {
      continue;
    }

    if (
      statement.target.namespace !== "android_app" ||
      typeof statement.target.package_name !== "string" ||
      statement.target.package_name.trim().length === 0 ||
      !Array.isArray(statement.target.sha256_cert_fingerprints)
    ) {
      continue;
    }

    for (const candidate of statement.target.sha256_cert_fingerprints) {
      if (typeof candidate === "string" && ANDROID_SHA256_FINGERPRINT_PATTERN.test(candidate)) {
        fingerprints.push(candidate);
      }
    }
  }

  return fingerprints;
}
