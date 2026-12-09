import { execFileSync } from "node:child_process";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { makeComputeProject, setupCompute } from "../../../../../tests/helpers/compute.ts";
import { computeMigrateFunctions } from "./migrate-functions.handler.ts";
import { ComputeMigrateFunctionsError } from "./migrate-functions.errors.ts";

const CONFIG = `# hand-written
project_id = "demo"

[functions.hello]
verify_jwt = true

[functions.webhook]
verify_jwt = false
entrypoint = "./functions/webhook/server.ts"

[functions.old]
enabled = false
`;

const FILES = {
  "supabase/config.toml": CONFIG,
  "supabase/functions/_shared/cors.ts": "export const cors = {};\n",
  "supabase/functions/hello/index.ts":
    'import { cors } from "../_shared/cors.ts";\nDeno.serve(() => new Response("hi", { headers: cors }));\n',
  "supabase/functions/hello/deno.json": "{}\n",
  "supabase/functions/webhook/server.ts": 'Deno.serve(() => new Response("ok"));\n',
  "supabase/functions/old/index.ts": 'Deno.serve(() => new Response("old"));\n',
};

const HELLO_COMPUTE = `[compute.hello]
runtime = "functions"
secrets_scope = "all"
exclude = [".env", ".env.*", ".git", "*.log"]
legacy_source_tree_bundling = true
verify_jwt = true
`;

const run = (names: ReadonlyArray<string>, dryRun = false) =>
  computeMigrateFunctions({ functionNames: [...names], dryRun });

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => {
      expect(error).toBeInstanceOf(ComputeMigrateFunctionsError);
      return error as ComputeMigrateFunctionsError;
    }),
  );

const git = (dir: string, ...args: Array<string>) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: dir,
    encoding: "utf8",
  });

