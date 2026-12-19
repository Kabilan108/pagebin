import { describe, expect, test } from "bun:test";

import { LOGIN_FRAGMENT_SCRIPT, mintSessionCookie, type AuthEnv } from "../worker/auth";
import worker from "../worker/index";
import {
  PASSKEYS_CHALLENGE_PREFIX,
  PASSKEYS_STORE_KEY,
  PasskeyError,
  androidOriginsFromAssetLinks,
  cleanupExpiredChallenges,
  createAuthenticationOptions,
  createRegistrationOptions,
  decodeCbor,
  deletePasskey,
  derEcdsaSignatureToP1363,
  listPasskeys,
  parseAuthenticatorData,
  serveAssetLinks,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type CborMapKey,
  type CborValue,
  type PublicPasskey,
  type StoredChallenge,
} from "../worker/passkeys";
import { TOKENS_STORE_KEY, createToken, type PublicTokenRecord } from "../worker/tokens";

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
}

interface PauseControl {
  started: Promise<void>;
  release: () => void;
}

interface BucketPause {
  onStarted: () => void;
  released: Promise<void>;
}

interface PausePair {
  bucketPause: BucketPause;
  control: PauseControl;
}

function createPause(): PausePair {
  let resolveStarted!: () => void;
  let resolveReleased!: () => void;

  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve;
  });

  return {
    bucketPause: {
      onStarted: resolveStarted,
      released,
    },
    control: {
      started,
      release: resolveReleased,
    },
  };
}

class MemoryR2Bucket {
  readonly objects = new Map<string, StoredObject>();
  listPageSize = Number.POSITIVE_INFINITY;
  pauseBeforeNextChallengePut: BucketPause | null = null;
  invalidateNextStorePut = false;
  private etagSequence = 0;

  private nextEtag(): string {
    this.etagSequence += 1;

    return `etag-${this.etagSequence}`;
  }

  async head(key: string): Promise<{
    key: string;
    etag: string;
    httpEtag: string;
    size: number;
    uploaded: Date;
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
  } | null> {
    const entry = this.objects.get(key);

    if (!entry) return null;

    return {
      key,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      size: entry.bytes.byteLength,
      uploaded: entry.uploaded,
      ...(entry.httpMetadata ? { httpMetadata: entry.httpMetadata } : {}),
      ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
    };
  }

  async get(key: string): Promise<{
    key: string;
    etag: string;
    httpEtag: string;
    size: number;
    uploaded: Date;
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
    body: ReadableStream<Uint8Array>;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  } | null> {
    const entry = this.objects.get(key);

    if (!entry) return null;

    const bytes = entry.bytes.slice();

    return {
      key,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      size: bytes.byteLength,
      uploaded: entry.uploaded,
      ...(entry.httpMetadata ? { httpMetadata: entry.httpMetadata } : {}),
      ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
      body: new Response(bytes).body!,
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
    options: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    } = {},
  ): Promise<{ etag: string } | null> {
    if (
      options.onlyIf?.etagMatches &&
      key.startsWith(PASSKEYS_CHALLENGE_PREFIX) &&
      this.pauseBeforeNextChallengePut
    ) {
      const pause = this.pauseBeforeNextChallengePut;

      this.pauseBeforeNextChallengePut = null;
      pause.onStarted();
      await pause.released;
    }

    if (
      this.invalidateNextStorePut &&
      key === PASSKEYS_STORE_KEY &&
      options.onlyIf?.etagMatches !== undefined
    ) {
      this.invalidateNextStorePut = false;

      const existing = this.objects.get(key);

      if (existing) {
        this.objects.set(key, { ...existing, etag: this.nextEtag() });
      }
    }

    const current = this.objects.get(key);

    if (options.onlyIf?.etagMatches !== undefined && current?.etag !== options.onlyIf.etagMatches) {
      return null;
    }

    if (options.onlyIf?.etagDoesNotMatch === "*" && current !== undefined) {
      return null;
    }

    let bytes: Uint8Array;

    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ReadableStream) {
      bytes = new Uint8Array(await new Response(value).arrayBuffer());
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
      );
    } else {
      bytes = new Uint8Array(value.slice(0));
    }

    const etag = this.nextEtag();

    this.objects.set(key, {
      bytes,
      ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}),
      ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
      etag,
      uploaded: new Date(),
    });

    return { etag };
  }

  async delete(keys: string | string[]): Promise<void> {
    if (Array.isArray(keys)) {
      for (const key of keys) {
        this.objects.delete(key);
      }

      return;
    }

    this.objects.delete(keys);
  }

  async list(options: { prefix?: string; cursor?: string } = {}): Promise<{
    objects: Array<{ key: string; etag: string; size: number }>;
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options.prefix ?? "";

    const matchingKeys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();

    const startIndex = options.cursor ? Number.parseInt(options.cursor, 10) : 0;

    const endIndex = Number.isFinite(this.listPageSize)
      ? Math.min(startIndex + this.listPageSize, matchingKeys.length)
      : matchingKeys.length;

    const pageKeys = matchingKeys.slice(startIndex, endIndex);
    const objects: Array<{ key: string; etag: string; size: number }> = [];

    for (const key of pageKeys) {
      const item = this.objects.get(key);

      if (item) {
        objects.push({ key, etag: item.etag, size: item.bytes.byteLength });
      }
    }

    const truncated = endIndex < matchingKeys.length;

    return truncated
      ? { objects, truncated: true, cursor: String(endIndex) }
      : { objects, truncated: false };
  }
}

function asR2Bucket(memoryBucket: MemoryR2Bucket): R2Bucket {
  return memoryBucket as never;
}

const RP_ID = "admin.page-bin.com";

const ORIGIN = "https://admin.page-bin.com";

const TEXT_ENCODER = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";

  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(encoded: string): Uint8Array {
  const padded = encoded
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(encoded.length / 4) * 4, "=");

  const binary = atob(padded);
  const output = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index);
  }

  return output;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;

  for (const part of parts) {
    total += part.byteLength;
  }

  const output = new Uint8Array(total);
  let offset = 0;

  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }

  return output;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new ArrayBuffer(bytes.byteLength);

  new Uint8Array(copy).set(bytes);

  return new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
}

function encodeCborHeader(majorType: number, value: number): Uint8Array {
  const prefix = majorType << 5;

  if (value < 24) {
    return new Uint8Array([prefix | value]);
  }

  if (value <= 0xff) {
    return new Uint8Array([prefix | 24, value]);
  }

  if (value <= 0xffff) {
    const buf = new Uint8Array(3);

    buf[0] = prefix | 25;
    new DataView(buf.buffer).setUint16(1, value, false);

    return buf;
  }

  const buf = new Uint8Array(5);

  buf[0] = prefix | 26;
  new DataView(buf.buffer).setUint32(1, value, false);

  return buf;
}

function encodeCbor(value: CborValue): Uint8Array {
  if (typeof value === "number") {
    if (value >= 0) {
      return encodeCborHeader(0, value);
    }

    return encodeCborHeader(1, -1 - value);
  }

  if (typeof value === "string") {
    const encoded = TEXT_ENCODER.encode(value);

    return concatBytes(encodeCborHeader(3, encoded.byteLength), encoded);
  }

  if (value instanceof Uint8Array) {
    return concatBytes(encodeCborHeader(2, value.byteLength), value);
  }

  if (typeof value === "boolean") {
    return new Uint8Array([value ? 0xf5 : 0xf4]);
  }

  if (value === null) {
    return new Uint8Array([0xf6]);
  }

  if (Array.isArray(value)) {
    const parts: Uint8Array[] = [encodeCborHeader(4, value.length)];

    for (const item of value) {
      parts.push(encodeCbor(item));
    }

    return concatBytes(...parts);
  }

  if (value instanceof Map) {
    const parts: Uint8Array[] = [encodeCborHeader(5, value.size)];

    for (const [key, item] of value.entries()) {
      parts.push(encodeCbor(key), encodeCbor(item));
    }

    return concatBytes(...parts);
  }

  throw new Error("Unsupported CBOR test value.");
}

function encodeDerInteger(rawUnsigned: Uint8Array): Uint8Array {
  let start = 0;

  while (start < rawUnsigned.byteLength - 1 && rawUnsigned[start] === 0) {
    start += 1;
  }

  const trimmed = rawUnsigned.subarray(start);
  const needsLeadingZero = ((trimmed[0] ?? 0) & 0x80) !== 0;
  const body = needsLeadingZero ? concatBytes(new Uint8Array([0x00]), trimmed) : trimmed;

  return concatBytes(new Uint8Array([0x02, body.byteLength]), body);
}

