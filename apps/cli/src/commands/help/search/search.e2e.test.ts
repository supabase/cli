import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { runSupabaseEffect } from "../../../../tests/helpers/cli.ts";
import { HelpSearchResult } from "./search.result.ts";

const E2E_TIMEOUT_MS = 30_000;

/** A proxy on a loopback port that counts every connection and closes it at once. */
const countingProxy = Effect.acquireRelease(
  Effect.sync(() => {
    const seen = { connections: 0 };
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          seen.connections += 1;
          socket.end();
        },
        data() {},
      },
    });
    return { listener, seen, url: `http://127.0.0.1:${listener.port}` };
  }),
  ({ listener }) => Effect.sync(() => listener.stop(true)),
);

describe("supabase help search", () => {
  it.live(
    "ranks branches create first for a task without opening a network connection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "sb-help-search-e2e-" });
        const proxy = yield* countingProxy;

        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["help", "search", "create", "a", "preview", "branch", "--output-format", "json"],
          {
            cwd,
            env: {
              // Leave the upgrade notice on, so a release lookup would reach the proxy.
              SUPABASE_NO_UPDATE_NOTIFIER: undefined,
              HTTPS_PROXY: proxy.url,
              HTTP_PROXY: proxy.url,
            },
          },
        );

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(proxy.seen.connections).toBe(0);
        const result = yield* Schema.decodeEffect(Schema.fromJsonString(HelpSearchResult))(stdout);
        expect(result.matches[0]?.path).toEqual(["branches", "create"]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    E2E_TIMEOUT_MS,
  );
});
