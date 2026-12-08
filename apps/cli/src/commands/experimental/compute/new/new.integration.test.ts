import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, FileSystem, Path, PlatformError, Predicate, Schema } from "effect";
import { parseJsonc } from "@supabase/config/internal";
import * as SmolToml from "smol-toml";
import {
  COMPUTE_PROJECT_REF,
  makeComputeProject,
  setupCompute,
} from "../../../../../tests/helpers/compute.ts";
import {
  ComputeAlreadyConfiguredError,
  ComputeConfigWriteUnsafeError,
} from "../../../../shared/compute/compute-config.ts";
import {
  InvalidComputeNameError,
  InvalidComputeSourceError,
  MissingComputeNameError,
  ComputeDirectoryExistsError,
  ComputeMigrateFunctionNotFoundError,
  ComputeMigrateNoFunctionsError,
  ComputeMigrateRuntimeConflictError,
} from "../../../../shared/compute/compute.errors.ts";
import {
  COMPUTE_RUNTIME_EXCLUSIONS,
  type ComputeRuntime,
} from "../../../../shared/compute/compute-runtimes.ts";
import { resolveWorkdir } from "../../../../config/command-settings.layer.ts";
import { COMPUTE_STACKS } from "../../../../shared/compute/compute-stacks.ts";
import { computeNew } from "./new.handler.ts";
import { ComputeNewWorkdirError } from "./new.errors.ts";
import type { ComputeNewFlags } from "./new.command.ts";

const CONFIG_WITH_COMMENTS = `# hand-written, and it should stay that way
project_id = "demo"

[functions.hello]
verify_jwt = false
`;

/**
 * The `exclude = [...]` line `new` writes for a runtime, derived from the runtime's own list
 * rather than restated: which patterns a runtime chooses is asserted where the patterns are
 * matched, and the claim here is only that the list reaches `config.toml` as a TOML array.
 */
function excludeLine(runtime: ComputeRuntime): string {
  const patterns = COMPUTE_RUNTIME_EXCLUSIONS[runtime];
  return patterns.length === 0
    ? ""
    : `exclude = [${patterns.map((pattern) => `"${pattern}"`).join(", ")}]\n`;
}

function flags(overrides: Partial<ComputeNewFlags> = {}): ComputeNewFlags {
  return {
    name: Option.some("api"),
    runtime: Option.none(),
    size: Option.none(),
    exposure: Option.none(),
    instances: Option.none(),
    source: Option.none(),
    secretsScope: Option.none(),
    secretsScopeCustom: Option.none(),
    remote: Option.none(),
    projectRef: Option.none(),
    experimentalMigrateFromFunctions: false,
    function: [],
    ...overrides,
  };
}

function writeDenied(target: string) {
  return Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "writeFileString",
      pathOrDescriptor: target,
    }),
  );
}

const project = Effect.fnUntraced(function* (files: Readonly<Record<string, string>> = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* makeComputeProject({
    "supabase/config.toml": CONFIG_WITH_COMMENTS,
    ...files,
  });
  return {
    dir: repo.dir,
    config: fs.readFileString(path.join(repo.dir, "supabase", "config.toml")),
  };
});