function p1363ToDer(p1363: Uint8Array): Uint8Array {
  const half = p1363.byteLength / 2;
  const rDer = encodeDerInteger(p1363.subarray(0, half));
  const sDer = encodeDerInteger(p1363.subarray(half));

  return concatBytes(new Uint8Array([0x30, rDer.byteLength + sDer.byteLength]), rDer, sDer);
}

interface VirtualAuthenticator {
  alg: -7 | -257;
  credentialId: Uint8Array;
  credentialIdB64: string;
  keyPair: CryptoKeyPair;
  cosePublicKey: Map<CborMapKey, CborValue>;
}

async function createVirtualAuthenticator(alg: -7 | -257): Promise<VirtualAuthenticator> {
  const credentialId = new Uint8Array(32);

  crypto.getRandomValues(credentialId);

  if (alg === -7) {
    const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);

    const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const x = base64UrlDecode(jwk.x!);
    const y = base64UrlDecode(jwk.y!);

    const cosePublicKey = new Map<CborMapKey, CborValue>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]);

    return {
      alg,
      credentialId,
      credentialIdB64: base64UrlEncode(credentialId),
      keyPair,
      cosePublicKey,
    };
  }

  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const n = base64UrlDecode(jwk.n!);
  const e = base64UrlDecode(jwk.e!);

  const cosePublicKey = new Map<CborMapKey, CborValue>([
    [1, 3],
    [3, -257],
    [-1, n],
    [-2, e],
  ]);

  return {
    alg,
    credentialId,
    credentialIdB64: base64UrlEncode(credentialId),
    keyPair,
    cosePublicKey,
  };
}

async function buildRegistrationResponse(
  authenticator: VirtualAuthenticator,
  challenge: string,
  overrides: {
    rpId?: string;
    origin?: string;
    flags?: number;
    signCount?: number;
    transports?: string[];
    rawId?: string;
    type?: string;
    extensions?: Map<CborMapKey, CborValue>;
    cosePublicKey?: Map<CborMapKey, CborValue>;
  } = {},
) {
  const rpIdHash = await sha256(TEXT_ENCODER.encode(overrides.rpId ?? RP_ID));
  const defaultFlags = overrides.extensions ? 0x01 | 0x04 | 0x40 | 0x80 : 0x01 | 0x04 | 0x40;
  const flags = overrides.flags ?? defaultFlags;
  const signCountBytes = new Uint8Array(4);

  new DataView(signCountBytes.buffer).setUint32(0, overrides.signCount ?? 0, false);

  const aaguid = new Uint8Array(16);
  const credIdLengthBytes = new Uint8Array(2);

  new DataView(credIdLengthBytes.buffer).setUint16(0, authenticator.credentialId.byteLength, false);

  const coseBytes = encodeCbor(overrides.cosePublicKey ?? authenticator.cosePublicKey);
  const extBytes = overrides.extensions ? encodeCbor(overrides.extensions) : new Uint8Array(0);

  const authData = concatBytes(
    rpIdHash,
    new Uint8Array([flags]),
    signCountBytes,
    aaguid,
    credIdLengthBytes,
    authenticator.credentialId,
    coseBytes,
    extBytes,
  );

  const attestationObject = encodeCbor(
    new Map<CborMapKey, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map<CborMapKey, CborValue>()],
      ["authData", authData],
    ]),
  );

  const clientDataJSON = TEXT_ENCODER.encode(
    JSON.stringify({
      type: overrides.type ?? "webauthn.create",
      challenge,
      origin: overrides.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );

  const id = overrides.rawId ?? authenticator.credentialIdB64;

  return {
    id,
    rawId: id,
    response: {
      clientDataJSON: base64UrlEncode(clientDataJSON),
      attestationObject: base64UrlEncode(attestationObject),
      ...(overrides.transports ? { transports: overrides.transports } : {}),
    },
  };
}

async function buildAuthenticationResponse(
  authenticator: VirtualAuthenticator,
  challenge: string,
  overrides: {
    rpId?: string;
    origin?: string;
    flags?: number;
    signCount?: number;
    tamperSignature?: boolean;
    type?: string;
    extensions?: Map<CborMapKey, CborValue>;
  } = {},
) {
  const rpIdHash = await sha256(TEXT_ENCODER.encode(overrides.rpId ?? RP_ID));
  const defaultFlags = overrides.extensions ? 0x01 | 0x04 | 0x80 : 0x01 | 0x04;
  const flags = overrides.flags ?? defaultFlags;
  const signCountBytes = new Uint8Array(4);

  new DataView(signCountBytes.buffer).setUint32(0, overrides.signCount ?? 0, false);
  const extBytes = overrides.extensions ? encodeCbor(overrides.extensions) : new Uint8Array(0);
  const authData = concatBytes(rpIdHash, new Uint8Array([flags]), signCountBytes, extBytes);

  const clientDataJSON = TEXT_ENCODER.encode(
    JSON.stringify({
      type: overrides.type ?? "webauthn.get",
      challenge,
      origin: overrides.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );

  const clientDataHash = await sha256(clientDataJSON);
  const signedData = concatBytes(authData, clientDataHash);
  const signedCopy = new ArrayBuffer(signedData.byteLength);

  new Uint8Array(signedCopy).set(signedData);

  let signature: Uint8Array;

  if (authenticator.alg === -7) {
    const rawSig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        authenticator.keyPair.privateKey,
        signedCopy,
      ),
    );

    signature = p1363ToDer(rawSig);
  } else {
    signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: "RSASSA-PKCS1-v1_5" },
        authenticator.keyPair.privateKey,
        signedCopy,
      ),
    );
  }

  if (overrides.tamperSignature) {
    const tampered = signature.slice();
    const lastIndex = tampered.byteLength - 1;

    tampered[lastIndex] = (tampered[lastIndex] ?? 0) ^ 0xff;
    signature = tampered;
  }

  return {
    id: authenticator.credentialIdB64,
    rawId: authenticator.credentialIdB64,
    response: {
      clientDataJSON: base64UrlEncode(clientDataJSON),
      authenticatorData: base64UrlEncode(authData),
      signature: base64UrlEncode(signature),
    },
  };
}

async function expectPasskeyError(
  promise: Promise<unknown>,
  expectedCode: PasskeyError["code"],
): Promise<PasskeyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PasskeyError);

    const passkeyError = error as PasskeyError;

    expect(passkeyError.code).toBe(expectedCode);

    return passkeyError;
  }

  throw new Error(`Expected PasskeyError(${expectedCode}) but promise resolved.`);
}

