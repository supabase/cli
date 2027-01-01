import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Path } from "effect";
import { badArgument } from "effect/PlatformError";

import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { classifyCliCauseActionability } from "../../../shared/telemetry/error-actionability.ts";
import {
  TestNewFileExistsError,
  TestNewInvalidNameError,
  TestNewWriteError,
} from "./new.errors.ts";
import { PGTAP_TEMPLATE } from "./new.template.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { testNewDelivery, type TestNewFlags } from "./new.command.ts";

const testNew = (input: TestNewFlags) =>
  CommandExecutor.use((executor) => executor.run(testNewDelivery, input, Layer.empty));

const tempRoot = useTempWorkdir("supabase-test-new-int-");

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  writeFails?: boolean;
  mkdirFails?: boolean;
}

// Wraps the real Bun FileSystem but forces a chosen op to fail, so the
// write-error branches are exercised deterministically regardless of permissions.
function failingFsLayer(op: "writeFileString" | "makeDirectory") {
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      return FileSystem.FileSystem.of({
        ...real,
        [op]: () =>
          Effect.fail(
            badArgument({
              module: "FileSystem",
              method: op,
              description: "operation not permitted",
            }),
          ),
      });
    }),
  ).pipe(Layer.provide(Platform.layer));
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const telemetry = mockTelemetryStateTracked();
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: Option.none(),
  });
  const layer = Layer.mergeAll(
    commandExecutorLayer,
    commandRuntimeLayer(["test", "new"]).pipe(Layer.provide(Platform.cryptoLayer)),
    buildTestRuntime({
      out,
      cliSettings,
      api: mockCommandPlatformApi(),
      telemetry: telemetry.layer,
    }),
    ...(opts.writeFails === true ? [failingFsLayer("writeFileString")] : []),
    ...(opts.mkdirFails === true ? [failingFsLayer("makeDirectory")] : []),
  );
  return { layer, out, telemetry, workdir: tempRoot.current };
}

const flags = (name: string, template?: "pgtap") => ({
  name,
  template: template === undefined ? Option.none<"pgtap">() : Option.some(template),
});