describe("compute migrate-functions", () => {
  it.effect("moves a function, copies its shared files and records it as a compute", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject(FILES);
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run(["hello"]).pipe(Effect.provide(layer));

      const at = (relative: string) => path.join(repo.dir, ...relative.split("/"));
      expect(yield* fs.exists(at("supabase/functions/hello"))).toBe(false);
      expect(yield* fs.readFileString(at("supabase/compute/hello/index.ts"))).toBe(
        FILES["supabase/functions/hello/index.ts"],
      );
      expect(yield* fs.readFileString(at("supabase/compute/_shared/cors.ts"))).toBe(
        FILES["supabase/functions/_shared/cors.ts"],
      );
      expect(yield* fs.exists(at("supabase/functions/_shared/cors.ts"))).toBe(true);
      expect(yield* fs.readFileString(at("supabase/config.toml"))).toBe(
        `# hand-written
project_id = "demo"

[functions.webhook]
verify_jwt = false
entrypoint = "./functions/webhook/server.ts"

[functions.old]
enabled = false

${HELLO_COMPUTE}`,
      );
      expect(out.stdoutText).toContain("Moved supabase/functions/hello to supabase/compute/hello");
      expect(out.stdoutText).toContain("_shared/cors.ts");
      expect(out.stdoutText).toContain("An edit to one copy does not reach the other.");
      expect(out.stdoutText).toContain("compute does not verify JWTs yet");
      expect(out.stderrText).toContain("supabase compute push hello");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("records a non-default entrypoint as main, relative to the function's folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject(FILES);
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run(["webhook"]).pipe(Effect.provide(layer));

      const config = yield* fs.readFileString(path.join(repo.dir, "supabase", "config.toml"));
      expect(config).toContain(
        '[compute.webhook]\nruntime = "functions"\nsecrets_scope = "all"\nmain = "server.ts"\nexclude = [".env", ".env.*", ".git", "*.log"]\nverify_jwt = false\n',
      );
      expect(config).not.toContain("[functions.webhook]");
      expect(config).not.toContain("legacy_source_tree_bundling");
      expect(out.stdoutText).not.toContain("Check before you push");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("changes nothing on a dry run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject(FILES);
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run(["hello"], true).pipe(Effect.provide(layer));

      expect(yield* fs.readFileString(path.join(repo.dir, "supabase", "config.toml"))).toBe(CONFIG);
      expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
      expect(out.stdoutText).toContain("Dry run: nothing was changed.");
      expect(out.stdoutText).toContain(HELLO_COMPUTE);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reuses a shared copy an earlier migration made", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject({
        ...FILES,
        "supabase/functions/other/index.ts": 'import "../_shared/cors.ts";\n',
      });
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run(["hello"]).pipe(Effect.provide(layer));
      yield* run(["other"]).pipe(Effect.provide(layer));

      expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "other"))).toBe(true);
      expect(out.stdoutText.match(/Copied shared files/g)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a shared file whose copy in supabase/compute differs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject({
        ...FILES,
        "supabase/compute/_shared/cors.ts": "export const cors = { edited: true };\n",
      });
      const { layer } = setupCompute({ workdir: repo.dir });

      const error = yield* failure(run(["hello"]).pipe(Effect.provide(layer)));

      expect(error.detail).toContain("supabase/compute/_shared/cors.ts already exists");
      expect(yield* fs.exists(path.join(repo.dir, "supabase", "functions", "hello"))).toBe(true);
      expect(yield* fs.readFileString(path.join(repo.dir, "supabase", "config.toml"))).toBe(CONFIG);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("migrates every enabled function when none is named, skipping disabled ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject(FILES);
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run([]).pipe(Effect.provide(layer));

      const at = (relative: string) => path.join(repo.dir, ...relative.split("/"));
      expect(yield* fs.exists(at("supabase/compute/hello/index.ts"))).toBe(true);
      expect(yield* fs.exists(at("supabase/compute/webhook/server.ts"))).toBe(true);
      expect(yield* fs.exists(at("supabase/functions/old/index.ts"))).toBe(true);
      expect(yield* fs.exists(at("supabase/functions/_shared/cors.ts"))).toBe(true);
      expect(yield* fs.exists(at("supabase/compute/_shared/cors.ts"))).toBe(true);
      const config = yield* fs.readFileString(at("supabase/config.toml"));
      expect(config).toContain("[functions.old]\nenabled = false\n");
      expect(config).toContain("[compute.hello]");
      expect(config).toContain("[compute.webhook]");
      expect(out.stdoutText).toContain(
        "Left under [functions], disabled with enabled = false: old",
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("moves the rest of supabase/functions once no function is left there", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { "supabase/functions/old/index.ts": _old, ...files } = FILES;
      const repo = yield* makeComputeProject({
        ...files,
        "supabase/config.toml": CONFIG.replace("\n[functions.old]\nenabled = false\n", ""),
        "supabase/functions/_shared/unused.ts": "export {};\n",
      });
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run([]).pipe(Effect.provide(layer));

      const at = (relative: string) => path.join(repo.dir, ...relative.split("/"));
      expect(yield* fs.exists(at("supabase/functions"))).toBe(false);
      expect(yield* fs.exists(at("supabase/compute/_shared/cors.ts"))).toBe(true);
      expect(yield* fs.exists(at("supabase/compute/_shared/unused.ts"))).toBe(true);
      expect(out.stdoutText).toContain(
        "Moved the rest of supabase/functions into supabase/compute",
      );
      expect(out.stdoutText).toContain("Removed supabase/functions.");
      expect(out.stdoutText).not.toContain("An edit to one copy does not reach the other.");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "removes a shared original the last migration finds already copied, and stages it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { "supabase/functions/old/index.ts": _old, ...files } = FILES;
        const repo = yield* makeComputeProject({
          ...files,
          "supabase/config.toml": CONFIG.replace("\n[functions.old]\nenabled = false\n", ""),
        });
        git(repo.dir, "init", "-q");
        git(repo.dir, "add", "-A");
        git(repo.dir, "commit", "-qm", "init");
        const { layer, out } = setupCompute({ workdir: repo.dir });

        yield* run(["hello"]).pipe(Effect.provide(layer));
        git(repo.dir, "add", "-A");
        git(repo.dir, "commit", "-qm", "hello");
        yield* run(["webhook"]).pipe(Effect.provide(layer));

        expect(yield* fs.exists(path.join(repo.dir, "supabase", "functions"))).toBe(false);
        expect(out.stdoutText).toContain(
          "_shared/cors.ts (already in supabase/compute, original removed)",
        );
        const status = git(repo.dir, "status", "--porcelain");
        expect(status).toContain("D  supabase/functions/_shared/cors.ts");
        expect(status).toContain(
          "R  supabase/functions/webhook/server.ts -> supabase/compute/webhook/server.ts",
        );
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses to run bare when every function is disabled", () =>
    Effect.gen(function* () {
      const repo = yield* makeComputeProject({
        "supabase/config.toml": "[functions.old]\nenabled = false\n",
        "supabase/functions/old/index.ts": "Deno.serve(() => new Response());\n",
      });
      const { layer } = setupCompute({ workdir: repo.dir });

      const error = yield* failure(run([]).pipe(Effect.provide(layer)));

      expect(error.detail).toBe("Every function in supabase/functions is disabled: old.");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a disabled function, an unknown one and an occupied destination", () =>
    Effect.gen(function* () {
      const repo = yield* makeComputeProject({
        ...FILES,
        "supabase/compute/webhook/keep.txt": "mine\n",
      });
      const { layer } = setupCompute({ workdir: repo.dir });

      const disabled = yield* failure(run(["old"]).pipe(Effect.provide(layer)));
      expect(disabled.detail).toContain("disabled");
      const unknown = yield* failure(run(["nope"]).pipe(Effect.provide(layer)));
      expect(unknown.detail).toContain('There is no function "nope"');
      const occupied = yield* failure(run(["webhook"]).pipe(Effect.provide(layer)));
      expect(occupied.detail).toBe("supabase/compute/webhook already exists.");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("warns about what compute does not carry over", () =>
    Effect.gen(function* () {
      const repo = yield* makeComputeProject({
        ...FILES,
        "supabase/config.toml": `${CONFIG}
[functions.hello.env]
STRIPE_KEY = "env(STRIPE_KEY)"
`,
      });
      const { layer, out } = setupCompute({ workdir: repo.dir });

      yield* run(["hello"]).pipe(Effect.provide(layer));

      expect(out.stdoutText).toContain("[functions.hello.env] is dropped");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("moves with git, and refuses uncommitted changes to what it touches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* makeComputeProject(FILES);
      git(repo.dir, "init", "-q");
      git(repo.dir, "add", "-A");
      git(repo.dir, "commit", "-qm", "init");
      const { layer } = setupCompute({ workdir: repo.dir });

      yield* fs.writeFileString(
        path.join(repo.dir, "supabase", "functions", "hello", "index.ts"),
        "// edited\n",
      );
      const dirty = yield* failure(run(["hello"]).pipe(Effect.provide(layer)));
      expect(dirty.detail).toBe("supabase/functions has uncommitted changes.");

      git(repo.dir, "checkout", "--", "supabase");
      yield* run(["hello"]).pipe(Effect.provide(layer));
      expect(git(repo.dir, "status", "--porcelain")).toContain(
        "R  supabase/functions/hello/index.ts -> supabase/compute/hello/index.ts",
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
