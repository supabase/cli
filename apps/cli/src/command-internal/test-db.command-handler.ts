import { Effect, type Option } from "effect";
import { Argument, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withJsonErrorHandling } from "../shared/output/json-error-handling.ts";
import { Output } from "../shared/output/output.service.ts";
import { ProcessControl } from "../shared/runtime/process-control.service.ts";
import { withCommandTelemetry } from "../telemetry/command-telemetry.ts";
import { FlagDocumentation } from "./flag-documentation.ts";
import type { TestDbNoTestsError, TestDbRunError } from "./test-db.errors.ts";
import { targetFlags, type TargetFlagValuesWithDbUrl } from "./target/target-flags.ts";
import { testDb } from "./test-db.handler.ts";

/** Shared verbatim by both `test db` and its `db test` alias. */
export const TEST_DB_DESCRIPTION = "Tests a database with pgTAP.";
export const TEST_DB_SHORT = "Tests a database with pgTAP";

/**
 * `test db`'s entire output is the streamed pg_prove TAP on stdout. A run
 * failure (failing tests, or a run that executed none) sends its diagnostic
 * to stderr and exits 1 in json/stream-json mode instead of the default JSON
 * error handling, which would corrupt the already-streamed TAP on stdout.
 * Text mode and pre-stream errors are unaffected.
 */
const onRunFailure = (error: TestDbRunError | TestDbNoTestsError) =>
  Effect.gen(function* () {
    const output = yield* Output;
    if (output.format === "text") return yield* error;
    const processControl = yield* ProcessControl;
    yield* output.raw(`${error.message}\n`, "stderr");
    yield* processControl.setExitCode(1);
  });

/** Flag config shared by `supabase test db` and its hidden `supabase db test` alias. */
export const testDbConfig = {
  paths: Argument.String("path").pipe(
    Argument.withDescription("Paths to test files or directories."),
    Argument.variadic(),
  ),
  jobs: Flag.Int("jobs").pipe(
    Flag.withAlias("j"),
    Flag.filter(
      (jobs) => jobs >= 1,
      (jobs) => `Expected --jobs to be positive, got ${jobs}`,
    ),
    Flag.withDescription(
      "Maximum number of test files to run in parallel. Use it only for independent test files. Files that change the same database objects, share fixture rows, or need a setup file to run first can fail when run in parallel.",
    ),
    Flag.annotate(FlagDocumentation, { defaultValue: "" }),
    Flag.optional,
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
} as const;

export interface TestDbFlags extends TargetFlagValuesWithDbUrl {
  readonly paths: ReadonlyArray<string>;
  readonly jobs: Option.Option<number>;
}

/** The `test db` / `db test` handler: telemetry, run-failure routing and JSON error handling. */
export function runTestDbCommand(flags: CliCommand.Command.Config.Infer<typeof testDbConfig>) {
  return testDb({
    paths: flags.paths,
    jobs: flags.jobs,
    remote: flags.remote,
    dbUrl: flags.dbUrl,
    linked: flags.linked,
    local: flags.local,
    projectRef: flags.projectRef,
  }).pipe(
    withCommandTelemetry(),
    // Run failures must not corrupt the TAP stream in machine modes; see `onRunFailure`.
    Effect.catchTag(["TestDbRunError", "TestDbNoTestsError"], onRunFailure),
    withJsonErrorHandling,
  );
}
