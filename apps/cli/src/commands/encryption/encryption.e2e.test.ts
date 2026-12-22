import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import * as Platform from "../../shared/runtime/platform.ts";
import { makeTempHome, runSupabaseEffect } from "../../../tests/helpers/cli.ts";

const E2E_TIMEOUT_MS = 30_000;
const TEST_TOKEN = "sbp_" + "a".repeat(40);

describe("supabase encryption", () => {
  it.live(
    "sends the nonempty piped key in the update request",
    () =>
      Effect.gen(function* () {
        const home = yield* makeTempHome;
        const ref = "abcdefghijklmnopqrst";
        const key = "synthetic-piped-root-key";
        const bodies: unknown[] = [];
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                const path = new URL(request.url).pathname;
                if (request.method === "PUT" && path === `/v1/projects/${ref}/pgsodium`) {
                  bodies.push(await request.json());
                  return Response.json({ root_key: key });
                }
                if (request.method === "GET" && path === `/v1/projects/${ref}`)
                  return Response.json({ id: ref, ref, name: "Fixture" });
                return new Response(null, { status: 404 });
              },
            }),
          ),
          (s) => Effect.promise(() => s.stop(true)),
        );
        const profile = `${home.dir}/profile.yaml`;
        yield* (yield* FileSystem.FileSystem).writeFileString(
          profile,
          `name: encryption-e2e\napi_url: ${server.url.origin}\ndashboard_url: ${server.url.origin}\nproject_host: example.invalid\n`,
        );
        const result = yield* runSupabaseEffect(
          ["encryption", "update-root-key", `--remote=${ref}`, "--yes"],
          {
            cwd: home.dir,
            home: home.dir,
            stdin: `${key}\n`,
            env: {
              SUPABASE_ACCESS_TOKEN: TEST_TOKEN,
              SUPABASE_PROFILE: profile,
              DO_NOT_TRACK: "1",
            },
          },
        );
        expect(result.exitCode).toBe(0);
        expect(bodies).toEqual([{ root_key: key }]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "get-root-key without a resolvable project ref exits non-zero with the not-linked message",
    () =>
      Effect.gen(function* () {
        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["encryption", "get-root-key"],
          { env: { SUPABASE_ACCESS_TOKEN: TEST_TOKEN } },
        );
        expect(exitCode).not.toBe(0);
        expect(`${stdout}${stderr}`).toContain("Cannot find project ref");
      }),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "update-root-key with piped key but no resolvable ref exits non-zero",
    () =>
      Effect.gen(function* () {
        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["encryption", "update-root-key"],
          { env: { SUPABASE_ACCESS_TOKEN: TEST_TOKEN }, stdin: "newkey\n" },
        );
        expect(exitCode).not.toBe(0);
        expect(`${stdout}${stderr}`).toContain("Cannot find project ref");
      }),
    E2E_TIMEOUT_MS,
  );
});