describe("WebAuthn passkeys core", () => {
  test("ES256 (P-256) full registration and authentication roundtrip", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);
    const regTime = new Date("2026-06-01T10:00:00.000Z");

    const regStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
      now: regTime,
    });

    expect(regStart.challengeId.length).toBeGreaterThanOrEqual(24);
    expect(base64UrlDecode(regStart.options.challenge).byteLength).toBe(32);
    expect(regStart.options.rp).toEqual({ id: RP_ID, name: "PageBin Admin" });
    expect(regStart.options.user.name).toBe("owner@example.com");
    expect(regStart.options.pubKeyCredParams).toEqual([
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ]);
    expect(regStart.options.excludeCredentials).toEqual([]);
    expect(regStart.options.authenticatorSelection).toEqual({
      residentKey: "preferred",
      userVerification: "required",
    });
    expect(regStart.options.attestation).toBe("none");
    expect(regStart.options.timeout).toBe(300_000);

    const regResponse = await buildRegistrationResponse(auth, regStart.options.challenge, {
      transports: ["internal", "hybrid"],
      signCount: 0,
      extensions: new Map<CborMapKey, CborValue>([["credProtect", 2]]),
    });

    const created = await verifyRegistrationResponse(bucket, {
      challengeId: regStart.challengeId,
      name: "Pixel 9 Passkey",
      response: regResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      now: regTime,
    });

    expect(created.name).toBe("Pixel 9 Passkey");
    expect(created.alg).toBe(-7);
    expect(created.credentialId).toBe(auth.credentialIdB64);
    expect(created.transports).toEqual(["internal", "hybrid"]);
    expect(created.signCount).toBe(0);
    expect(created.createdAt).toBe(regTime.toISOString());
    expect(created.lastUsedAt).toBeNull();
    expect("publicKeyJwk" in created).toBe(false);

    // Challenge was consumed and removed from R2.
    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}${regStart.challengeId}.json`),
    ).toBe(false);

    const loginTime = new Date("2026-06-01T10:02:00.000Z");

    const authStart = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
      now: loginTime,
    });

    expect(authStart.options.rpId).toBe(RP_ID);
    expect(authStart.options.userVerification).toBe("required");
    expect(authStart.options.timeout).toBe(300_000);
    expect(authStart.options.allowCredentials).toEqual([
      {
        type: "public-key",
        id: auth.credentialIdB64,
        transports: ["internal", "hybrid"],
      },
    ]);

    const authResponse = await buildAuthenticationResponse(auth, authStart.options.challenge, {
      signCount: 0,
      extensions: new Map<CborMapKey, CborValue>([["hmac-secret", true]]),
    });

    const verified = await verifyAuthenticationResponse(bucket, {
      challengeId: authStart.challengeId,
      response: authResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      now: loginTime,
    });

    expect(verified.id).toBe(created.id);
    expect(verified.lastUsedAt).toBe(loginTime.toISOString());
    expect(verified.signCount).toBe(0);
    expect("publicKeyJwk" in verified).toBe(false);
  });

  test("RS256 full registration and authentication roundtrip", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-257);

    const regStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-rsa",
    });

    const regResponse = await buildRegistrationResponse(auth, regStart.options.challenge, {
      transports: ["usb"],
      signCount: 1,
    });

    const created = await verifyRegistrationResponse(bucket, {
      challengeId: regStart.challengeId,
      name: "YubiKey RSA",
      response: regResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    expect(created.alg).toBe(-257);
    expect(created.signCount).toBe(1);
    expect(created.transports).toEqual(["usb"]);

    const authStart = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    const authResponse = await buildAuthenticationResponse(auth, authStart.options.challenge, {
      signCount: 2,
    });

    const verified = await verifyAuthenticationResponse(bucket, {
      challengeId: authStart.challengeId,
      response: authResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    expect(verified.id).toBe(created.id);
    expect(verified.alg).toBe(-257);
    expect(verified.signCount).toBe(2);
    expect(verified.lastUsedAt).not.toBeNull();
  });

  test("challenge replay is rejected sequentially and under concurrent double-consume race", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    const regStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: regStart.challengeId,
      name: "Primary Key",
      response: await buildRegistrationResponse(auth, regStart.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // Sequential replay of login challenge fails.
    const sequentialStart = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    const sequentialResponse = await buildAuthenticationResponse(
      auth,
      sequentialStart.options.challenge,
    );

    await verifyAuthenticationResponse(bucket, {
      challengeId: sequentialStart.challengeId,
      response: sequentialResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: sequentialStart.challengeId,
        response: sequentialResponse,
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "challenge_invalid",
    );

    // Concurrent race: pause the first conditional ETag put so both requests read the same
    // challenge and ETag before either writes `usedAt`.
    const raceStart = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    const raceResponse = await buildAuthenticationResponse(auth, raceStart.options.challenge);
    const { bucketPause, control } = createPause();

    memoryBucket.pauseBeforeNextChallengePut = bucketPause;

    const firstAttempt = verifyAuthenticationResponse(bucket, {
      challengeId: raceStart.challengeId,
      response: raceResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // Wait until the first request has read the challenge and paused right before its conditional put.
    await control.started;

    // Second request runs concurrently against the same ETag and wins the conditional put.
    const secondAttempt = verifyAuthenticationResponse(bucket, {
      challengeId: raceStart.challengeId,
      response: raceResponse,
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    const secondResult = await secondAttempt;

    expect(secondResult.credentialId).toBe(auth.credentialIdB64);

    // Release the paused first request: its conditional ETag put must now fail as already used.
    control.release();

    await expectPasskeyError(firstAttempt, "challenge_used");
  });

  test("expired challenges are rejected for both registration and authentication", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);
    const issuedAt = new Date("2026-06-01T10:00:00.000Z");
    const afterExpiry = new Date("2026-06-01T10:05:00.001Z");

    const regStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
      now: issuedAt,
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: regStart.challengeId,
        name: "Expired Key",
        response: await buildRegistrationResponse(auth, regStart.options.challenge),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
        now: afterExpiry,
      }),
      "challenge_expired",
    );

    // Register cleanly, then verify expired login challenge is rejected.
    const liveReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
      now: issuedAt,
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: liveReg.challengeId,
      name: "Live Key",
      response: await buildRegistrationResponse(auth, liveReg.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
      now: issuedAt,
    });

    const loginStart = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
      now: issuedAt,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: loginStart.challengeId,
        response: await buildAuthenticationResponse(auth, loginStart.options.challenge),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
        now: afterExpiry,
      }),
      "challenge_expired",
    );
  });

  test("rejects wrong origin, wrong rpIdHash, missing UV/UP flags, and tampered signatures", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    // Registration: wrong origin in clientDataJSON
    const badOriginReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: badOriginReg.challengeId,
        name: "Key",
        response: await buildRegistrationResponse(auth, badOriginReg.options.challenge, {
          origin: "https://evil.example.com",
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "origin_mismatch",
    );

    // Registration: wrong rpIdHash
    const badRpReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: badRpReg.challengeId,
        name: "Key",
        response: await buildRegistrationResponse(auth, badRpReg.options.challenge, {
          rpId: "evil.example.com",
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "rpid_mismatch",
    );

    // Registration: missing UV flag (UP + AT only)
    const missingUvReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: missingUvReg.challengeId,
        name: "Key",
        response: await buildRegistrationResponse(auth, missingUvReg.options.challenge, {
          flags: 0x01 | 0x40,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "user_verification_required",
    );

    // Register cleanly for login checks
    const validReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: validReg.challengeId,
      name: "Valid Key",
      response: await buildRegistrationResponse(auth, validReg.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // Login: wrong origin
    const badOriginAuth = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: badOriginAuth.challengeId,
        response: await buildAuthenticationResponse(auth, badOriginAuth.options.challenge, {
          origin: "https://evil.example.com",
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "origin_mismatch",
    );

    // Login: wrong rpIdHash
    const badRpAuth = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: badRpAuth.challengeId,
        response: await buildAuthenticationResponse(auth, badRpAuth.options.challenge, {
          rpId: "evil.example.com",
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "rpid_mismatch",
    );

    // Login: missing UV flag
    const missingUvAuth = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: missingUvAuth.challengeId,
        response: await buildAuthenticationResponse(auth, missingUvAuth.options.challenge, {
          flags: 0x01,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "user_verification_required",
    );

    // Login: missing UP flag
    const missingUpAuth = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: missingUpAuth.challengeId,
        response: await buildAuthenticationResponse(auth, missingUpAuth.options.challenge, {
          flags: 0x04,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "user_presence_required",
    );

    // Login: tampered signature
    const tamperedAuth = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: tamperedAuth.challengeId,
        response: await buildAuthenticationResponse(auth, tamperedAuth.options.challenge, {
          tamperSignature: true,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "invalid_signature",
    );
  });

  test("enforces signCount monotonicity (0 -> 0 allowed, 5 -> 6 allowed, 5 -> 5 / 5 -> 4 / 5 -> 0 rejected)", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);

    // Synced passkey starting at signCount 0 -> 0 -> 0 allowed
    const syncedAuth = await createVirtualAuthenticator(-7);

    const syncedReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: syncedReg.challengeId,
      name: "Synced Passkey",
      response: await buildRegistrationResponse(syncedAuth, syncedReg.options.challenge, {
        signCount: 0,
      }),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    const syncedLogin1 = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    const syncedVerified = await verifyAuthenticationResponse(bucket, {
      challengeId: syncedLogin1.challengeId,
      response: await buildAuthenticationResponse(syncedAuth, syncedLogin1.options.challenge, {
        signCount: 0,
      }),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    expect(syncedVerified.signCount).toBe(0);

    // Hardware key starting at signCount 5
    const hwAuth = await createVirtualAuthenticator(-7);

    const hwReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: hwReg.challengeId,
      name: "YubiKey 5",
      response: await buildRegistrationResponse(hwAuth, hwReg.options.challenge, { signCount: 5 }),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // 5 -> 5 rejected
    const equalCount = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: equalCount.challengeId,
        response: await buildAuthenticationResponse(hwAuth, equalCount.options.challenge, {
          signCount: 5,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "sign_count_regression",
    );

    // 5 -> 4 rejected
    const lowerCount = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: lowerCount.challengeId,
        response: await buildAuthenticationResponse(hwAuth, lowerCount.options.challenge, {
          signCount: 4,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "sign_count_regression",
    );

    // 5 -> 0 rejected
    const zeroCount = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: zeroCount.challengeId,
        response: await buildAuthenticationResponse(hwAuth, zeroCount.options.challenge, {
          signCount: 0,
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "sign_count_regression",
    );

    // 5 -> 6 allowed and stored
    const advancingCount = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    const advanced = await verifyAuthenticationResponse(bucket, {
      challengeId: advancingCount.challengeId,
      response: await buildAuthenticationResponse(hwAuth, advancingCount.options.challenge, {
        signCount: 6,
      }),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    expect(advanced.signCount).toBe(6);
  });

  test("rejects duplicate credential registration and includes existing credentials in excludeCredentials", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    const firstStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: firstStart.challengeId,
      name: "Laptop",
      response: await buildRegistrationResponse(auth, firstStart.options.challenge, {
        transports: ["internal"],
      }),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    const secondStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    expect(secondStart.options.excludeCredentials).toEqual([
      {
        type: "public-key",
        id: auth.credentialIdB64,
        transports: ["internal"],
      },
    ]);

    const error = await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: secondStart.challengeId,
        name: "Laptop Duplicate",
        response: await buildRegistrationResponse(auth, secondStart.options.challenge),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "duplicate_credential",
    );

    expect(error.status).toBe(409);
  });

  test("listPasskeys omits publicKeyJwk and deletePasskey revokes login", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    expect(await listPasskeys(bucket)).toEqual([]);

    const regStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    const created = await verifyRegistrationResponse(bucket, {
      challengeId: regStart.challengeId,
      name: "Desktop Key",
      response: await buildRegistrationResponse(auth, regStart.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // Confirm publicKeyJwk IS persisted in R2 store, while listPasskeys strips it.
    const rawStore = JSON.parse(await (await bucket.get(PASSKEYS_STORE_KEY))!.text()) as {
      version: number;
      passkeys: Array<Record<string, unknown>>;
    };

    expect(rawStore.version).toBe(1);
    expect(rawStore.passkeys[0]?.publicKeyJwk).toBeDefined();

    const listed = await listPasskeys(bucket);

    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
    expect("publicKeyJwk" in (listed[0] as Record<string, unknown>)).toBe(false);

    expect(await deletePasskey(bucket, "nonexistent-id")).toBe(false);
    expect(await deletePasskey(bucket, created.id)).toBe(true);
    expect(await deletePasskey(bucket, created.id)).toBe(false);
    expect(await listPasskeys(bucket)).toEqual([]);

    // Subsequent login with the deleted credential fails.
    const loginStart = await createAuthenticationOptions(bucket, { rpId: RP_ID, origin: ORIGIN });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: loginStart.challengeId,
        response: await buildAuthenticationResponse(auth, loginStart.options.challenge),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "unknown_credential",
    );
  });

  test("cleanupExpiredChallenges removes expired/used/corrupt challenges and preserves live ones across pages", async () => {
    const memoryBucket = new MemoryR2Bucket();

    memoryBucket.listPageSize = 2;
    const bucket = asR2Bucket(memoryBucket);
    const now = new Date("2026-06-01T12:00:00.000Z");

    const putChallenge = async (id: string, record: StoredChallenge | string) => {
      await memoryBucket.put(
        `${PASSKEYS_CHALLENGE_PREFIX}${id}.json`,
        typeof record === "string" ? record : JSON.stringify(record),
      );
    };

    await putChallenge("expired-challenge-0001", {
      challenge: "abc",
      kind: "login",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: "2026-06-01T11:59:00.000Z",
    });

    await putChallenge("used-challenge-0000002", {
      challenge: "def",
      kind: "register",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: "2026-06-01T12:04:00.000Z",
      usedAt: "2026-06-01T11:59:30.000Z",
    });

    await putChallenge("corrupt-challenge-0003", "{not-json");

    await putChallenge("live-challenge-0000004", {
      challenge: "ghi",
      kind: "login",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: "2026-06-01T12:04:00.000Z",
    });

    await putChallenge("live-challenge-0000005", {
      challenge: "jkl",
      kind: "register",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: "2026-06-01T12:05:00.000Z",
    });

    await cleanupExpiredChallenges(bucket, now);

    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}expired-challenge-0001.json`),
    ).toBe(false);
    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}used-challenge-0000002.json`),
    ).toBe(false);
    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}corrupt-challenge-0003.json`),
    ).toBe(false);
    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}live-challenge-0000004.json`),
    ).toBe(true);
    expect(
      memoryBucket.objects.has(`${PASSKEYS_CHALLENGE_PREFIX}live-challenge-0000005.json`),
    ).toBe(true);
  });

  test("serveAssetLinks serves configured JSON array and returns 404 when unset or invalid", async () => {
    const unset = serveAssetLinks(undefined);

    expect(unset.status).toBe(404);

    const blank = serveAssetLinks("   ");

    expect(blank.status).toBe(404);

    const invalidJson = serveAssetLinks("{bad");

    expect(invalidJson.status).toBe(404);

    const nonArray = serveAssetLinks(JSON.stringify({ relation: [] }));

    expect(nonArray.status).toBe(404);

    const assetLinks = [
      {
        relation: [
          "delegate_permission/common.handle_all_urls",
          "delegate_permission/common.get_login_creds",
        ],
        target: {
          namespace: "android_app",
          package_name: "com.pagebin.android",
          sha256_cert_fingerprints: ["AA:BB:CC:DD"],
        },
      },
    ];

    const configured = serveAssetLinks(JSON.stringify(assetLinks));

    expect(configured.status).toBe(200);
    expect(configured.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await configured.json()).toEqual(assetLinks);
  });

  test("strict CBOR decoder rejects trailing garbage, indefinite lengths, duplicate keys, and nesting > 16", () => {
    // Valid nested types
    const sample = new Map<CborMapKey, CborValue>([
      ["fmt", "none"],
      ["count", 42],
      [-7, new Uint8Array([1, 2, 3])],
      ["arr", [0, -1, -257, "ok"]],
    ]);

    const decoded = decodeCbor(encodeCbor(sample));

    expect(decoded).toBeInstanceOf(Map);
    expect((decoded as Map<string | number, unknown>).get("fmt")).toBe("none");
    expect((decoded as Map<string | number, unknown>).get("count")).toBe(42);
    expect((decoded as Map<string | number, unknown>).get(-7)).toEqual(new Uint8Array([1, 2, 3]));
    expect((decoded as Map<string | number, unknown>).get("arr")).toEqual([0, -1, -257, "ok"]);

    // Trailing garbage
    expect(() => decodeCbor(new Uint8Array([0x01, 0x02]))).toThrow(PasskeyError);

    // Indefinite-length byte string, text string, array, map
    expect(() => decodeCbor(new Uint8Array([0x5f, 0xff]))).toThrow(PasskeyError);
    expect(() => decodeCbor(new Uint8Array([0x7f, 0xff]))).toThrow(PasskeyError);
    expect(() => decodeCbor(new Uint8Array([0x9f, 0xff]))).toThrow(PasskeyError);
    expect(() => decodeCbor(new Uint8Array([0xbf, 0xff]))).toThrow(PasskeyError);

    // Duplicate map key: { 1: 2, 1: 3 }
    expect(() => decodeCbor(new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03]))).toThrow(PasskeyError);

    // Nesting depth: 16 nested arrays allowed, 17 rejected
    const depth16 = new Uint8Array(17);

    depth16.fill(0x81, 0, 16);
    depth16[16] = 0x00;
    expect(decodeCbor(depth16)).toBeInstanceOf(Array);

    const depth17 = new Uint8Array(18);

    depth17.fill(0x81, 0, 17);
    depth17[17] = 0x00;
    expect(() => decodeCbor(depth17)).toThrow(PasskeyError);
  });

  test("DER ECDSA to P1363 conversion handles leading zeros, short coordinates, and rejects malformed DER", () => {
    // r has MSB set (33 bytes in DER with 0x00 prefix), s has leading zero byte in P1363 (31 bytes in DER)
    const r = new Uint8Array(32).fill(0x11);
    const s = new Uint8Array(32).fill(0x22);

    r[0] = 0x8f;
    s[0] = 0x00;
    s[1] = 0x05;

    const expectedP1363 = concatBytes(r, s);
    const der = p1363ToDer(expectedP1363);

    expect(derEcdsaSignatureToP1363(der, 32)).toEqual(expectedP1363);

    // Trailing byte rejected
    expect(() => derEcdsaSignatureToP1363(concatBytes(der, new Uint8Array([0x00])), 32)).toThrow(
      PasskeyError,
    );

    // Negative integer (MSB set without leading 0x00) rejected
    const negativeDer = new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01]);

    expect(() => derEcdsaSignatureToP1363(negativeDer, 32)).toThrow(PasskeyError);

    // Non-minimal leading zero rejected
    const nonMinimalDer = new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x7f, 0x02, 0x01, 0x01]);

    expect(() => derEcdsaSignatureToP1363(nonMinimalDer, 32)).toThrow(PasskeyError);
  });

  test("rejects unsupported COSE algorithms, invalid EC points, and trailing authData garbage", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    // Unsupported EdDSA (-8) algorithm
    const eddsaStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: eddsaStart.challengeId,
        name: "EdDSA Key",
        response: await buildRegistrationResponse(auth, eddsaStart.options.challenge, {
          cosePublicKey: new Map<CborMapKey, CborValue>([
            [1, 1],
            [3, -8],
            [-1, 6],
            [-2, new Uint8Array(32).fill(7)],
          ]),
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "unsupported_algorithm",
    );

    // Invalid P-256 point (all zeros is not on the curve) fails WebCrypto importKey
    const badPointStart = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: badPointStart.challengeId,
        name: "Invalid EC Point",
        response: await buildRegistrationResponse(auth, badPointStart.options.challenge, {
          cosePublicKey: new Map<CborMapKey, CborValue>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, new Uint8Array(32)],
            [-3, new Uint8Array(32)],
          ]),
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "invalid_auth_data",
    );

    // Trailing garbage in authenticatorData without ED flag
    const trailingAuthData = new Uint8Array(38);

    trailingAuthData[32] = 0x05;
    expect(() => parseAuthenticatorData(trailingAuthData)).toThrow(PasskeyError);
  });

  test("rejects challenge kind mismatch, rawId mismatch, clientData type mismatch, and retries store ETag conflicts", async () => {
    const memoryBucket = new MemoryR2Bucket();
    const bucket = asR2Bucket(memoryBucket);
    const auth = await createVirtualAuthenticator(-7);

    // Register challenge submitted to authentication endpoint -> challenge_kind_mismatch
    const regChallenge = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: regChallenge.challengeId,
        response: await buildAuthenticationResponse(auth, regChallenge.options.challenge),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "challenge_kind_mismatch",
    );

    // Mismatched rawId vs attestedCredentialData.credentialId
    const badRawIdReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await expectPasskeyError(
      verifyRegistrationResponse(bucket, {
        challengeId: badRawIdReg.challengeId,
        name: "Mismatched ID",
        response: await buildRegistrationResponse(auth, badRawIdReg.options.challenge, {
          rawId: base64UrlEncode(new Uint8Array(32).fill(9)),
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "invalid_auth_data",
    );

    // Register first credential cleanly
    const firstReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    await verifyRegistrationResponse(bucket, {
      challengeId: firstReg.challengeId,
      name: "First Key",
      response: await buildRegistrationResponse(auth, firstReg.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    // Wrong clientDataJSON type during authentication
    const wrongTypeLogin = await createAuthenticationOptions(bucket, {
      rpId: RP_ID,
      origin: ORIGIN,
    });

    await expectPasskeyError(
      verifyAuthenticationResponse(bucket, {
        challengeId: wrongTypeLogin.challengeId,
        response: await buildAuthenticationResponse(auth, wrongTypeLogin.options.challenge, {
          type: "webauthn.create",
        }),
        expectedRpId: RP_ID,
        expectedOrigin: ORIGIN,
      }),
      "invalid_client_data",
    );

    // Store conditional ETag conflict retries cleanly on registration of a second passkey
    const secondAuth = await createVirtualAuthenticator(-7);

    const secondReg = await createRegistrationOptions(bucket, {
      rpId: RP_ID,
      rpName: "PageBin Admin",
      origin: ORIGIN,
      userName: "owner@example.com",
      userId: "owner-1",
    });

    memoryBucket.invalidateNextStorePut = true;

    const secondCreated = await verifyRegistrationResponse(bucket, {
      challengeId: secondReg.challengeId,
      name: "Second Key",
      response: await buildRegistrationResponse(secondAuth, secondReg.options.challenge),
      expectedRpId: RP_ID,
      expectedOrigin: ORIGIN,
    });

    expect(secondCreated.name).toBe("Second Key");
    expect(await listPasskeys(bucket)).toHaveLength(2);
  });
});

interface WorkerPasskeyEnv extends Omit<AuthEnv, "ARTIFACTS"> {
  ARTIFACTS: MemoryR2Bucket;
  PAGEBIN_MAX_BYTES?: string;
  PAGEBIN_PUBLIC_ORIGIN?: string;
  PAGEBIN_USERCONTENT_ORIGIN?: string;
  PAGEBIN_STAGE_ADMIN?: string;
  PAGEBIN_DEV_ADMIN_HOSTNAMES?: string;
  PAGEBIN_WEBAUTHN_RP_ID?: string;
  PAGEBIN_ANDROID_ASSETLINKS?: string;
}

const WORKER_SESSION_SECRET = "0123456789abcdef0123456789abcdef";

interface WorkerPasskeyFixture {
  bucket: MemoryR2Bucket;
  env: WorkerPasskeyEnv;
}

function createWorkerEnv(overrides: Partial<WorkerPasskeyEnv> = {}): WorkerPasskeyFixture {
  const bucket = new MemoryR2Bucket();

  const env: WorkerPasskeyEnv = {
    ARTIFACTS: bucket,
    PAGEBIN_MAX_BYTES: "10485760",
    PAGEBIN_PUBLIC_ORIGIN: "https://page-bin.com",
    PAGEBIN_USERCONTENT_ORIGIN: "https://{label}.pagebin-usercontent.com",
    PAGEBIN_SESSION_SECRET: WORKER_SESSION_SECRET,
    PAGEBIN_SESSION_COOKIE_DOMAIN: ".page-bin.com",
    PAGEBIN_ADMIN_GOOGLE_EMAILS: "owner@example.com",
    ...overrides,
  };

  return { bucket, env };
}

async function mintAdminCookieHeader(
  env: WorkerPasskeyEnv,
  identity: { sub: string; email?: string } = {
    sub: "owner-google-sub",
    email: "owner@example.com",
  },
): Promise<string> {
  const setCookie = await mintSessionCookie(
    new Request("https://admin.page-bin.com/"),
    env as never,
    identity,
  );

  return setCookie.split(";")[0] ?? "";
}

function getSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }

  const raw = headers.get("Set-Cookie");

  return raw ? [raw] : [];
}

function htmlUploadForm(html: string, filename: string): FormData {
  const form = new FormData();
  form.set("file", new File([html], filename, { type: "text/html" }));

  return form;
}

describe("worker WebAuthn passkeys end-to-end integration", () => {
  test("enforces authentication and CSRF headers on passkey management and registration routes", async () => {
    const { bucket, env } = createWorkerEnv();
    const cookie = await mintAdminCookieHeader(env);

    // Unauthenticated requests are rejected with 401.
    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/passkeys"),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
            method: "POST",
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/passkeys/some-id", {
            method: "DELETE",
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    // Cookie-authenticated mutations without X-PageBin-Dashboard: 1 are rejected with 403.
    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
            method: "POST",
            headers: { Cookie: cookie },
          }),
          env as never,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
            method: "POST",
            headers: { Cookie: cookie, "Content-Type": "application/json" },
            body: "{}",
          }),
          env as never,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/passkeys/some-id", {
            method: "DELETE",
            headers: { Cookie: cookie },
          }),
          env as never,
        )
      ).status,
    ).toBe(403);

    // Publish-only bearer token cannot access passkey routes, while admin bearer token is exempt from CSRF header.
    const publishToken = await createToken(asR2Bucket(bucket), {
      name: "CLI Publisher",
      kind: "cli",
      scopes: ["publish"],
    });

    const adminToken = await createToken(asR2Bucket(bucket), {
      name: "Admin Device",
      kind: "device",
      scopes: ["admin"],
    });

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
            method: "POST",
            headers: { Authorization: `Bearer ${publishToken.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    const bearerOptionsRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken.token}` },
      }),
      env as never,
    );

    expect(bearerOptionsRes.status).toBe(200);

    const bearerOptions = (await bearerOptionsRes.json()) as {
      options: { user: { name: string } };
    };

    expect(bearerOptions.options.user.name).toBe("admin");

    // Non-admin hostnames reject passkey auth routes.
    for (const host of [
      "https://page-bin.com",
      "https://api.page-bin.com",
      "https://abcdef0123456789abcdef0123456789.pagebin-usercontent.com",
    ]) {
      expect(
        (
          await worker.fetch(
            new Request(`${host}/auth/passkeys/login/options`, { method: "POST" }),
            env as never,
          )
        ).status,
      ).toBe(404);
    }
  });

  test("registers ES256 passkey, logs in with session cookie for dashboard and viewer isOwner, and revokes on delete", async () => {
    const { bucket, env } = createWorkerEnv();
    const cookie = await mintAdminCookieHeader(env);
    const auth = await createVirtualAuthenticator(-7);

    // No passkeys registered yet -> login options returns 404.
    const emptyLoginOpts = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/options", {
        method: "POST",
      }),
      env as never,
    );

    expect(emptyLoginOpts.status).toBe(404);

    // Start registration with cookie + CSRF header.
    const regOptsRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
        method: "POST",
        headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    expect(regOptsRes.status).toBe(200);

    const regOpts = (await regOptsRes.json()) as {
      challengeId: string;
      options: { challenge: string; rp: { id: string; name: string }; user: { name: string } };
    };

    expect(regOpts.options.rp.id).toBe("admin.page-bin.com");
    expect(regOpts.options.rp.name).toBe("PageBin");
    expect(regOpts.options.user.name).toBe("owner@example.com");

    // Verify registration.
    const regResponse = await buildRegistrationResponse(auth, regOpts.options.challenge);

    const regVerifyRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-PageBin-Dashboard": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          challengeId: regOpts.challengeId,
          name: "Workstation Touch ID",
          response: regResponse,
        }),
      }),
      env as never,
    );

    expect(regVerifyRes.status).toBe(201);
    const regVerifyBody = (await regVerifyRes.json()) as { passkey: PublicPasskey };
    expect(regVerifyBody.passkey.name).toBe("Workstation Touch ID");
    expect(regVerifyBody.passkey.alg).toBe(-7);
    expect("publicKeyJwk" in regVerifyBody.passkey).toBe(false);

    // GET /api/dashboard/passkeys omits publicKeyJwk.
    const listRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/passkeys", {
        headers: { Cookie: cookie },
      }),
      env as never,
    );

    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("publicKeyJwk");
    const listBody = JSON.parse(listText) as { passkeys: PublicPasskey[] };
    expect(listBody.passkeys).toHaveLength(1);
    expect(listBody.passkeys[0]?.id).toBe(regVerifyBody.passkey.id);

    // Start public passkey login (no cookie or bearer required).
    const loginOptsRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/options", {
        method: "POST",
      }),
      env as never,
    );

    expect(loginOptsRes.status).toBe(200);

    const loginOpts = (await loginOptsRes.json()) as {
      challengeId: string;
      options: { challenge: string; rpId: string; allowCredentials: Array<{ id: string }> };
    };

    expect(loginOpts.options.rpId).toBe("admin.page-bin.com");
    expect(loginOpts.options.allowCredentials).toHaveLength(1);

    // Unknown mode fails with 400 and does NOT consume the challenge.
    const assertion = await buildAuthenticationResponse(auth, loginOpts.options.challenge);

    const badModeRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          mode: "invalid-mode",
          response: assertion,
        }),
      }),
      env as never,
    );

    expect(badModeRes.status).toBe(400);

    // Missing PAGEBIN_SESSION_SECRET fails closed with 503 BEFORE consuming challenge.
    const noSecretRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          mode: "session",
          response: assertion,
        }),
      }),
      { ...env, PAGEBIN_SESSION_SECRET: undefined } as never,
    );

    expect(noSecretRes.status).toBe(503);

    // Same challenge still succeeds when session secret is configured!
    const loginVerifyRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          mode: "session",
          response: assertion,
        }),
      }),
      env as never,
    );

    expect(loginVerifyRes.status).toBe(200);
    expect(loginVerifyRes.headers.get("Cache-Control")).toContain("no-store");
    const verifyText = await loginVerifyRes.text();
    expect(verifyText).not.toContain("publicKeyJwk");
    const verifyBody = JSON.parse(verifyText) as { ok: boolean; passkey: PublicPasskey };
    expect(verifyBody.ok).toBe(true);
    expect(verifyBody.passkey.lastUsedAt).not.toBeNull();

    const setCookies = getSetCookies(loginVerifyRes.headers);
    const sessionSetCookie = setCookies.find((entry) => entry.startsWith("pb_session="));
    expect(sessionSetCookie).toBeDefined();
    expect(sessionSetCookie).toContain("Domain=page-bin.com");
    expect(sessionSetCookie).toContain("HttpOnly");
    const passkeyCookie = sessionSetCookie!.split(";")[0]!;

    // Minted pb_session cookie accesses /api/dashboard/artifacts.
    const dashArtifactsRes = await worker.fetch(
      new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
        headers: { Cookie: passkeyCookie },
      }),
      env as never,
    );

    expect(dashArtifactsRes.status).toBe(200);

    // Publish an artifact and verify passkey pb_session grants isOwner on page-bin.com/p/...
    const cliToken = await createToken(asR2Bucket(bucket), {
      name: "Test Publisher",
      kind: "cli",
      scopes: ["publish"],
    });

    const pubRes = await worker.fetch(
      new Request("https://api.page-bin.com/api/publish", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cliToken.token}`,
          "Content-Length": "512",
        },
        body: htmlUploadForm("<!doctype html><h1>Passkey Owner Test</h1>", "doc.html"),
      }),
      env as never,
    );

    expect(pubRes.status).toBe(201);
    const published = (await pubRes.json()) as { id: string; url: string };

    const anonViewerRes = await worker.fetch(new Request(published.url), env as never);
    expect(anonViewerRes.status).toBe(200);
    expect(await anonViewerRes.text()).not.toContain('id="pagebin-viewer-toast"');

    const ownerViewerRes = await worker.fetch(
      new Request(published.url, { headers: { Cookie: passkeyCookie } }),
      env as never,
    );

    expect(ownerViewerRes.status).toBe(200);
    expect(await ownerViewerRes.text()).toContain('id="pagebin-viewer-toast"');

    // DELETE /api/dashboard/passkeys/:id removes the passkey and blocks subsequent passkey login.
    const deleteRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/passkeys/${encodeURIComponent(regVerifyBody.passkey.id)}`,
        {
          method: "DELETE",
          headers: { Cookie: passkeyCookie, "X-PageBin-Dashboard": "1" },
        },
      ),
      env as never,
    );

    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    // Deleting again returns 404.
    const deleteMissingRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/passkeys/${encodeURIComponent(regVerifyBody.passkey.id)}`,
        {
          method: "DELETE",
          headers: { Cookie: passkeyCookie, "X-PageBin-Dashboard": "1" },
        },
      ),
      env as never,
    );

    expect(deleteMissingRes.status).toBe(404);

    // Subsequent passkey login options returns 404 because no passkeys remain.
    const postDeleteLoginOpts = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/options", {
        method: "POST",
      }),
      env as never,
    );

    expect(postDeleteLoginOpts.status).toBe(404);
  });

  test("mints revocable device token on mode=device login and stops working after token revocation", async () => {
    const { bucket, env } = createWorkerEnv();
    const cookie = await mintAdminCookieHeader(env);
    const auth = await createVirtualAuthenticator(-7);

    // Register a passkey whose name is longer than 80 chars to also verify fallback truncation.
    const longName = "Pixel 9 Pro Fold ".repeat(6).trim();

    const regOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
          method: "POST",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    const regVerify = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-PageBin-Dashboard": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          challengeId: regOpts.challengeId,
          name: longName,
          response: await buildRegistrationResponse(auth, regOpts.options.challenge),
        }),
      }),
      env as never,
    );

    expect(regVerify.status).toBe(201);

    // Login with mode: "device" and explicit expiresInDays.
    const loginOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/login/options", {
          method: "POST",
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    const deviceVerifyRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: loginOpts.challengeId,
          mode: "device",
          response: await buildAuthenticationResponse(auth, loginOpts.options.challenge),
        }),
      }),
      env as never,
    );

    expect(deviceVerifyRes.status).toBe(201);
    expect(deviceVerifyRes.headers.get("Cache-Control")).toContain("no-store");

    const deviceBody = (await deviceVerifyRes.json()) as {
      token: string;
      record: PublicTokenRecord;
      passkey: PublicPasskey;
    };

    expect(deviceBody.token.startsWith("pb_dev_")).toBe(true);
    expect(deviceBody.record.kind).toBe("device");
    expect(deviceBody.record.scopes).toEqual(["admin", "publish"]);
    expect(deviceBody.record.expiresAt).not.toBeNull();
    expect(deviceBody.record.name.length).toBeLessThanOrEqual(80);
    expect("publicKeyJwk" in deviceBody.passkey).toBe(false);
    expect(bucket.objects.has(TOKENS_STORE_KEY)).toBe(true);

    // Device token works on both /api/dashboard/artifacts and /api/artifacts.
    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
            headers: { Authorization: `Bearer ${deviceBody.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/artifacts", {
            headers: { Authorization: `Bearer ${deviceBody.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(200);

    // Revoke token via DELETE /api/dashboard/tokens/:id.
    const revokeRes = await worker.fetch(
      new Request(
        `https://admin.page-bin.com/api/dashboard/tokens/${encodeURIComponent(deviceBody.record.id)}`,
        {
          method: "DELETE",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        },
      ),
      env as never,
    );

    expect(revokeRes.status).toBe(200);

    // Revoked device token is immediately rejected on both endpoints.
    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/api/dashboard/artifacts", {
            headers: { Authorization: `Bearer ${deviceBody.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://api.page-bin.com/api/artifacts", {
            headers: { Authorization: `Bearer ${deviceBody.token}` },
          }),
          env as never,
        )
      ).status,
    ).toBe(401);
  });

  test("validates PAGEBIN_WEBAUTHN_RP_ID suffix matching and fails closed on host mismatch except localhost", async () => {
    const { env } = createWorkerEnv({ PAGEBIN_WEBAUTHN_RP_ID: "page-bin.com" });
    const cookie = await mintAdminCookieHeader(env);

    // admin.page-bin.com matches suffix page-bin.com.
    const matchedRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
        method: "POST",
        headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    expect(matchedRes.status).toBe(200);
    const matched = (await matchedRes.json()) as { options: { rp: { id: string } } };
    expect(matched.options.rp.id).toBe("page-bin.com");

    // Non-matching host fails closed with 400.
    const mismatchedEnv = createWorkerEnv({
      PAGEBIN_WEBAUTHN_RP_ID: "other.example",
    }).env;

    const mismatchCookie = await mintAdminCookieHeader(mismatchedEnv);

    const mismatchedRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
        method: "POST",
        headers: { Cookie: mismatchCookie, "X-PageBin-Dashboard": "1" },
      }),
      mismatchedEnv as never,
    );

    expect(mismatchedRes.status).toBe(400);

    // localhost dev host falls back to url.hostname even when PAGEBIN_WEBAUTHN_RP_ID is configured.
    const localRes = await worker.fetch(
      new Request("http://localhost:8787/auth/passkeys/register/options", {
        method: "POST",
        headers: { "X-PageBin-Dashboard": "1" },
      }),
      env as never,
    );

    expect(localRes.status).toBe(200);
    const localBody = (await localRes.json()) as { options: { rp: { id: string } } };
    expect(localBody.options.rp.id).toBe("localhost");
  });

  test("renders /auth/login Passkey button only when passkeys exist with strict CSP, and exposes dashboard modal", async () => {
    const { env } = createWorkerEnv({
      PAGEBIN_GOOGLE_CLIENT_ID: "pagebin-google-client.apps.googleusercontent.com",
      PAGEBIN_GOOGLE_CLIENT_SECRET: "google-client-secret-value",
    });

    const cookie = await mintAdminCookieHeader(env);

    // No passkeys registered -> no passkey button or script; only the hash-pinned script that
    // carries the #fragment into next may run.
    const withoutPasskeyRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/login?next=%2F%3Fview%3Dmedia"),
      env as never,
    );

    expect(withoutPasskeyRes.status).toBe(200);
    expect(withoutPasskeyRes.headers.get("Content-Security-Policy")).toMatch(
      /^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/]+=*'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/,
    );
    const withoutHtml = await withoutPasskeyRes.text();
    expect(withoutHtml).not.toContain("Sign in with Passkey");
    expect(withoutHtml.match(/<script>/g)).toHaveLength(1);
    expect(withoutHtml).toContain(`<script>${LOGIN_FRAGMENT_SCRIPT}</script>`);

    // Register a passkey.
    const auth = await createVirtualAuthenticator(-7);

    const regOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
          method: "POST",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
            method: "POST",
            headers: {
              Cookie: cookie,
              "X-PageBin-Dashboard": "1",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              challengeId: regOpts.challengeId,
              name: "Pixel 9",
              response: await buildRegistrationResponse(auth, regOpts.options.challenge),
            }),
          }),
          env as never,
        )
      ).status,
    ).toBe(201);

    // With passkey registered -> renders Passkey button, safe data-next, and strict self-only CSP.
    const withPasskeyRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/login?next=%2F%3Fview%3Dmedia"),
      env as never,
    );

    expect(withPasskeyRes.status).toBe(200);
    const csp = withPasskeyRes.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    const withHtml = await withPasskeyRes.text();
    expect(withHtml).toContain("Sign in with Passkey");
    expect(withHtml).toContain("Sign in with Google");
    expect(withHtml).toContain('data-next="/?view=media"');

    const passkeyOnlyHtml = await (
      await worker.fetch(new Request("https://admin.page-bin.com/auth/login"), {
        ...env,
        PAGEBIN_GOOGLE_CLIENT_ID: undefined,
      } as never)
    ).text();

    expect(passkeyOnlyHtml).toContain("Sign in with Passkey");
    expect(passkeyOnlyHtml).not.toContain("Sign in with Google");
    expect(passkeyOnlyHtml).toContain("Sign in with a passkey to manage artifacts.");

    // Open-redirect next param is sanitized to "/" in data-next.
    const maliciousNextRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/login?next=//evil.example/steal"),
      env as never,
    );

    const maliciousHtml = await maliciousNextRes.text();
    expect(maliciousHtml).toContain('data-next="/"');
    expect(maliciousHtml).not.toContain("evil.example");

    // Dashboard HTML includes the Passkeys button and modal while keeping strict CSP.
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
    expect(dashHtml).toContain('id="passkeysPanel"');
    expect(dashHtml).toContain("/api/dashboard/passkeys");
    expect(dashHtml).toContain("/auth/passkeys/register/options");
  });

  test("serves /.well-known/assetlinks.json only on allowed hosts and fails closed when unset or invalid", async () => {
    const validStatements = JSON.stringify([
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "android_app",
          package_name: "com.pagebin.app",
          sha256_cert_fingerprints: ["AA:BB:CC"],
        },
      },
    ]);

    const { env: configuredEnv } = createWorkerEnv({
      PAGEBIN_ANDROID_ASSETLINKS: validStatements,
    });

    for (const host of ["https://admin.page-bin.com", "https://page-bin.com"]) {
      const res = await worker.fetch(
        new Request(`${host}/.well-known/assetlinks.json`),
        configuredEnv as never,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      expect(await res.json()).toEqual(JSON.parse(validStatements));
    }

    // Never served on *.pagebin-usercontent.com or api.page-bin.com.
    for (const host of [
      "https://abcdef0123456789abcdef0123456789.pagebin-usercontent.com",
      "https://api.page-bin.com",
    ]) {
      const res = await worker.fetch(
        new Request(`${host}/.well-known/assetlinks.json`),
        configuredEnv as never,
      );

      expect(res.status).toBe(404);
    }

    // Returns 404 when unset or invalid JSON.
    const { env: unsetEnv } = createWorkerEnv({ PAGEBIN_ANDROID_ASSETLINKS: undefined });

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/.well-known/assetlinks.json"),
          unsetEnv as never,
        )
      ).status,
    ).toBe(404);

    const { env: invalidEnv } = createWorkerEnv({ PAGEBIN_ANDROID_ASSETLINKS: "{not-an-array" });

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/.well-known/assetlinks.json"),
          invalidEnv as never,
        )
      ).status,
    ).toBe(404);
  });

  test("worker.scheduled prunes expired challenges under _auth/challenges/ and retains valid ones", async () => {
    const { bucket, env } = createWorkerEnv();

    const expiredKey = `${PASSKEYS_CHALLENGE_PREFIX}expired-challenge-id-0001.json`;
    const activeKey = `${PASSKEYS_CHALLENGE_PREFIX}active-challenge-id-0002.json`;

    const expiredRecord: StoredChallenge = {
      challenge: "expired-challenge",
      kind: "login",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    };

    const activeRecord: StoredChallenge = {
      challenge: "active-challenge",
      kind: "login",
      rpId: RP_ID,
      origin: ORIGIN,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    await bucket.put(expiredKey, JSON.stringify(expiredRecord));
    await bucket.put(activeKey, JSON.stringify(activeRecord));

    await worker.scheduled({} as ScheduledController, env as never, {} as ExecutionContext);

    expect(bucket.objects.has(expiredKey)).toBe(false);
    expect(bucket.objects.has(activeKey)).toBe(true);
  });

  test("derives exact android:apk-key-hash origins from PAGEBIN_ANDROID_ASSETLINKS and skips invalid statements", () => {
    const knownFingerprint =
      "00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F";

    const expectedOrigin = "android:apk-key-hash:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    expect(androidOriginsFromAssetLinks(undefined)).toEqual([]);
    expect(androidOriginsFromAssetLinks("   ")).toEqual([]);
    expect(androidOriginsFromAssetLinks("{not-json")).toEqual([]);

    const mixedConfig = JSON.stringify([
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "android_app",
          package_name: "com.pagebin.app",
          sha256_cert_fingerprints: [
            knownFingerprint,
            knownFingerprint.toLowerCase(),
            "AA:BB:CC",
            "ZZ:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F",
            123,
          ],
        },
      },
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "com.pagebin.other",
          sha256_cert_fingerprints: [
            "FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF:FF",
          ],
        },
      },
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "web",
          site: "https://admin.page-bin.com",
          package_name: "com.pagebin.web",
          sha256_cert_fingerprints: [
            "EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE:EE",
          ],
        },
      },
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "android_app",
          package_name: "   ",
          sha256_cert_fingerprints: [
            "DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD:DD",
          ],
        },
      },
    ]);

    expect(androidOriginsFromAssetLinks(mixedConfig)).toEqual([expectedOrigin]);
  });

  test("accepts allowlisted Android Credential Manager origins only for device login and rejects untrusted/session/registration Android origins", async () => {
    const allowedFingerprint =
      "00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F";

    const allowedAndroidOrigin = "android:apk-key-hash:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const otherAndroidOrigin = "android:apk-key-hash:__________________________________________8";

    const assetLinks = JSON.stringify([
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "android_app",
          package_name: "com.pagebin.app",
          sha256_cert_fingerprints: [allowedFingerprint],
        },
      },
    ]);

    const { env } = createWorkerEnv({
      PAGEBIN_ANDROID_ASSETLINKS: assetLinks,
    });

    const cookie = await mintAdminCookieHeader(env);
    const auth = await createVirtualAuthenticator(-7);

    // Registration with an Android origin fails closed with 401.
    const androidRegOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
          method: "POST",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    const androidRegRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-PageBin-Dashboard": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          challengeId: androidRegOpts.challengeId,
          name: "Android Attempt",
          response: await buildRegistrationResponse(auth, androidRegOpts.options.challenge, {
            origin: allowedAndroidOrigin,
          }),
        }),
      }),
      env as never,
    );

    expect(androidRegRes.status).toBe(401);

    // Register passkey cleanly from the HTTPS browser origin.
    const regOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
          method: "POST",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
            method: "POST",
            headers: {
              Cookie: cookie,
              "X-PageBin-Dashboard": "1",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              challengeId: regOpts.challengeId,
              name: "Shared Passkey",
              response: await buildRegistrationResponse(auth, regOpts.options.challenge),
            }),
          }),
          env as never,
        )
      ).status,
    ).toBe(201);

    const requestLoginChallenge = async (targetEnv: WorkerPasskeyEnv) =>
      (await (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/login/options", {
            method: "POST",
          }),
          targetEnv as never,
        )
      ).json()) as { challengeId: string; options: { challenge: string } };

    // 1. Device login with allowlisted Android origin succeeds (201 + pb_dev_ token).
    const okChallenge = await requestLoginChallenge(env);

    const okDeviceRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: okChallenge.challengeId,
          mode: "device",
          deviceName: "Pixel 9",
          response: await buildAuthenticationResponse(auth, okChallenge.options.challenge, {
            origin: allowedAndroidOrigin,
          }),
        }),
      }),
      env as never,
    );

    expect(okDeviceRes.status).toBe(201);

    const okDeviceBody = (await okDeviceRes.json()) as {
      token: string;
      record: PublicTokenRecord;
    };

    expect(okDeviceBody.token.startsWith("pb_dev_")).toBe(true);
    expect(okDeviceBody.record.name).toBe("Pixel 9");

    // 2. Same Android origin in session mode returns 401.
    const sessionChallenge = await requestLoginChallenge(env);

    const sessionAndroidRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: sessionChallenge.challengeId,
          mode: "session",
          response: await buildAuthenticationResponse(auth, sessionChallenge.options.challenge, {
            origin: allowedAndroidOrigin,
          }),
        }),
      }),
      env as never,
    );

    expect(sessionAndroidRes.status).toBe(401);

    // 3. Unlisted fingerprint returns 401 in device mode.
    const unlistedChallenge = await requestLoginChallenge(env);

    const unlistedRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: unlistedChallenge.challengeId,
          mode: "device",
          response: await buildAuthenticationResponse(auth, unlistedChallenge.options.challenge, {
            origin: otherAndroidOrigin,
          }),
        }),
      }),
      env as never,
    );

    expect(unlistedRes.status).toBe(401);

    // 4. Missing get_login_creds relation, web namespace, malformed fingerprint, unset, or invalid JSON all return 401.
    const rejectedConfigs: Array<string | undefined> = [
      JSON.stringify([
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: "com.pagebin.app",
            sha256_cert_fingerprints: [allowedFingerprint],
          },
        },
      ]),
      JSON.stringify([
        {
          relation: ["delegate_permission/common.get_login_creds"],
          target: {
            namespace: "web",
            package_name: "com.pagebin.app",
            sha256_cert_fingerprints: [allowedFingerprint],
          },
        },
      ]),
      JSON.stringify([
        {
          relation: ["delegate_permission/common.get_login_creds"],
          target: {
            namespace: "android_app",
            package_name: "com.pagebin.app",
            sha256_cert_fingerprints: ["AA:BB:CC"],
          },
        },
      ]),
      undefined,
      "{invalid-json",
    ];

    for (const rawConfig of rejectedConfigs) {
      const restrictedEnv: WorkerPasskeyEnv = {
        ...env,
        PAGEBIN_ANDROID_ASSETLINKS: rawConfig,
      };

      const challenge = await requestLoginChallenge(restrictedEnv);

      const res = await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/login/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            challengeId: challenge.challengeId,
            mode: "device",
            response: await buildAuthenticationResponse(auth, challenge.options.challenge, {
              origin: allowedAndroidOrigin,
            }),
          }),
        }),
        restrictedEnv as never,
      );

      expect(res.status).toBe(401);
    }
  });

  test("emitted dashboard and login inline scripts encode and decode base64url bytes cleanly", async () => {
    const { env } = createWorkerEnv();
    const cookie = await mintAdminCookieHeader(env);
    const auth = await createVirtualAuthenticator(-7);

    // Register one passkey so GET /auth/login emits its inline passkey script too.
    const regOpts = (await (
      await worker.fetch(
        new Request("https://admin.page-bin.com/auth/passkeys/register/options", {
          method: "POST",
          headers: { Cookie: cookie, "X-PageBin-Dashboard": "1" },
        }),
        env as never,
      )
    ).json()) as { challengeId: string; options: { challenge: string } };

    expect(
      (
        await worker.fetch(
          new Request("https://admin.page-bin.com/auth/passkeys/register/verify", {
            method: "POST",
            headers: {
              Cookie: cookie,
              "X-PageBin-Dashboard": "1",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              challengeId: regOpts.challengeId,
              name: "Browser Key",
              response: await buildRegistrationResponse(auth, regOpts.options.challenge),
            }),
          }),
          env as never,
        )
      ).status,
    ).toBe(201);

    const dashboardRes = await worker.fetch(
      new Request("https://admin.page-bin.com/", { headers: { Cookie: cookie } }),
      env as never,
    );

    expect(dashboardRes.status).toBe(200);
    const dashboardMarkup = await dashboardRes.text();

    const loginRes = await worker.fetch(
      new Request("https://admin.page-bin.com/auth/login"),
      env as never,
    );

    expect(loginRes.status).toBe(200);
    const loginMarkup = await loginRes.text();

    const sample = new Uint8Array([0xfb, 0xff, 0xfe, 0x01]);

    for (const markup of [dashboardMarkup, loginMarkup]) {
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(markup);

      expect(scriptMatch?.[1]).toBeDefined();
      const script = scriptMatch![1]!;

      // Confirm emitted script parses with valid JS syntax.
      expect(() => new Function(script)).not.toThrow();

      // Extract and execute the emitted bytesToB64u and b64uToBytes helpers directly.
      const encodeMatch = /function bytesToB64u\(bytes\) \{[\s\S]*?\n\s*\}/.exec(script);
      const decodeMatch = /function b64uToBytes\(value\) \{[\s\S]*?\n\s*\}/.exec(script);

      expect(encodeMatch?.[0]).toBeDefined();
      expect(decodeMatch?.[0]).toBeDefined();

      const runner = new Function(
        "input",
        `${encodeMatch![0]}\n${decodeMatch![0]}\nconst encoded = bytesToB64u(input); return { encoded, decoded: Array.from(b64uToBytes(encoded)) };`,
      ) as (input: Uint8Array) => { encoded: string; decoded: number[] };

      const result = runner(sample);

      expect(result.encoded).toBe("-__-AQ");
      expect(result.decoded).toEqual(Array.from(sample));
    }
  });
});
