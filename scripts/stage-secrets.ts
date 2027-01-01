import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const MIN_SESSION_SECRET_BYTES = 32;

const CAPABILITY_KEY_BYTES = 32;

export interface StageSecrets {
  publishToken: string;
  sessionSecret: string;
  // Encrypts viewer tokens for dashboard link recovery; without it /open answers 409.
  capabilityKey: string;
}

export interface StageEnv extends StageSecrets {
  endpoint: string;
}

export interface ParsedStageEnv {
  env: StageEnv;
  // True when an env file from before the capability key gets a newly generated one.
  addedCapabilityKey: boolean;
}

// direnv can export production PageBin credentials; children see only the stage's own.
export const PAGEBIN_SHELL_KEYS = [
  "PAGEBIN_ENDPOINT",
  "PAGEBIN_PUBLISH_TOKEN",
  "PAGEBIN_SESSION_SECRET",
  "PAGEBIN_CAPABILITY_KEY",
];

export function stagesDir(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");

  return join(stateHome, "pagebin", "stages");
}

export function stageEnvPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(stagesDir(env), `${name}.env`);
}

export function generateCapabilityKey(): string {
  return randomBytes(CAPABILITY_KEY_BYTES).toString("base64url");
}

export function generateStageSecrets(): StageSecrets {
  return {
    publishToken: `stage-${randomBytes(24).toString("base64url")}`,
    sessionSecret: randomBytes(32).toString("base64url"),
    capabilityKey: generateCapabilityKey(),
  };
}

export function isCapabilityKey(value: string): boolean {
  return (
    /^[A-Za-z0-9_-]+$/.test(value) &&
    Buffer.from(value, "base64url").byteLength === CAPABILITY_KEY_BYTES
  );
}

export function parseStageEnv(contents: string): ParsedStageEnv | null {
  const values = new Map<string, string>();

  for (const line of contents.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());

    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }

  const endpoint = values.get("PAGEBIN_ENDPOINT") ?? "";
  const publishToken = values.get("PAGEBIN_PUBLISH_TOKEN") ?? "";
  const sessionSecret = values.get("PAGEBIN_SESSION_SECRET") ?? "";
  const storedKey = values.get("PAGEBIN_CAPABILITY_KEY") ?? "";

  if (!endpoint || !publishToken || Buffer.byteLength(sessionSecret) < MIN_SESSION_SECRET_BYTES) {
    return null;
  }

  const addedCapabilityKey = !isCapabilityKey(storedKey);
  const capabilityKey = addedCapabilityKey ? generateCapabilityKey() : storedKey;

  return { env: { endpoint, publishToken, sessionSecret, capabilityKey }, addedCapabilityKey };
}

export function formatStageEnv(name: string, env: StageEnv): string {
  return `${[
    `# Written by \`bun run stage:up\`; points the checkout CLI at the "${name}" Worker Preview.`,
    "# PAGEBIN_SESSION_SECRET is kept so re-running stage:up does not sign anyone out, and",
    "# PAGEBIN_CAPABILITY_KEY so links published to this Preview stay recoverable.",
    `PAGEBIN_ENDPOINT=${env.endpoint}`,
    `PAGEBIN_PUBLISH_TOKEN=${env.publishToken}`,
    `PAGEBIN_SESSION_SECRET=${env.sessionSecret}`,
    `PAGEBIN_CAPABILITY_KEY=${env.capabilityKey}`,
  ].join("\n")}\n`;
}

export interface PreviewSecrets {
  PAGEBIN_PUBLISH_TOKEN: string;
  PAGEBIN_SESSION_SECRET: string;
  PAGEBIN_CAPABILITY_KEY: string;
}

export function previewSecrets(secrets: StageSecrets): PreviewSecrets {
  return {
    PAGEBIN_PUBLISH_TOKEN: secrets.publishToken,
    PAGEBIN_SESSION_SECRET: secrets.sessionSecret,
    PAGEBIN_CAPABILITY_KEY: secrets.capabilityKey,
  };
}
