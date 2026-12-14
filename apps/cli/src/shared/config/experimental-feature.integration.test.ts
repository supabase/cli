import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { withConfigEnv, withEmptyConfigEnv } from "../../../tests/helpers/command-mocks.ts";
import {
  type ExperimentalFeature,
  readExperimentalFeatureConfig,
  resolveExperimentalFeature,
} from "./experimental-feature.ts";

const features: ReadonlyArray<ExperimentalFeature> = ["compute", "stack", "warehouse"];

describe("experimental gate set to env(NAME)", () => {
  it.effect.each(features)("resolves %s like a literal boolean", (feature) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-experimental-env-" });
      yield* fs.makeDirectory(path.join(root, "supabase"));
      yield* fs.writeFileString(
        path.join(root, "supabase/config.toml"),
        `[experimental.${feature}]\nenabled = "env(GATE_SWITCH)"\n`,
      );
      const resolve = (env: Record<string, string>) =>
        withEmptyConfigEnv(
          withConfigEnv(
            env,
            resolveExperimentalFeature({
              feature,
              configValue: readExperimentalFeatureConfig({ feature, args: [], cwd: root }),
            }),
          ),
        );

      expect(yield* resolve({ GATE_SWITCH: "true" })).toBe(true);
      expect(yield* resolve({})).toBe(false);
      yield* fs.writeFileString(path.join(root, "supabase/.env"), "GATE_SWITCH=true\n");
      expect(yield* resolve({})).toBe(true);
      expect(yield* resolve({ GATE_SWITCH: "false" })).toBe(false);
      expect(yield* resolve({ GATE_SWITCH: "yes" })).toBe(false);
      expect(yield* resolve({ GATE_SWITCH: "" })).toBe(false);
      // A malformed file fails the whole read, so `true` proves the shell value skipped it.
      yield* fs.writeFileString(path.join(root, "supabase/.env"), 'A="unterminated\n');
      expect(yield* resolve({ GATE_SWITCH: "true" })).toBe(true);
      expect(yield* resolve({})).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
