import * as Platform from "../../../shared/runtime/platform.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Path, Stdio } from "effect";
import { CliOutput, Command } from "effect/cli";

import { commandExecutorLayer } from "../../../command-internal/command-executor.ts";
import { GLOBAL_FLAGS } from "../../../command-internal/global-flags.ts";
import { RemovedSurfaceError } from "../../../command-internal/removed-command.ts";
import { PROJECT_NOT_LINKED_MESSAGE } from "../../../config/project-ref.service.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { textCliOutputFormatter } from "../../../shared/output/text-formatter.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockTelemetryRuntime,
  mockTty,
} from "../../../../tests/helpers/mocks.ts";
import { isolatedHomeLayer } from "../../../../tests/helpers/command-mocks.ts";
import { dbCommand } from "../db.command.ts";
import { commandTargetLayer } from "../../../shared/output/command-target.layer.ts";

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([dbCommand]),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

const USE_PG_DELTA_SUGGESTION =
  "Use --declarative to pull the declarative schema. The diff engine is chosen with --diff-engine or experimental.pgdelta.enabled in the config file.";
const EXPERIMENTAL_MESSAGE = "The --experimental structured-dump mode of db pull was removed.";
const EXPERIMENTAL_SUGGESTION =
  "Use --declarative to pull per-object schema files, or pass --experimental=false (or unset SUPABASE_EXPERIMENTAL) for a migration pull.";

const runDb = (
  command: "pull" | "push",
  args: ReadonlyArray<string>,
  opts: {
    readonly env?: Readonly<Record<string, string>>;
    readonly files?: Readonly<Record<string, string>>;
    readonly format?: "text" | "json";
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-db-pull-removed-" });
    for (const [file, content] of Object.entries(opts.files ?? {})) {
      yield* fs.makeDirectory(path.dirname(path.join(workdir, file)), { recursive: true });
      yield* fs.writeFileString(path.join(workdir, file), content);
    }
    const argv = ["db", command, "--workdir", workdir, ...args];
    const out = mockOutput({ format: opts.format ?? "text" });
    const analytics = mockContextualAnalytics();
    const layer = Layer.mergeAll(
      commandExecutorLayer,
      CliOutput.layer(textCliOutputFormatter()),
      Layer.succeed(CliArgs, { args: argv }),
      Stdio.layerTest({ args: Effect.succeed(argv) }),
      out.layer,
      commandTargetLayer.pipe(Layer.provide(out.layer)),
      analytics.layer,
      mockTelemetryRuntime({ configDir: path.join(workdir, ".supabase") }),
      mockTty(),
      mockProcessControl().layer,
      isolatedHomeLayer(workdir, {
        SUPABASE_HOME: workdir,
        SUPABASE_NO_KEYRING: "1",
        SUPABASE_ACCESS_TOKEN: undefined,
        SUPABASE_PROFILE: undefined,
        SUPABASE_EXPERIMENTAL: undefined,
        ...opts.env,
      }),
    );
    const exit = yield* Command.runWith(testRoot, { version: "0.0.0-test" })(argv).pipe(
      Effect.provide(layer),
      Effect.exit,
    );
    return { exit, out, analytics, workdir };
  }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer]));

const runDbPull = (args: ReadonlyArray<string>, opts?: Parameters<typeof runDb>[2]) =>
  runDb("pull", args, opts);

const removedError = (exit: Exit.Exit<unknown, unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const error = Cause.squash(exit.cause);
  expect(error).toBeInstanceOf(RemovedSurfaceError);
  return error as RemovedSurfaceError;
};

const passedRemovalGuard = (exit: Exit.Exit<unknown, unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const error = Cause.squash(exit.cause);
  expect(error).not.toBeInstanceOf(RemovedSurfaceError);
  return error;
};

const expectNotLinked = (exit: Exit.Exit<unknown, unknown>) =>
  expect(passedRemovalGuard(exit)).toMatchObject({
    _tag: "ProjectRefNotLinkedError",
    message: PROJECT_NOT_LINKED_MESSAGE,
  });