describe("compute new", () => {
  it.effect("scaffolds the runtime's starter files and records the choice", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));

        const computeDir = path.join(repo.dir, "supabase", "compute", "api");
        expect(yield* fs.exists(path.join(computeDir, "index.mjs"))).toBe(true);
        expect(yield* repo.config).toBe(
          `${CONFIG_WITH_COMMENTS}\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "all"\n${excludeLine(
            "node",
          )}`,
        );

        // Declarative line first, then the detail rows, then the next step —
        // the shape `functions new` established.
        expect(out.stdoutText).toContain("Created new Compute at supabase/compute/api");
        expect(out.stdoutText).toContain("Runtime");
        // The deploy hint is a success trailer, which lands on stderr.
        expect(out.stderrText).toContain("supabase compute push api");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
  it.effect("asks for the name when the command line carries none", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        promptTextResponses: ["orders"],
        promptSelectResponses: ["node", "2gb"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.none() }));

        expect(out.promptTextCalls.map((call) => call.message)).toEqual([
          "What should this compute be called?",
        ]);
        expect(
          yield* fs.exists(path.join(repo.dir, "supabase", "compute", "orders", "index.mjs")),
        ).toBe(true);
        expect(yield* repo.config).toContain("[compute.orders]");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The prompt is the last place a mistyped or taken name can be corrected
  // without ending the run, so it refuses both there rather than after asking.
  it.effect("refuses a bad or already-recorded name at the name prompt", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({
        "supabase/config.toml": `${CONFIG_WITH_COMMENTS}\n[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\n`,
      });
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        promptTextResponses: ["orders"],
        promptSelectResponses: ["node", "2gb"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.none() }));

        const validate = out.promptTextCalls[0]?.opts?.validate;
        expect(validate).toBeDefined();
        expect(validate?.("My_Compute")).toContain("lowercase letters");
        expect(validate?.("api")).toContain("already configured");
        expect(validate?.("orders")).toBeUndefined();
        expect(
          yield* fs.exists(path.join(repo.dir, "supabase", "compute", "orders", "index.mjs")),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { label: "not interactive", setup: { interactive: false } },
    // Stdout is a TTY, but claimed by the payload, so a prompt would corrupt it.
    { label: "-o json", setup: { outputFlag: "json" as const } },
    // `printf 'orders\n' | supabase compute new`: stdout is still a
    // terminal, so `output.interactive` on its own would have fed the pipe
    // straight into the name prompt instead of taking this documented path.
    { label: "piped stdin", setup: { stdinIsTty: false } },
  ])("refuses a bare new when there is nowhere to ask ($label)", ({ setup }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        // An answer is waiting, so a prompt would succeed rather than fail some
        // other way.
        promptTextResponses: ["orders"],
        ...setup,
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(flags({ name: Option.none() })).pipe(Effect.flip);

        expect(error).toBeInstanceOf(MissingComputeNameError);
        if (!(error instanceof MissingComputeNameError)) {
          return yield* Effect.die("expected MissingComputeNameError");
        }
        // The retry has to name the path the command is actually registered at;
        // `supabase compute new` requires an explicit compute name.
        expect(error.suggestion).toContain("supabase compute new");
        expect(out.promptTextCalls).toEqual([]);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("prompts for runtime, size, exposure and secrets scope when none is given", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        promptSelectResponses: ["node", "4gb", "private"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        expect(out.promptSelectCalls.map((call) => call.message)).toEqual([
          "Which runtime should this compute use?",
          "Which instance size should this compute use?",
          "Should this compute be reachable from the internet?",
          "Which secrets should be available for this compute?",
        ]);
        expect(yield* repo.config).toContain('runtime = "node"');
        expect(yield* repo.config).toContain('size = "4gb"');
        expect(yield* repo.config).toContain('exposure = "private"');
        expect(
          yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api", "index.mjs")),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The whole reason `new` records it: `push` sends a complete spec every time,
  // so an entry with no `exposure` is deployed public by the next bare `push`.
  // Recording the answer is what makes a private compute stay private.
  it.effect("records the chosen exposure so a later push keeps it", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ exposure: Option.some("private") }));

        expect(yield* repo.config).toContain('exposure = "private"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The count a scaffold cannot guess: `--instances` has no prompt, so it is
  // recorded when given and left out when not.
  it.effect("records an instance count that differs from the default", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ instances: Option.some(3) }));

        // Bare, not quoted: the config schema types `instances` as a number, so a
        // quoted count would render a config.toml that no longer loads.
        expect(yield* repo.config).toContain("instances = 3");
        expect(yield* repo.config).not.toContain('instances = "3"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The end-to-end proof that the count is written as a number: the config
  // schema types `instances` as one, so a quoted `"3"` renders a config.toml
  // that no longer decodes — which only shows up on the *next* load, not on the
  // write that caused it. Scaffolding a second compute is that next load.
  it.effect("writes a count the config loader can read back", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), instances: Option.some(3) }));
        yield* computeNew(flags({ name: Option.some("web") }));

        expect(yield* repo.config).toContain("instances = 3");
        expect(yield* repo.config).toContain("[compute.web]");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Zero is an explicit count — it scales the compute to nothing — not an absent
  // one, so it has to survive the "only record a non-default" rule.
  it.effect("records a zero instance count", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ instances: Option.some(0) }));

        expect(yield* repo.config).toContain("instances = 0");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // An absent `instances` and `instances = 1` mean the same thing to `push`, so
  // the scaffold does not commit a line that says nothing.
  it.effect("writes no instance count when nothing names one", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags());

        expect(yield* repo.config).not.toContain("instances");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("writes no instance count when the default is named explicitly", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ instances: Option.some(1) }));

        expect(yield* repo.config).not.toContain("instances");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Written even when it is the default, the same way `runtime` and `size` are:
  // an absent key and `public` mean the same thing to `push` today, but only the
  // written one survives a change of default.
  it.effect("records the default exposure when nothing names one", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir, format: "json" });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        expect(yield* repo.config).toContain('exposure = "public"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Written even when it is the default, the same way `runtime` and `size
  it.effect("records the default secrets scope when nothing names one", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir, format: "json" });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        expect(yield* repo.config).toContain('secrets_scope = "all"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("records a secrets scope that differs from the default", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ secretsScope: Option.some("supabase") }));

        expect(yield* repo.config).toContain('secrets_scope = "supabase"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("records custom secrets scope as array", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({ secretsScopeCustom: Option.some(["STRIPE_KEY", "ANTHROPIC_KEY"]) }),
        );

        expect(yield* repo.config).toContain('secrets_scope = ["STRIPE_KEY", "ANTHROPIC_KEY"]');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Written into config.toml rather than applied invisibly at push time, so the list is
  // visible and editable and `push` needs no built-in defaults of its own.
  describe("the chosen runtime's default exclude patterns", () => {
    it.effect.each(["node", "deno", "dockerfile"] as const)(
      "records the %s runtime's own list",
      (runtime) =>
        Effect.gen(function* () {
          const repo = yield* project();
          const { layer } = setupCompute({ workdir: repo.dir });

          return yield* Effect.gen(function* () {
            yield* computeNew(flags({ runtime: Option.some(runtime) }));

            expect(yield* repo.config).toContain(excludeLine(runtime).trimEnd());
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    // The written entry has to be loadable, or the scaffold leaves behind a project whose
    // config nothing can read — the patterns are quoted strings in a TOML array, which is
    // exactly the shape a hand-rolled renderer gets wrong.
    it.effect("writes them as a list the config loader reads back", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer } = setupCompute({ workdir: repo.dir });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ runtime: Option.some("node") }));

          expect(SmolToml.parse(yield* repo.config)).toMatchObject({
            compute: { api: { exclude: [...COMPUTE_RUNTIME_EXCLUSIONS.node] } },
          });
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("reports them alongside the compute's other dials", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupCompute({ workdir: repo.dir });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ runtime: Option.some("node") }));

          expect(out.stdoutText).toContain("Excluded");
          expect(out.stdoutText).toContain(".env");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });

  // The runtime and size prompts do have defaults to fall back on, so a piped
  // stdin must leave them unasked rather than consuming the pipe.
  it.effect("takes the defaults without prompting when stdin is piped", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        stdinIsTty: false,
        promptSelectResponses: ["node", "4gb", "private"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        expect(out.promptSelectCalls).toEqual([]);
        expect(yield* repo.config).toContain('runtime = "deno"');
        expect(yield* repo.config).toContain('size = "2gb"');
        expect(yield* repo.config).toContain('exposure = "public"');
        expect(yield* repo.config).toContain('secrets_scope = "all"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("falls back to the defaults without prompting when not interactive", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir, format: "json" });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        expect(out.promptSelectCalls).toHaveLength(0);
        expect(yield* repo.config).toContain('runtime = "deno"');
        expect(yield* repo.config).toContain('size = "2gb"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A second `new` for the same name is refused rather than re-recorded. Changing
  // a compute that exists is a `config.toml` edit, and the file is the user's.
  it.effect("refuses a name that config.toml already records", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({
            name: Option.some("api"),
            runtime: Option.some("deno"),
            size: Option.some("4gb"),
            exposure: Option.some("public"),
            secretsScope: Option.some("all"),
          }),
        );
        const recorded = yield* repo.config;

        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeAlreadyConfiguredError);
        // Refused before anything was asked, and the entry is byte-identical.
        expect(out.promptSelectCalls).toHaveLength(0);
        expect(yield* repo.config).toBe(recorded);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Refused whichever way the entry happens to be written — the decoded config
  // is what answers "does this exist", so no TOML shape matters here.
  it.effect.each(['compute.api.runtime = "node"', "[compute.api]"])(
    "refuses an entry recorded as %s",
    (entry) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const config = `project_id = "demo"\n\n${entry}\n`;
        const repo = yield* project({ "supabase/config.toml": config });
        const { layer } = setupCompute({ workdir: repo.dir });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(
            flags({ name: Option.some("api"), runtime: Option.some("node") }),
          ).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeAlreadyConfiguredError);
          expect(yield* repo.config).toBe(config);
          // Nothing scaffolded either.
          expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads a JSON-only ancestor config and refuses a name it already records", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const created = yield* makeComputeProject({
        "supabase/config.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          project_id: "demo",
          compute: { api: { runtime: "node", size: "2gb" } },
        }),
      });
      const sub = path.join(created.dir, "nested", "dir");
      yield* fs.makeDirectory(sub, { recursive: true });
      const resolved = yield* resolveWorkdir(Option.none(), Option.none(), sub, path);
      const { layer } = setupCompute({
        workdir: resolved.workdir,
        explicitWorkdir: resolved.explicit,
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("deno") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeAlreadyConfiguredError);
        // Nothing was scaffolded at the subdirectory either.
        expect(yield* fs.exists(path.join(sub, "supabase"))).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "does not refuse the same name when --workdir is explicit (writer and reader agree on the same root)",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const created = yield* makeComputeProject({
          "supabase/config.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            {
              project_id: "demo",
              compute: { api: { runtime: "node", size: "2gb" } },
            },
          ),
        });
        const sub = path.join(created.dir, "nested", "dir");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { layer } = setupCompute({ workdir: sub, explicitWorkdir: true });

        return yield* Effect.gen(function* () {
          // An explicit workdir never climbs for either the reader or the
          // writer, so the ancestor's config.json is invisible to both — this
          // is the established bare-directory scaffold, unaffected by the fix.
          yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("deno") }));
          expect(yield* fs.exists(path.join(sub, "supabase", "config.toml"))).toBe(true);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("records a --source compute relative to the project root", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({
            name: Option.some("api"),
            runtime: Option.some("node"),
            source: Option.some("packages/api"),
          }),
        );

        expect(yield* fs.exists(path.join(repo.dir, "packages", "api", "index.mjs"))).toBe(true);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
        expect(yield* repo.config).toContain('source = "packages/api"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a --source outside the directories a compute may own", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "README.md": "keep me", "src/app.ts": "keep me too" });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        for (const source of [".", "..", "supabase", "supabase/functions"]) {
          const error = yield* computeNew(
            flags({
              name: Option.some("api"),
              runtime: Option.some("node"),
              source: Option.some(source),
            }),
          ).pipe(Effect.flip);

          expect(error).toBeInstanceOf(InvalidComputeSourceError);
        }

        // Nothing was written: the resolver refused before any directory was created.
        expect(yield* fs.exists(path.join(repo.dir, "README.md"))).toBe(true);
        expect(yield* fs.exists(path.join(repo.dir, "src", "app.ts"))).toBe(true);
        expect(yield* repo.config).toContain("project_id");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
  it.effect("scaffolds in a directory that has no Supabase project yet", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const created = yield* makeComputeProject();
      const { layer, out } = setupCompute({ workdir: created.dir, explicitWorkdir: true });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));

        const computeDir = path.join(created.dir, "supabase", "compute", "api");
        expect(yield* fs.exists(path.join(computeDir, "index.mjs"))).toBe(true);
        expect(yield* fs.readFileString(path.join(created.dir, "supabase", "config.toml"))).toBe(
          `[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "all"\n${excludeLine("node")}`,
        );
        // An EXPLICIT --workdir has no cwd-relative reading, so the success
        // message names the absolute path rather than a project-root-relative one.
        expect(out.stdoutText).toContain(`Created new Compute at ${computeDir}`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a destination that already has something in it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/compute/api/leftover.txt": "old" });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeDirectoryExistsError);
        expect(
          yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api", "leftover.txt")),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Scaffolding into an empty directory is fine — it is only a destination with
  // contents that is refused.
  it.effect("scaffolds into a directory that exists but is empty", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      yield* fs.makeDirectory(path.join(repo.dir, "supabase", "compute", "api"), {
        recursive: true,
      });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));

        expect(
          yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api", "index.mjs")),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("tells the user how to proceed when the destination is occupied", () =>
    Effect.gen(function* () {
      const repo = yield* project({ "supabase/compute/api/leftover.txt": "old" });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeDirectoryExistsError);
        // No flag to suggest any more, so the advice has to be actionable on its own.
        const suggestion = error instanceof ComputeDirectoryExistsError ? error.suggestion : "";
        expect(suggestion).toContain("Remove");
        expect(suggestion).not.toContain("--force");
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("rejects a name that could not become a hostname", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(flags({ name: Option.some("My_Compute") })).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(InvalidComputeNameError);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
  it.effect("keeps stdout parseable under -o json", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir, outputFlag: "json" });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ runtime: Option.some("node") }));

        const payload: unknown = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          out.stdoutText,
        );
        // Every dial the scaffold settled, not just the two it is named for: a
        // caller reading this payload is deciding what to deploy, and an omitted
        // `exposure` or `instances` reads as "unknown" rather than as the default
        // the run actually chose.
        expect(payload).toMatchObject({
          compute_name: "api",
          runtime: "node",
          size: "2gb",
          vcpu: 1,
          exposure: "public",
          secrets_scope: "all",
          instances: 1,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The count and the exposure are recorded sparsely — `instances` is left out
  // of config.toml at the default — so the payload is the only place a caller
  // can read what this scaffold will actually deploy as.
  it.effect("reports the chosen exposure, secrets scope and count under -o json", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir, outputFlag: "json" });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({
            runtime: Option.some("node"),
            exposure: Option.some("private"),
            secretsScopeCustom: Option.some(["STRIPE_KEY", "ANTHROPIC_KEY"]),
            instances: Option.some(3),
          }),
        );

        expect(
          yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(out.stdoutText),
        ).toMatchObject({
          exposure: "private",
          secrets_scope: ["STRIPE_KEY", "ANTHROPIC_KEY"],
          instances: 3,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("shows the exposure, secrets scope and declared count in the details block", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({
            runtime: Option.some("node"),
            exposure: Option.some("private"),
            secretsScope: Option.some("none"),
            instances: Option.some(3),
          }),
        );

        // `Access`, the way `compute status` and `push` label the same field.
        expect(out.stdoutText).toContain("Access");
        expect(out.stdoutText).toContain("private");

        // `Secrets Scope`, the way `compute status` and `push` label the same field.
        expect(out.stdoutText).toContain("Secrets Scope");
        expect(out.stdoutText).toContain("none");

        // `declared`, because nothing is running yet — a bare count would read as
        // a live tally.
        expect(out.stdoutText).toContain("3 declared");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Why the config edit is planned before the starter files are written: this
  // failure is knowable up front, and discovering it afterwards would leave a
  // scaffold on disk that nothing records.
  it.effect("writes no scaffold at all when the config edit cannot be made", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({
        "supabase/config.toml": 'project_id = "demo"\n\ncompute.api.runtime = "node"\n',
      });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("deno") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeAlreadyConfiguredError);
        // No directory, and config.toml exactly as it was.
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
        expect(yield* repo.config).toBe('project_id = "demo"\n\ncompute.api.runtime = "node"\n');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([false, true])(
    "takes the scaffold back when config.toml cannot be written (destination already there: %s)",
    (destinationExisted) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const computeDir = path.join(repo.dir, "supabase", "compute", "api");
        if (destinationExisted) yield* fs.makeDirectory(computeDir, { recursive: true });
        const { layer } = setupCompute({ workdir: repo.dir });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(
            flags({ name: Option.some("api"), runtime: Option.some("node") }),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFileString: (target, data, options) =>
                path.basename(target) === "config.toml"
                  ? writeDenied(target)
                  : fs.writeFileString(target, data, options),
            }),
            Effect.flip,
          );

          expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
          expect(yield* fs.exists(computeDir)).toBe(destinationExisted);
          if (destinationExisted) expect(yield* fs.readDirectory(computeDir)).toEqual([]);
          expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);

          yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));
          expect(yield* fs.exists(path.join(computeDir, "index.mjs"))).toBe(true);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("takes back the starters it wrote when a later one cannot be written", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const computeDir = path.join(repo.dir, "supabase", "compute", "api");
      const starters = Object.keys(COMPUTE_STACKS.dockerfile);
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("dockerfile") }),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (target, data, options) =>
              path.basename(target) === starters.at(-1)
                ? writeDenied(target)
                : fs.writeFileString(target, data, options),
          }),
          Effect.flip,
        );

        expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
        expect(yield* fs.exists(computeDir)).toBe(false);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);

        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("dockerfile") }));
        expect((yield* fs.readDirectory(computeDir)).toSorted()).toEqual(starters.toSorted());
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("keeps a file that lands in the destination before the config write fails", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const computeDir = path.join(repo.dir, "supabase", "compute", "api");
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") })).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (target, data, options) =>
              path.basename(target) === "config.toml"
                ? fs
                    .writeFileString(path.join(computeDir, "notes.txt"), "mine\n")
                    .pipe(Effect.andThen(writeDenied(target)))
                : fs.writeFileString(target, data, options),
          }),
          Effect.flip,
        );

        expect(yield* fs.readDirectory(computeDir)).toEqual(["notes.txt"]);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("leaves a dangling symlink at the destination in place", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const computeDir = path.join(repo.dir, "supabase", "compute", "api");
      const target = path.join(repo.dir, "supabase", "compute", "missing");
      yield* fs.makeDirectory(path.dirname(computeDir), { recursive: true });
      yield* fs.symlink(target, computeDir);
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(Predicate.isTagged(error, "PlatformError")).toBe(true);
        expect(yield* fs.readLink(computeDir)).toBe(target);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { file: "config.json", source: '{"project_id":"demo"}\n' },
    { file: "config.jsonc", source: '// keep me\n{"project_id":"demo",}\n' },
  ])("records the entry in $file and keeps its comments", ({ file, source }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* makeComputeProject({ [`supabase/${file}`]: source });
      const { layer } = setupCompute({ workdir: repo.dir });
      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));
        const written = yield* fs.readFileString(path.join(repo.dir, "supabase", file));
        const parsed = parseJsonc(written) as { compute: Record<string, { runtime: string }> };
        expect(parsed.compute["api"]?.runtime).toBe("node");
        if (file === "config.jsonc") expect(written).toContain("// keep me");
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "config.toml"))).toBe(false);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("names the entry in JSON terms when the compute is already in config.json", () =>
    Effect.gen(function* () {
      const repo = yield* makeComputeProject({
        "supabase/config.json": '{"project_id":"demo","compute":{"api":{"runtime":"node"}}}\n',
      });
      const { layer } = setupCompute({ workdir: repo.dir });
      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(ComputeAlreadyConfiguredError);
        expect(error).toMatchObject({ suggestion: expect.stringContaining("Edit compute.api in") });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // `settings.workdir` is already an authoritative project root, so the config
  // loader must not climb out of it. Without `search: false` it does: the entry
  // is appended to the *ancestor's* config.toml recording `source =
  // "supabase/compute/api"`, which resolves against the ancestor root to a
  // directory the scaffold never created, while the scaffold itself lands under
  // the workdir. Both sides have to name the same project.
  it.effect("records the compute in --workdir's own project, not an ancestor's", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "bare-dir/.keep": "" });
      const workdir = path.join(repo.dir, "bare-dir");
      const { layer } = setupCompute({ workdir });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api"), runtime: Option.some("node") }));

        // The ancestor project is untouched.
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);

        // The workdir got both the entry and the scaffold it points at.
        expect(yield* fs.readFileString(path.join(workdir, "supabase", "config.toml"))).toBe(
          `[compute.api]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "all"\n${excludeLine("node")}`,
        );
        expect(
          yield* fs.exists(path.join(workdir, "supabase", "compute", "api", "index.mjs")),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A sealed inline `[compute]` cannot be extended by appending a table, and
  // the name is absent from the decoded section, so the already-configured
  // check does not fire. Parsing the plan is what refuses it — before the
  // scaffold is written, like every other refusal here.
  it.effect("writes no scaffold when [compute] is a sealed inline table", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const before = 'project_id = "demo"\n\ncompute = { web = { runtime = "node" } }\n';
      const repo = yield* project({ "supabase/config.toml": before });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeConfigWriteUnsafeError);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
        expect(yield* repo.config).toBe(before);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A plain file must not read as an empty directory: that fails with a bare
  // EEXIST from `makeDirectory` instead of naming what is in the way.
  it.effect("refuses a plain file at the destination", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "supabase/compute/api": "not a directory" });
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({ name: Option.some("api"), runtime: Option.some("node") }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeDirectoryExistsError);
        expect(yield* fs.readFileString(path.join(repo.dir, "supabase", "compute", "api"))).toBe(
          "not a directory",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // A relative `--source` is something typed at a shell prompt, so it means
  // what it would mean to the shell: relative to where you are.
  it.effect("resolves a relative --source against the directory it was typed in", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project({ "apps/web/.keep": "" });
      const { layer } = setupCompute({
        workdir: repo.dir,
        cwd: path.join(repo.dir, "apps", "web"),
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(
          flags({
            name: Option.some("api"),
            runtime: Option.some("node"),
            source: Option.some("generated"),
          }),
        );

        expect(yield* fs.exists(path.join(repo.dir, "apps", "web", "generated", "index.mjs"))).toBe(
          true,
        );
        expect(yield* fs.exists(path.join(repo.dir, "generated"))).toBe(false);
        // Persisted project-root-relative, with forward slashes on every platform.
        expect(yield* repo.config).toContain('source = "apps/web/generated"');
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // Clack writes its prompt UI to stdout with no stream override, and `-o json`
  // leaves `output.format` as `text` — so a prompt lands in front of the payload
  // exactly as the notices did.
  it.effect("does not prompt under -o json, so stdout stays parseable", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        outputFlag: "json",
        // Answers are available, so a prompt would succeed and corrupt stdout
        // rather than fail the test some other way.
        promptSelectResponses: ["node", "4gb"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags({ name: Option.some("api") }));

        const payload: unknown = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          out.stdoutText,
        );
        // The defaults stand, because there was nowhere to ask.
        expect(payload).toMatchObject({ runtime: "deno", size: "2gb" });
        expect(out.promptSelectCalls).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // The prompts only ever offer values this CLI knows, so an unrecognized answer
  // means the prompt layer handed back something off-menu. Recording it verbatim
  // would put a runtime into config.toml that `push` then refuses; the default
  // is the one answer that still scaffolds something deployable.
  it.effect("falls back to the defaults when a prompt answers off-menu", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        promptSelectResponses: ["cobol", "colossal", "sideways"],
      });

      return yield* Effect.gen(function* () {
        yield* computeNew(flags());

        expect(yield* repo.config).toContain(`runtime = "deno"`);
        expect(yield* repo.config).toContain(`size = "2gb"`);
        expect(yield* repo.config).toContain(`exposure = "public"`);
        expect(yield* repo.config).toContain(`secrets_scope = "all"`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses --source pointed at the project config file", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir });

      return yield* Effect.gen(function* () {
        const error = yield* computeNew(
          flags({
            name: Option.some("api"),
            runtime: Option.some("node"),
            source: Option.some(path.join("supabase", "config.toml")),
          }),
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(InvalidComputeSourceError);
        // The config survived, which is the whole point.
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  // CLI-2285 regression: before this fix, a typo'd/nonexistent --workdir
  // reached `fs.makeDirectory(destination, { recursive: true })` below with no
  // prior existence check, silently scaffolding a fresh
  // supabase/compute/<name>/ tree (plus a new config.toml) at the wrong path.
  // `validateWorkdirIsDirectory` must now fail first, before anything on
  // disk changes.
  it.effect(
    "fails without scaffolding anything when --workdir names a directory that does not exist at all",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const badWorkdir = path.join(repo.dir, "does-not-exist");
        const { layer } = setupCompute({ workdir: badWorkdir, explicitWorkdir: true });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(flags()).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeNewWorkdirError);
          expect(error).toMatchObject({
            message: expect.stringContaining("failed to change workdir: chdir"),
          });

          // The critical safety assertion: nothing was scaffolded at the bad
          // path, and the ancestor project's own config is untouched.
          expect(yield* fs.exists(path.join(badWorkdir, "supabase"))).toBe(false);
          expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  describe("--experimental-migrate-from-functions", () => {
    const functionsRoute = `/v1/projects/${COMPUTE_PROJECT_REF}/functions`;

    const remoteFunction = (slug: string, overrides: Record<string, unknown> = {}) => ({
      id: `id-${slug}`,
      slug,
      name: slug,
      status: "ACTIVE",
      version: 3,
      created_at: 1,
      updated_at: 2,
      verify_jwt: true,
      entrypoint_path: "file:///src/index.ts",
      ...overrides,
    });

    /** A function body download: metadata naming the entrypoint, then its single source file. */
    const bodyResponse = (source: string, extraFiles: Readonly<Record<string, string>> = {}) => {
      const boundary = "migrate-test";
      return {
        status: 200,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        raw: [
          `--${boundary}`,
          'Content-Disposition: form-data; name="metadata"',
          "Content-Type: application/json",
          "",
          JSON.stringify({ entrypoint_path: "source/index.ts" }),
          `--${boundary}`,
          'Content-Disposition: form-data; name="file"; filename="source/index.ts"',
          "",
          source,
          ...Object.entries(extraFiles).flatMap(([name, contents]) => [
            `--${boundary}`,
            `Content-Disposition: form-data; name="file"; filename="source/${name}"`,
            "",
            contents,
          ]),
          `--${boundary}--`,
          "",
        ].join("\r\n"),
      };
    };

    it.effect("downloads every function into the compute and records what it serves", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const { layer, out } = setupCompute({
          workdir: repo.dir,
          routes: {
            [`GET ${functionsRoute}`]: {
              status: 200,
              body: [
                remoteFunction("hello"),
                remoteFunction("webhook", { verify_jwt: false, version: 7 }),
              ],
            },
            [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const hello = 1;"),
            [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const webhook = 1;"),
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(
            flags({ experimentalMigrateFromFunctions: true, runtime: Option.some("deno") }),
          );

          const computeDir = path.join(repo.dir, "supabase", "compute", "api");
          expect(
            yield* fs.readFileString(path.join(computeDir, "functions", "hello", "index.ts")),
          ).toBe("export const hello = 1;");
          expect(yield* fs.exists(path.join(computeDir, "index.ts"))).toBe(true);
          expect(yield* fs.exists(path.join(computeDir, "main.ts"))).toBe(true);

          const manifest: unknown = yield* Schema.decodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )(yield* fs.readFileString(path.join(computeDir, "functions.json")));
          expect(manifest).toEqual({
            functions: {
              hello: {
                name: "hello",
                entrypoint: "functions/hello/index.ts",
                verify_jwt: true,
                version: 3,
              },
              webhook: {
                name: "webhook",
                entrypoint: "functions/webhook/index.ts",
                verify_jwt: false,
                version: 7,
              },
            },
          });
          expect(yield* repo.config).toContain(`[compute.api]\nruntime = "deno"`);
          expect(out.stdoutText).toContain("hello, webhook");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    const threeFunctions = {
      [`GET ${functionsRoute}`]: {
        status: 200,
        body: [remoteFunction("all"), remoteFunction("hello"), remoteFunction("webhook")],
      },
      [`GET ${functionsRoute}/all/body`]: bodyResponse("export const a = 1;"),
      [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const h = 1;"),
      [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const w = 1;"),
    };

    const servedSlugs = (computeDir: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const manifest = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ functions: Schema.Record(Schema.String, Schema.Unknown) }),
          ),
        )(yield* fs.readFileString(path.join(computeDir, "functions.json")));
        return Object.keys(manifest.functions);
      });

    it.effect("migrates only the functions named with --function, matching slugs literally", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const { layer, out } = setupCompute({ workdir: repo.dir, routes: threeFunctions });

        return yield* Effect.gen(function* () {
          yield* computeNew(
            flags({ experimentalMigrateFromFunctions: true, function: ["all", "hello"] }),
          );

          const computeDir = path.join(repo.dir, "supabase", "compute", "api");
          expect(yield* servedSlugs(computeDir)).toEqual(["all", "hello"]);
          expect(yield* fs.exists(path.join(computeDir, "functions", "webhook"))).toBe(false);
          expect(out.promptMultiSelectCalls).toEqual([]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a --function the project has not deployed, before writing anything", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const { layer } = setupCompute({ workdir: repo.dir, routes: threeFunctions });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(
            flags({ experimentalMigrateFromFunctions: true, function: ["hello", "nope"] }),
          ).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeMigrateFunctionNotFoundError);
          expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("offers a searchable picker and migrates the picked functions", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const repo = yield* project();
        const { layer, out } = setupCompute({
          workdir: repo.dir,
          routes: threeFunctions,
          promptMultiSelectResponses: [["webhook"]],
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ experimentalMigrateFromFunctions: true }));

          const call = out.promptMultiSelectCalls[0];
          expect(call?.behavior?.searchable).toBe(true);
          expect(call?.options.map((option) => option.value)).toEqual([
            "*",
            "all",
            "hello",
            "webhook",
          ]);
          expect(yield* servedSlugs(path.join(repo.dir, "supabase", "compute", "api"))).toEqual([
            "webhook",
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("migrates everything when the picker's all entry is chosen", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const repo = yield* project();
        const { layer } = setupCompute({
          workdir: repo.dir,
          routes: threeFunctions,
          promptMultiSelectResponses: [["*"]],
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ experimentalMigrateFromFunctions: true }));

          expect(yield* servedSlugs(path.join(repo.dir, "supabase", "compute", "api"))).toEqual([
            "all",
            "hello",
            "webhook",
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("scopes each function's own imports and rewrites the import map path", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const bundled = "file:///tmp/user_fn_x_1/source/supabase/functions/a";
        const { layer } = setupCompute({
          workdir: repo.dir,
          routes: {
            [`GET ${functionsRoute}`]: {
              status: 200,
              body: [
                remoteFunction("a", {
                  entrypoint_path: `${bundled}/index.ts`,
                  import_map_path: `${bundled}/deno.json`,
                }),
                remoteFunction("b"),
                remoteFunction("c"),
              ],
            },
            [`GET ${functionsRoute}/a/body`]: bodyResponse("export {};", {
              "deno.json": `{"imports":{"lib":"npm:ms@1","@/":"./src/"}}`,
            }),
            // No path recorded remotely: the config beside the entrypoint is still picked up.
            [`GET ${functionsRoute}/b/body`]: bodyResponse("export {};", {
              "deno.jsonc": `{ // v2\n "imports": { "lib": "npm:ms@2" } }`,
            }),
            [`GET ${functionsRoute}/c/body`]: bodyResponse("export {};"),
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ experimentalMigrateFromFunctions: true }));

          const computeDir = path.join(repo.dir, "supabase", "compute", "api");
          const read = (name: string) =>
            fs
              .readFileString(path.join(computeDir, name))
              .pipe(
                Effect.flatMap(
                  Schema.decodeEffect(
                    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any)),
                  ),
                ),
              );

          const manifest = yield* read("functions.json");
          expect(manifest["functions"]).toMatchObject({
            a: { import_map_path: "functions/a/deno.json" },
            b: { import_map_path: "functions/b/deno.jsonc" },
          });
          expect(manifest["functions"].c).not.toHaveProperty("import_map_path");

          const config = yield* read("deno.json");
          expect(config["scopes"]).toEqual({
            "./functions/a/": { lib: "npm:ms@1", "@/": "./functions/a/src/" },
            "./functions/b/": { lib: "npm:ms@2" },
          });
          // The template's own imports remain the fallback.
          expect(Object.keys(config["imports"]).length).toBeGreaterThan(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("offers only the secrets scopes that carry the SUPABASE_* secrets", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupCompute({
          workdir: repo.dir,
          promptSelectResponses: ["2gb", "public", "supabase"],
          routes: {
            [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
            [`GET ${functionsRoute}/hello/body`]: bodyResponse("export {};"),
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ experimentalMigrateFromFunctions: true }));

          const secretsPrompt = out.promptSelectCalls.find((call) =>
            call.message.includes("SUPABASE_"),
          );
          expect(secretsPrompt?.options.map((option) => option.value)).toEqual(["all", "supabase"]);
          // The runtime is fixed for a migration, so it is never asked.
          expect(out.promptSelectCalls.map((call) => call.message)).not.toContainEqual(
            expect.stringContaining("runtime"),
          );
          expect(yield* repo.config).toContain(`secrets_scope = "supabase"`);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("warns when the secrets scope hides the SUPABASE_* secrets", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer, out } = setupCompute({
          workdir: repo.dir,
          routes: {
            [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
            [`GET ${functionsRoute}/hello/body`]: bodyResponse("export {};"),
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(
            flags({
              experimentalMigrateFromFunctions: true,
              secretsScope: Option.some("none"),
            }),
          );

          expect(out.stderrText).toContain(`secrets scope "none" hides the SUPABASE_* secrets`);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a project with no functions before writing anything", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const { layer } = setupCompute({
          workdir: repo.dir,
          routes: { [`GET ${functionsRoute}`]: { status: 200, body: [] } },
        });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(flags({ experimentalMigrateFromFunctions: true })).pipe(
            Effect.flip,
          );

          expect(error).toBeInstanceOf(ComputeMigrateNoFunctionsError);
          expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
          expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("refuses a runtime other than deno", () =>
      Effect.gen(function* () {
        const repo = yield* project();
        const { layer } = setupCompute({ workdir: repo.dir });

        return yield* Effect.gen(function* () {
          const error = yield* computeNew(
            flags({ experimentalMigrateFromFunctions: true, runtime: Option.some("node") }),
          ).pipe(Effect.flip);

          expect(error).toBeInstanceOf(ComputeMigrateRuntimeConflictError);
          expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    it.effect("removes the scaffold when a function fails to download", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* project();
        const { layer } = setupCompute({
          workdir: repo.dir,
          routes: {
            [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
            [`GET ${functionsRoute}/hello/body`]: { status: 500, body: { message: "boom" } },
          },
        });

        return yield* Effect.gen(function* () {
          yield* computeNew(flags({ experimentalMigrateFromFunctions: true })).pipe(Effect.flip);

          expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
          expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );
  });
});
