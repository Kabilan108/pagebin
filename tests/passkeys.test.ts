import { describe, expect, test } from "bun:test";

import {
  PASSKEYS_CHALLENGE_PREFIX,
  PASSKEYS_STORE_KEY,
  PasskeyError,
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
  type StoredChallenge,
} from "../worker/passkeys";

interface StoredObject {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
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

  async get(key: string): Promise<{
    key: string;
    etag: string;
    size: number;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  } | null> {
    const entry = this.objects.get(key);

    if (!entry) return null;

    const bytes = entry.bytes.slice();

    return {
      key,
      etag: entry.etag,
      size: bytes.byteLength,
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }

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
