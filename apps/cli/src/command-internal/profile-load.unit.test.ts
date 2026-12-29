import * as Platform from "../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import { loadProfile, type ProfileLoadError } from "./profile-load.ts";

const load = (token: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return (yield* loadProfile(token, fs)).apiUrl;
  }).pipe(Effect.provide(Platform.layer));

const loadError = (token: string) =>
  load(token).pipe(
    Effect.flip,
    Effect.map((error: ProfileLoadError) => error.message),
  );

const loadSuggestion = (token: string) =>
  load(token).pipe(
    Effect.flip,
    Effect.map((error: ProfileLoadError) => error.suggestion),
  );

/** A path named `name` in a fresh temp directory, removed when the test ends. */
const tempPath = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "supabase-profile-load-" }), name);
  });

const writeProfile = (name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* tempPath(name);
    yield* fs.writeFileString(filePath, content);
    return filePath;
  }).pipe(Effect.provide(Platform.layer));

describe("loadProfile", () => {
  it.effect("resolves built-in profile names case-insensitively", () =>
    Effect.gen(function* () {
      expect(yield* load("SUPABASE-LOCAL")).toBe("http://localhost:8080");
      expect(yield* load("supabase")).toBe("https://api.supabase.com");
      expect(yield* load("supabase-staging")).toBe("https://api.supabase.green");
      expect(yield* load("snap")).toBe("https://cloudapi.snap.com");
    }),
  );

  it.effect("fails an empty --profile= token with the search-mode error", () =>
    Effect.gen(function* () {
      expect(yield* loadError("")).toBe(`failed to read profile: no profile config file specified`);
    }),
  );

  it.effect("fails a value with no extension as an unknown profile name", () =>
    Effect.gen(function* () {
      // --profile --metadata-url …
      expect(yield* loadError("--metadata-url")).toBe(`unknown profile "--metadata-url"`);
      expect(yield* loadError("./profile")).toBe(
        `failed to read profile: unsupported config file type ""`,
      );
    }),
  );

  it.effect("treats a name every object inherits as an unknown profile, not a built-in", () =>
    Effect.gen(function* () {
      expect(yield* loadError("constructor")).toBe(`unknown profile "constructor"`);
    }),
  );

  it.effect("suggests the nearest built-in for an unknown profile name", () =>
    Effect.gen(function* () {
      const builtins =
        "Use a built-in profile (supabase, supabase-staging, supabase-local, snap) or a path to a " +
        ".yaml, .yml, or .json profile file.";
      expect(yield* loadSuggestion("supabse-staging")).toBe(
        `Did you mean "supabase-staging"? ${builtins}`,
      );
      expect(yield* loadSuggestion("staging")).toBe(`Did you mean "supabase-staging"? ${builtins}`);
      expect(yield* loadSuggestion("LOCAL")).toBe(`Did you mean "supabase-local"? ${builtins}`);
      expect(yield* loadSuggestion("production")).toBe(builtins);
    }),
  );

  it.effect("suggests YAML when a profile file does not parse", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile("profile.yaml", "name: [");
      expect(yield* loadError(file)).toMatch(/^failed to read profile: invalid config file: ./);
      expect(yield* loadError(file)).not.toContain("expected a YAML mapping");
      expect(yield* loadSuggestion(file)).toBe("Profile files must contain YAML or JSON.");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("fails on a path without a supported extension", () =>
    Effect.gen(function* () {
      expect(yield* loadError("profile.txt")).toBe(
        `failed to read profile: unsupported config file type "txt"`,
      );
    }),
  );

  it.effect("treats dot-files as having an extension (`.yml` IS extension `yml`)", () =>
    Effect.gen(function* () {
      const missing = yield* tempPath(".yml");
      expect(yield* loadError(missing)).toBe(
        `failed to read profile: open ${missing}: no such file or directory`,
      );
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("fails on a missing file with the open error", () =>
    Effect.gen(function* () {
      expect(yield* loadError("missing.yml")).toBe(
        `failed to read profile: open missing.yml: no such file or directory`,
      );
    }),
  );

  it.effect("fails on a directory with the read error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempPath("dir.yml");
      yield* fs.makeDirectory(dir);
      expect(yield* loadError(dir)).toBe(`failed to read profile: read ${dir}: is a directory`);
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("resolves a valid YAML profile to its api_url", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "valid.yml",
        [
          "name: harness",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      expect(yield* load(file)).toBe("http://127.0.0.1:44444");
    }),
  );

  it.effect(
    "accepts unvalidated docs_url and client_id strings and a regions list, and warns they are deprecated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* writeProfile(
          "ignored.yml",
          [
            "name: harness",
            "api_url: http://127.0.0.1:44444",
            "dashboard_url: http://127.0.0.1:44444/dashboard",
            "project_host: supabase.co",
            "docs_url: not a url",
            "client_id: not-a-uuid",
            "regions: [us-east-1]",
          ].join("\n"),
        );
        const profile = yield* loadProfile(file, fs);
        expect(profile.apiUrl).toBe("http://127.0.0.1:44444");
        expect(profile.warnings).toEqual([
          `Profile file ${file}: docs_url, client_id, regions are ignored and will be removed in v4. ` +
            "Delete them from the file.",
        ]);
        expect((yield* loadProfile("supabase", fs)).warnings).toEqual([]);
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("warns that extensions other than .yaml, .yml, and .json are deprecated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const body = [
        "name: harness",
        "api_url: http://127.0.0.1:44444",
        "dashboard_url: http://127.0.0.1:44444/dashboard",
        "project_host: supabase.co",
      ].join("\n");
      const toml = yield* writeProfile("profile.toml", body);
      expect((yield* loadProfile(toml, fs)).warnings).toEqual([
        `Profile file ${toml}: the .toml extension will not be accepted in v4. Rename the file ` +
          "to end in .yaml, .yml, or .json.",
      ]);
      for (const name of ["profile.yaml", "profile.yml", "profile.json"]) {
        const file = yield* writeProfile(name, body);
        expect((yield* loadProfile(file, fs)).warnings).toEqual([]);
      }
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("escapes control characters in the profile path a warning shows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* writeProfile(
        "line\nbreak.toml",
        [
          "name: harness",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      const [warning] = (yield* loadProfile(file, fs)).warnings;
      expect(warning).not.toContain("\n");
      expect(warning).toContain("line\\u000abreak.toml");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("accepts mixed-case keys case-insensitively", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* writeProfile(
        "mixed-case.yml",
        [
          "Name: harness",
          "API_URL: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "Project_Host: supabase.co",
        ].join("\n"),
      );
      const profile = yield* loadProfile(file, fs);
      expect(profile.apiUrl).toBe("http://127.0.0.1:44444");
      expect(profile.name).toBe("harness");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("returns the full endpoint set for built-in and YAML profiles", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const builtin = yield* loadProfile("supabase-staging", fs);
      expect(builtin.projectHost).toBe("supabase.red");
      expect(builtin.poolerHost).toBe("supabase.green");
      expect(builtin.dashboardUrl).toBe("https://supabase.green/dashboard");
      expect(builtin.source).toBe("builtin");
      // pooler_host is omitted below; it's optional and stays empty (disables the MITM
      // assertion).
      const file = yield* writeProfile(
        "endpoints.yml",
        [
          "name: harness",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: example.test",
        ].join("\n"),
      );
      const fromFile = yield* loadProfile(file, fs);
      expect(fromFile.projectHost).toBe("example.test");
      expect(fromFile.poolerHost).toBe("");
      expect(fromFile.dashboardUrl).toBe("http://127.0.0.1:44444/dashboard");
      expect(fromFile.source).toBe("file");
      const lookalike = yield* writeProfile(
        "lookalike.yml",
        [
          "name: supabase-staging",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: https://supabase.green/dashboard",
          "project_host: example.test",
        ].join("\n"),
      );
      expect((yield* loadProfile(lookalike, fs)).source).toBe("file");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("reports unknown keys LOWERCASED", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "bogus-upper.yml",
        [
          "name: harness",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
          "BOGUS_KEY: x",
        ].join("\n"),
      );
      expect(yield* loadError(file)).toContain("unknown keys: bogus_key");
    }),
  );

  it.effect("returns the profile name — the canonical built-in or the file's name field", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      expect((yield* loadProfile("SUPABASE-LOCAL", fs)).name).toBe("supabase-local");
      const file = yield* writeProfile(
        "named.yml",
        [
          "name: harness",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      expect((yield* loadProfile(file, fs)).name).toBe("harness");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("rejects unknown keys with a sorted unknown-keys line", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "extra-keys.yml",
        [
          "name: extra",
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
          "gotrue_url: http://127.0.0.1:44444/auth",
          "db_url: postgres://localhost:5432/db",
        ].join("\n"),
      );
      expect(yield* loadError(file)).toBe(
        "failed to parse profile:\nunknown keys: db_url, gotrue_url",
      );
    }),
  );

  it.effect("reports missing required fields one per line, in field order", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile("incomplete.yml", "name: incomplete\n");
      expect(yield* loadError(file)).toBe(
        [
          "invalid profile:",
          "api_url is required",
          "dashboard_url is required",
          "project_host is required",
        ].join("\n"),
      );
    }),
  );

  it.effect("reports a missing name (only) — required covers empty strings", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "noname.yml",
        [
          "api_url: http://127.0.0.1:44444",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      expect(yield* loadError(file)).toBe("invalid profile:\nname is required");
    }),
  );

  it.effect("weakly stringifies scalars, so `api_url: 123` fails http_url, not decoding", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "typebad.yml",
        [
          "name: t",
          "api_url: 123",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      expect(yield* loadError(file)).toBe("invalid profile:\napi_url must be an http(s) URL");
    }),
  );

  it.effect("validates the hostname_rfc1123 and http_url format tags", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "badhost.yml",
        [
          "name: t",
          "api_url: not-a-url",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: 'bad host!'",
        ].join("\n"),
      );
      expect(yield* loadError(file)).toBe(
        [
          "invalid profile:",
          "api_url must be an http(s) URL",
          "project_host must be a valid hostname",
        ].join("\n"),
      );
    }),
  );

  it.effect("fails a malformed YAML file closed with the parse-error prefix", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile("malformed.yml", "name: [broken\n  api_url");
      const message = yield* loadError(file);
      expect(message).toMatch(/^failed to read profile: invalid config file: /);
    }),
  );

  it.effect("fails closed on non-scalar values (array on a string field)", () =>
    Effect.gen(function* () {
      const file = yield* writeProfile(
        "arrayval.yml",
        [
          "name: t",
          "api_url: [http://a, http://b]",
          "dashboard_url: http://127.0.0.1:44444/dashboard",
          "project_host: supabase.co",
        ].join("\n"),
      );
      const message = yield* loadError(file);
      expect(message).toBe(
        'failed to parse profile:\napi_url: expected a string, got array: ["http://a","http://b"]',
      );
    }),
  );
});