describe("db pull removed surfaces through command dispatch", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected network request"));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  for (const flag of ["--use-pg-delta", "--use-pg-delta=false"]) {
    it.live(`rejects ${flag} with the removal error`, () =>
      Effect.gen(function* () {
        const { exit, out, analytics } = yield* runDbPull([
          flag,
          "-s",
          "private_schema",
          "-p",
          "test-credential",
          "private_migration_name",
        ]);

        const error = removedError(exit);
        expect(error.kind).toBe("flag");
        expect(error.message).toBe("--use-pg-delta was removed.");
        expect(error.suggestion).toBe(USE_PG_DELTA_SUGGESTION);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(out.rawChunks).toEqual([]);

        const events = analytics.captured.filter((c) => c.event === "cli_command_executed");
        expect(events).toHaveLength(1);
        expect(events[0]?.properties).toMatchObject({
          command: "db pull",
          exit_code: 1,
          error_fingerprint: "tag:RemovedSurfaceError:removed_flag",
        });
        expect(events[0]?.properties.flags).toEqual({
          password: "<redacted>",
          schema: "<redacted>",
          "use-pg-delta": flag === "--use-pg-delta",
          workdir: "<redacted>",
        });
      }),
    );
  }

  it.live("rejects --use-pg-delta with a missing profile and no credentials", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--use-pg-delta"], {
        env: { SUPABASE_PROFILE: "missing-profile" },
      });

      expect(removedError(exit).message).toBe("--use-pg-delta was removed.");
    }),
  );

  it.live("rejects --experimental with a missing profile and no credentials", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--experimental"], {
        env: { SUPABASE_PROFILE: "missing-profile" },
      });

      expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
    }),
  );

  it.live("rejects SUPABASE_EXPERIMENTAL set only in supabase/.env with a missing profile", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull([], {
        env: { SUPABASE_PROFILE: "missing-profile" },
        files: { "supabase/.env": "SUPABASE_EXPERIMENTAL=1\n" },
      });

      expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
    }),
  );

  it.live("db push records one failure when the profile is missing", () =>
    Effect.gen(function* () {
      const { exit, analytics } = yield* runDb("push", [], {
        env: { SUPABASE_PROFILE: "missing-profile" },
      });
      expect(passedRemovalGuard(exit)).toMatchObject({ _tag: "ProfileLoadError" });
      const events = analytics.captured.filter((event) => event.event === "cli_command_executed");
      expect(events).toHaveLength(1);
      expect(events[0]?.properties).toMatchObject({
        command: "db push",
        exit_code: 1,
        error_fingerprint: "tag:ProfileLoadError",
      });
    }),
  );

  it.live("a missing profile fails plain db pull with a profile load error", () =>
    Effect.gen(function* () {
      const { exit, analytics } = yield* runDbPull([], {
        env: { SUPABASE_PROFILE: "missing-profile" },
      });

      expect(passedRemovalGuard(exit)).toMatchObject({ _tag: "ProfileLoadError" });
      expect(
        analytics.captured.filter((event) => event.event === "cli_command_executed"),
      ).toHaveLength(1);
    }),
  );

  it.live("does not reject a plain db pull", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--remote"]);

      expectNotLinked(exit);
    }),
  );

  it.live("does not reject --experimental=false over SUPABASE_EXPERIMENTAL=true", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--remote", "--experimental=false"], {
        env: { SUPABASE_EXPERIMENTAL: "true" },
      });

      expectNotLinked(exit);
    }),
  );

  it.live("does not reject --experimental --declarative", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--remote", "--experimental", "--declarative"]);

      expectNotLinked(exit);
    }),
  );

  it.live("rejects --use-pg-delta combined with --declarative", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--declarative", "--use-pg-delta"]);

      expect(removedError(exit).message).toBe("--use-pg-delta was removed.");
    }),
  );

  const experimentalCases: ReadonlyArray<{
    readonly title: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Record<string, string>;
  }> = [
    { title: "--experimental", args: ["--experimental"] },
    { title: "--experimental=true", args: ["--experimental=true"] },
    { title: "SUPABASE_EXPERIMENTAL=true", args: [], env: { SUPABASE_EXPERIMENTAL: "true" } },
    {
      title: "SUPABASE_EXPERIMENTAL=true with --declarative=false",
      args: ["--declarative=false"],
      env: { SUPABASE_EXPERIMENTAL: "true" },
    },
  ];

  for (const { title, args, env } of experimentalCases) {
    it.live(`rejects the structured-dump mode via ${title}`, () =>
      Effect.gen(function* () {
        const { exit, analytics } = yield* runDbPull(args, { env });

        const error = removedError(exit);
        expect(error.kind).toBe("flag");
        expect(error.message).toBe(EXPERIMENTAL_MESSAGE);
        expect(error.suggestion).toBe(EXPERIMENTAL_SUGGESTION);
        expect(fetchSpy).not.toHaveBeenCalled();

        const events = analytics.captured.filter((c) => c.event === "cli_command_executed");
        expect(events).toHaveLength(1);
        expect(events[0]?.properties).toMatchObject({
          command: "db pull",
          exit_code: 1,
          error_fingerprint: "tag:RemovedSurfaceError:removed_flag",
        });
      }),
    );
  }

  it.live(
    "a migration name literally '--experimental=false' after -- does not suppress the env",
    () =>
      Effect.gen(function* () {
        const { exit } = yield* runDbPull(["--", "--experimental=false"], {
          env: { SUPABASE_EXPERIMENTAL: "true" },
        });

        expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
      }),
  );

  it.live("rejects a repeated --experimental=false --experimental=true (last one wins)", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--experimental=false", "--experimental=true"]);

      expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
    }),
  );

  it.live("rejects --experimental with --declarative=false", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull(["--experimental", "--declarative=false"]);

      expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
    }),
  );

  it.live("rejects SUPABASE_EXPERIMENTAL set only in supabase/.env", () =>
    Effect.gen(function* () {
      const { exit } = yield* runDbPull([], {
        files: { "supabase/.env": "SUPABASE_EXPERIMENTAL=1\n" },
      });

      expect(removedError(exit).message).toBe(EXPERIMENTAL_MESSAGE);
    }),
  );

  it.live("reports the removal through the JSON error envelope", () =>
    Effect.gen(function* () {
      const { exit, out } = yield* runDbPull(["--use-pg-delta"], { format: "json" });

      removedError(exit);
      expect(out.failures).toHaveLength(1);
      expect(out.failures[0]).toMatchObject({
        code: "RemovedSurfaceError",
        message: "--use-pg-delta was removed.",
      });
    }),
  );
});
