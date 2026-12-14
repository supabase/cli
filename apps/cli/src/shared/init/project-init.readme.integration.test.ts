import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";

import { mockOutput, mockStdin, mockTty } from "../../../tests/helpers/mocks.ts";
import { initProject } from "./project-init.ts";

const makeTempProjectDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "supabase-init-readme-" }),
);

function runInit(cwd: string, force = false) {
  const out = mockOutput({ format: "text", interactive: false });
  const layer = Layer.mergeAll(out.layer, mockTty(), mockStdin(false), NodeServices.layer);
  return initProject({
    cwd,
    force,
    useOrioledb: false,
    interactive: false,
    yes: false,
    withVscodeSettings: false,
    withIntellijSettings: false,
  }).pipe(Effect.provide(layer));
}

describe("initProject README", () => {
  it.effect("writes the README on a fresh init", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempProjectDir;

      const result = yield* runInit(cwd);

      expect(result.created).toBe(true);
      const readme = yield* fs.readFileString(path.join(cwd, "supabase", "README.md"));
      expect(readme).toMatch(/^# Supabase\n/);
      expect(readme).toContain("supabase --help");
      expect(readme).toContain("https://supabase.com/docs/guides/local-development");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an existing README when re-initializing with --force", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempProjectDir;
      const readmePath = path.join(cwd, "supabase", "README.md");
      const configPath = path.join(cwd, "supabase", "config.jsonc");
      yield* fs.makeDirectory(path.join(cwd, "supabase"), { recursive: true });
      yield* fs.writeFileString(configPath, "{}\n");
      yield* fs.writeFileString(readmePath, "# My project notes\n");

      yield* runInit(cwd, true);

      expect(yield* fs.readFileString(configPath)).not.toBe("{}\n");
      expect(yield* fs.readFileString(readmePath)).toBe("# My project notes\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a dangling README symlink without writing through it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempProjectDir;
      const target = path.join(cwd, "outside.md");
      const readmePath = path.join(cwd, "supabase", "README.md");
      yield* fs.makeDirectory(path.join(cwd, "supabase"), { recursive: true });
      yield* fs.symlink(target, readmePath);

      const result = yield* runInit(cwd);

      expect(result.created).toBe(true);
      expect(yield* fs.exists(path.join(cwd, "supabase", "config.jsonc"))).toBe(true);
      expect(yield* fs.exists(target)).toBe(false);
      expect(yield* fs.readLink(readmePath)).toBe(target);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes no README when an initialized project is left alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempProjectDir;
      yield* fs.makeDirectory(path.join(cwd, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "supabase", "config.jsonc"), "{}\n");

      const result = yield* runInit(cwd);

      expect(result.created).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "supabase", "README.md"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
