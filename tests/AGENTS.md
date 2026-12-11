# Tests

- Spawn the CLI asynchronously, as the harness in `cli.test.ts` does. `spawnSync` blocks the event loop that the in-process fake Worker (`Bun.serve`) runs on, and the test deadlocks.
- Pass an explicit `--endpoint` on every spawned CLI and point `PAGEBIN_CONFIG` at a throwaway path, as the top of `cli.test.ts` does. Otherwise the CLI falls back to `~/.config/pagebin/env`, which targets production.
- The update endpoint treats a missing `Content-Length` header as over the size limit, so hand-rolled probe requests set it explicitly.
