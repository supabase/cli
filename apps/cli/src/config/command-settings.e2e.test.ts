import * as Platform from "../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import { runSupabaseEffect, stripAnsi } from "../../tests/helpers/cli.ts";

const API_URL_WARNING =
  "WARN: SUPABASE_API_URL has no effect on CLI commands. To use another API, set " +
  "SUPABASE_PROFILE to a profile file.\n";

/** Real-subprocess proof that settings warnings reach stderr, once each, through the real Output. */
describe("command settings warnings", () => {
  const profileWithIgnoredKey = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-settings-warn-e2e-" });
    const profilePath = path.join(dir, "profile.yaml");
    yield* fs.writeFileString(
      profilePath,
      [
        "name: e2e",
        "api_url: https://api.example.test",
        "dashboard_url: https://dashboard.example.test",
        "project_host: example.test",
        "studio_image: studio:latest",
      ].join("\n"),
    );
    return profilePath;
  }).pipe(Effect.provide(Platform.layer));

  for (const format of ["text", "json"] as const) {
    it.live(`prints the profile and SUPABASE_API_URL warnings on stderr only (${format})`, () =>
      Effect.gen(function* () {
        const profilePath = yield* profileWithIgnoredKey;
        const { exitCode, stdout, stderr } = yield* runSupabaseEffect(
          ["projects", "list", "--output-format", format],
          {
            env: {
              SUPABASE_ACCESS_TOKEN: undefined,
              SUPABASE_PROFILE: profilePath,
              SUPABASE_API_URL: "https://api.example.test",
            },
          },
        );
        const err = stripAnsi(stderr);
        const profileWarning =
          `WARN: Profile file ${profilePath}: studio_image is ignored and will be removed in ` +
          "v4. Delete it from the file.\n";
        expect(err.split(profileWarning)).toHaveLength(2);
        expect(err.split(API_URL_WARNING)).toHaveLength(2);
        expect(stdout).not.toContain("WARN:");
        // The command fails only because no one is logged in, not because of the warnings.
        expect(exitCode).toBe(1);
        if (format === "json") {
          expect(JSON.parse(stdout)).toMatchObject({
            _tag: "Error",
            error: { code: "AccessTokenRequiredError" },
          });
        } else {
          expect(err).toContain("Access token not provided.");
        }
      }),
    );
  }
});
