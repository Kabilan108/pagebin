import { createHash } from "node:crypto";

const RESERVED_STAGE_NAMES = new Set(["prod", "production", "main"]);

// A Preview URL label is `<name>-<worker>`, and DNS labels stop at 63 characters.
const MAX_STAGE_NAME_LENGTH = 40;

const HASH_LENGTH = 6;

export const STAGE_NAME_REFUSED_EXIT_CODE = 3;

/** Maps a branch name or requested stage name to the DNS-safe Preview name. */
export function stageName(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (slug.length <= MAX_STAGE_NAME_LENGTH) return slug;

  const hash = createHash("sha256").update(input).digest("hex").slice(0, HASH_LENGTH);
  const head = slug.slice(0, MAX_STAGE_NAME_LENGTH - HASH_LENGTH - 1).replace(/-+$/, "");

  return `${head}-${hash}`;
}

/** Returns why a Preview name is not allowed, or null when it is. */
export function stageNameRefusal(name: string): string | null {
  if (!name) return "the name has no letters or digits";

  if (RESERVED_STAGE_NAMES.has(name)) return `"${name}" is reserved for production`;

  return null;
}

if (import.meta.main) {
  const input = process.argv[2];

  if (input === undefined) {
    console.error("Usage: bun scripts/stage-name.ts <branch-or-name>");
    process.exit(1);
  }

  const name = stageName(input);
  const refusal = stageNameRefusal(name);

  if (refusal) {
    console.error(`stage-name: ${refusal}`);
    process.exit(STAGE_NAME_REFUSED_EXIT_CODE);
  }

  console.log(name);
}
