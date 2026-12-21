import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { runSupabaseEffect } from "../../../../tests/helpers/cli.ts";
import { HelpSearchResult } from "./search.result.ts";

const E2E_TIMEOUT_MS = 30_000;

// Every proxied request fails: nothing listens on the discard port.
const REFUSING_PROXY = "http://127.0.0.1:9";

describe("supabase help search", () => {
  it.live(
    "ranks branches create first for a task, with no network",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "sb-help-search-e2e-" });

        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["help", "search", "create", "a", "preview", "branch", "--output-format", "json"],
          {
            cwd,
            env: {
              // Leave the upgrade notice on, so a release lookup would surface here.
              SUPABASE_NO_UPDATE_NOTIFIER: undefined,
              HTTPS_PROXY: REFUSING_PROXY,
              HTTP_PROXY: REFUSING_PROXY,
            },
          },
        );

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        const result = yield* Schema.decodeEffect(Schema.fromJsonString(HelpSearchResult))(stdout);
        expect(result.matches[0]?.path).toEqual(["branches", "create"]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    E2E_TIMEOUT_MS,
  );
});
