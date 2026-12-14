import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { respondToComplete } from "../../../cli/complete.ts";
import { rootCommandForFeatures } from "../../../cli/root.ts";
import { resolveTracesEnabled } from "./traces-backend.ts";
import { withConfigEnv } from "../../../../tests/helpers/command-mocks.ts";
import { ExperimentalFeatureFlagError } from "../../../shared/config/experimental-feature.ts";

type ResolveInput = Parameters<typeof resolveTracesEnabled>[0] & {
  readonly env: Readonly<Record<string, string>>;
};

const resolve = ({ env, ...input }: ResolveInput) =>
  withConfigEnv(env, resolveTracesEnabled(input)).pipe(Effect.provide(NodeServices.layer));

const project = Effect.fnUntraced(function* (files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-traces-routing-" });
  for (const [relative, content] of Object.entries(files)) {
    const path = pathService.join(root, relative);
    yield* fs.makeDirectory(pathService.dirname(path), { recursive: true });
    yield* fs.writeFileString(path, content);
  }
  return root;
});

describe("resolveTracesEnabled", () => {
  it.effect("uses environment overrides without reading configuration", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve({
          args: ["traces"],
          cwd: "/missing",
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "1" },
        }),
      ).toBe(true);
      expect(
        yield* resolve({
          args: ["traces"],
          cwd: "/missing",
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "0" },
        }),
      ).toBe(false);
    }),
  );

  it.effect("reads JSON and prefers it over TOML", () => {
    return Effect.gen(function* () {
      const root = yield* project({
        "supabase/config.toml": "[experimental.traces]\nenabled = false\n",
        "supabase/config.json": '{"experimental":{"traces":{"enabled":true}}}',
      });
      expect(yield* resolve({ args: ["traces"], cwd: root, env: {} })).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.effect("reads a true TOML setting and lets explicit env values override it", () =>
    Effect.gen(function* () {
      const root = yield* project({
        "supabase/config.toml": "[experimental.traces]\nenabled = true\n",
      });
      expect(yield* resolve({ args: ["traces"], cwd: root, env: {} })).toBe(true);
      expect(
        yield* resolve({
          args: ["traces"],
          cwd: root,
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "0" },
        }),
      ).toBe(false);
      expect(
        yield* resolve({
          args: ["traces"],
          cwd: root,
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "1" },
        }),
      ).toBe(true);
      const disabledConfig = yield* project({
        "supabase/config.toml": "[experimental.traces]\nenabled = false\n",
      });
      expect(yield* resolve({ args: ["traces"], cwd: disabledConfig, env: {} })).toBe(false);
      expect(
        yield* resolve({
          args: ["traces"],
          cwd: disabledConfig,
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "1" },
        }),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores an invalid stack setting when reading traces", () =>
    Effect.gen(function* () {
      const root = yield* project({
        "supabase/config.toml":
          '[experimental]\nstack = "yes"\n\n[experimental.traces]\nenabled = true\n',
      });
      expect(yield* resolve({ args: ["traces"], cwd: root, env: {} })).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finds a JSON-only ancestor and respects explicit workdirs", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* project({
        "supabase/config.json": '{"experimental":{"traces":{"enabled":true}}}',
      });
      const child = path.join(root, "nested");
      yield* fs.makeDirectory(child);
      const explicit = yield* project({
        "supabase/config.toml": "[experimental.traces]\nenabled = false\n",
      });
      expect(yield* resolve({ args: ["traces"], cwd: child, env: {} })).toBe(true);
      expect(yield* resolve({ args: ["traces", "--workdir", explicit], cwd: child, env: {} })).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.effect("fails closed for malformed files and types invalid env values", () => {
    return Effect.gen(function* () {
      const root = yield* project({ "supabase/config.json": '{"experimental":{"traces":"yes"}}' });
      const malformed = yield* project({ "supabase/config.toml": "[experimental\ntraces = true" });
      expect(yield* resolve({ args: ["traces"], cwd: root, env: {} })).toBe(false);
      expect(yield* resolve({ args: ["traces"], cwd: malformed, env: {} })).toBe(false);
      const error = yield* resolve({
        args: ["traces"],
        cwd: "/missing",
        env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "invalid" },
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ExperimentalFeatureFlagError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.effect.each([
    ["functions", "list"],
    ["logs", "--remote", "--sql", "select 1"],
  ])("ignores traces configuration for unrelated commands %j", (args) =>
    Effect.gen(function* () {
      expect(
        yield* resolve({
          args,
          cwd: "/missing",
          env: { SUPABASE_EXPERIMENTAL_TRACES_ENABLED: "invalid" },
        }),
      ).toBe(false);
    }),
  );

  it.effect("returns false without a project or override", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ args: ["traces"], cwd: "/missing", env: {} })).toBe(false);
    }),
  );

  it.effect("skips filesystem work for version requests", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ args: ["--version"], cwd: "/missing", env: {} })).toBe(false);
    }),
  );

  it.effect.each([
    [],
    ["--help"],
    ["--output-format", "json", "--help"],
    ["__complete", "tra"],
    ["__completeNoDesc", "tra"],
  ])("exposes traces for root/help/completion args %j", (args) =>
    Effect.gen(function* () {
      const root = yield* project({
        "supabase/config.toml": "[experimental.traces]\nenabled = true\n",
      });
      const enabled = yield* resolve({ args, cwd: root, env: {} });
      const completion = respondToComplete(rootCommandForFeatures({ tracesEnabled: enabled }), [
        "__complete",
        "tra",
      ]);
      expect(enabled).toBe(true);
      expect(completion?.candidates).toContainEqual(expect.objectContaining({ name: "traces" }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("hides the traces command when disabled", () => {
    const disabled = respondToComplete(rootCommandForFeatures({ tracesEnabled: false }), [
      "__complete",
      "traces",
      "",
    ]);
    expect(disabled?.candidates ?? []).toHaveLength(0);
  });
});
