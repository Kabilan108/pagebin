import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareBundle, sendBundle } from "../src/file-upload";

test("includes only explicit directories, preserves names, and rejects symlink escapes and collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "pagebin-bundle-"));

  try {
    await mkdir(join(root, "pictures"));
    await mkdir(join(root, "other"));
    await mkdir(join(root, "other", "pictures"));
    await writeFile(join(root, "index.html"), '<img src="pictures/a b.png">');
    await writeFile(join(root, "pictures", "a b.png"), new Uint8Array([0, 255]));
    await writeFile(join(root, "private.txt"), "excluded");
    await writeFile(join(root, "other", "pictures", "a b.png"), "duplicate");
    const bundle = await prepareBundle(join(root, "index.html"), [join(root, "pictures")]);
    expect(bundle.files.map((file) => file.path)).toEqual(["index.html", "pictures/a b.png"]);
    const again = await prepareBundle(join(root, "index.html"), [join(root, "pictures")]);
    expect(again.sha256).toBe(bundle.sha256);
    await expect(
      prepareBundle(join(root, "index.html"), [
        join(root, "pictures"),
        join(root, "other", "pictures"),
      ]),
    ).rejects.toThrow("duplicate");
    await symlink(join(root, "private.txt"), join(root, "pictures", "escape.txt"));
    await expect(prepareBundle(join(root, "index.html"), [join(root, "pictures")])).rejects.toThrow(
      "symlinks",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sends review mode and reissue in the staged upload session request", async () => {
  const root = await mkdtemp(join(tmpdir(), "pagebin-bundle-session-"));
  const sessions: unknown[] = [];

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);

      if (pathname === "/api/uploads") {
        sessions.push(await request.json());

        return Response.json({
          id: "abcdefghijklmnop",
          sessionId: "session-id-12345",
          missing: [],
        });
      }

      return Response.json({ committed: true });
    },
  });

  try {
    await writeFile(join(root, "index.html"), "<h1>bundle</h1>");
    const bundle = await prepareBundle(join(root, "index.html"), []);

    await sendBundle(server.url.origin, "publish-token", bundle, {
      sandbox: "standard",
      review: true,
      reviewMode: "shared",
      attributes: {},
    });
    await sendBundle(server.url.origin, "publish-token", bundle, {
      id: "abcdefghijklmnop",
      review: true,
      reviewMode: "owner",
      reissue: true,
      attributes: {},
    });

    expect(sessions).toMatchObject([
      { sandbox: "standard", review: true, reviewMode: "shared" },
      { id: "abcdefghijklmnop", review: true, reviewMode: "owner", reissue: true },
    ]);
    expect(sessions[0]).not.toHaveProperty("reissue");
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