describe("test new integration", () => {
  it.effect("creates a pgtap test file and prints the created path", () => {
    const { layer, out, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* testNew(flags("pet"));
      const target = path.join(workdir, "supabase", "tests", "pet_test.sql");
      expect(yield* fs.exists(target)).toBe(true);
      expect(yield* fs.readFileString(target)).toBe(PGTAP_TEMPLATE);
      expect(out.stdoutText).toContain("Created new pgtap test at ");
      expect(out.stdoutText).toContain("supabase/tests/pet_test.sql");
    }).pipe(Effect.provide(layer));
  });

  it.effect("pins the created test file to the exact 0644 mode under a permissive umask", () => {
    const { layer, workdir } = setup();
    return Effect.acquireUseRelease(
      Effect.sync(() => process.umask(0)),
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* testNew(flags("modepin"));
          const target = path.join(workdir, "supabase", "tests", "modepin_test.sql");
          const info = yield* fs.stat(target);
          expect(info.mode & 0o777).toBe(0o644);
        }).pipe(Effect.provide(layer)),
      (prevUmask) =>
        Effect.sync(() => {
          process.umask(prevUmask);
        }),
    );
  });

  it.effect("defaults the template to pgtap when --template is omitted", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* testNew(flags("nodbtemplate"));
      const target = path.join(workdir, "supabase", "tests", "nodbtemplate_test.sql");
      expect(yield* fs.readFileString(target)).toBe(PGTAP_TEMPLATE);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors an explicit --template pgtap", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* testNew(flags("explicit", "pgtap"));
      expect(yield* fs.exists(path.join(workdir, "supabase", "tests", "explicit_test.sql"))).toBe(
        true,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured success in json mode (no human text)", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* testNew(flags("petjson"));
      expect(JSON.parse(out.stdoutText)).toEqual({
        path: "supabase/tests/petjson_test.sql",
        message: "",
        template: "pgtap",
      });
      expect(out.stdoutText).not.toContain("Created new pgtap test at");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a structured success in stream-json mode", () => {
    const { layer, out } = setup({ format: "stream-json" });
    return Effect.gen(function* () {
      yield* testNew(flags("petstream"));
      expect(out.events).toMatchObject([
        {
          type: "result",
          data: { path: "supabase/tests/petstream_test.sql", template: "pgtap", message: "" },
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with TestNewFileExistsError when the file already exists", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase", "tests"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "tests", "dupe_test.sql"),
        "-- existing\n",
      );
      const error = yield* testNew(flags("dupe")).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TestNewFileExistsError);
      expect(error.message).toContain("supabase/tests/dupe_test.sql already exists.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with TestNewWriteError when the write fails", () => {
    const { layer } = setup({ writeFails: true });
    return Effect.gen(function* () {
      const error = yield* testNew(flags("nowrite")).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TestNewWriteError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with TestNewWriteError when the tests dir cannot be created", () => {
    const { layer } = setup({ mkdirFails: true });
    return Effect.gen(function* () {
      const error = yield* testNew(flags("nomkdir")).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TestNewWriteError);
    }).pipe(Effect.provide(layer));
  });

  it.effect("creates test files under subdirectories that stay inside the tests directory", () => {
    const { layer, out, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* testNew(flags("sub/foo"));
      yield* testNew(flags("sub/../foo"));
      expect(yield* fs.exists(path.join(workdir, "supabase", "tests", "sub", "foo_test.sql"))).toBe(
        true,
      );
      expect(yield* fs.exists(path.join(workdir, "supabase", "tests", "foo_test.sql"))).toBe(true);
      expect(out.stdoutText).toContain("supabase/tests/sub/foo_test.sql");
      expect(out.stdoutText).toContain("supabase/tests/foo_test.sql");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a name that escapes the tests directory and writes nothing", () => {
    const { layer, telemetry, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Escapes into a fresh directory inside this test's own temp root, so a guard
      // that ran after makeDirectory would leave `nested/` behind.
      const exit = yield* Effect.exit(testNew(flags("../../nested/x")));

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(TestNewInvalidNameError);
          expect(failure.value.message).toContain("must not escape the supabase/tests directory");
        }
        expect(classifyCliCauseActionability(exit.cause)).toMatchObject({
          error_category: "invalid_input",
          suggestion_type: "provide_flags",
        });
      }
      expect(yield* fs.exists(path.join(workdir, "nested"))).toBe(false);
      expect(yield* fs.exists(path.join(workdir, "supabase", "tests"))).toBe(false);
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("follows an existing symlink to a shared test directory", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const testsDir = path.join(workdir, "supabase", "tests");
      const sharedDir = path.join(workdir, "shared-tests");
      yield* fs.makeDirectory(testsDir, { recursive: true });
      yield* fs.makeDirectory(sharedDir);
      yield* fs.symlink(sharedDir, path.join(testsDir, "shared"));

      yield* testNew(flags("shared/pet"));

      expect(yield* fs.readFileString(path.join(sharedDir, "pet_test.sql"))).toBe(PGTAP_TEMPLATE);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a name that escapes into a sibling directory sharing the tests prefix", () => {
    const { layer, workdir } = setup();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const exit = yield* Effect.exit(testNew(flags("../tests2/x")));

      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* fs.exists(path.join(workdir, "supabase", "tests2"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("sanitizes control characters in an invalid-name diagnostic", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const error = yield* testNew(flags("../../\u001b[2Jbad\r\n\t\u009bname")).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TestNewInvalidNameError);
      expect(error.message).toContain('invalid test name: "../../[2Jbad name"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry after delivery", () => {
    const { layer, telemetry } = setup();
    return Effect.gen(function* () {
      yield* testNew(flags("petflush"));
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});
