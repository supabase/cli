import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Path } from "effect";

import { withConfigEnv } from "../../../../tests/helpers/command-mocks.ts";
import { commandTreeFor } from "../../../../tests/helpers/command-flags.ts";
import { resolveEnvironmentsEnabled } from "./env-backend.ts";

const ENV_NAME = "SUPABASE_EXPERIMENTAL_ENVIRONMENTS_ENABLED";

const resolve = ({
  env,
  ...input
}: Parameters<typeof resolveEnvironmentsEnabled>[0] & {
  readonly env: Readonly<Record<string, string>>;
}) => withConfigEnv(env, resolveEnvironmentsEnabled(input)).pipe(Effect.provide(BunServices.layer));

const project = Effect.fnUntraced(function* (configToml: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-env-routing-" });
  yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });
  yield* fs.writeFileString(path.join(root, "supabase", "config.toml"), configToml);
  return root;
});

describe("resolveEnvironmentsEnabled", () => {
  it.effect("is off unless the shell or project config opts in", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ args: ["env", "set"], cwd: "/missing", env: {} })).toBe(false);
      expect(
        yield* resolve({ args: ["env", "set"], cwd: "/missing", env: { [ENV_NAME]: "1" } }),
      ).toBe(true);
    }),
  );

  it.effect("reads the project config and lets the shell override it", () =>
    Effect.gen(function* () {
      const root = yield* project("[experimental.environments]\nenabled = true\n");
      expect(yield* resolve({ args: ["env", "set"], cwd: root, env: {} })).toBe(true);
      expect(yield* resolve({ args: ["env", "set"], cwd: root, env: { [ENV_NAME]: "0" } })).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("does not resolve the flag for other command families", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve({ args: ["secrets", "set"], cwd: "/missing", env: { [ENV_NAME]: "1" } }),
      ).toBe(false);
    }),
  );

  it.effect("rejects a non-boolean shell value on env paths", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        resolve({ args: ["env", "set"], cwd: "/missing", env: { [ENV_NAME]: "maybe" } }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe("env command registration", () => {
  it("adds the env family to the command tree only when enabled", () => {
    expect(commandTreeFor({}).has("env set")).toBe(false);
    expect(commandTreeFor({ environmentsEnabled: true }).has("env set")).toBe(true);
  });
});
