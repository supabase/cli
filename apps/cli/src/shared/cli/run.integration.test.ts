import { describe, expect, it } from "@effect/vitest";
import { Cause, Console, Effect, Exit, Layer, Schema, Stdio } from "effect";
import { Argument, CliOutput, Command, Flag } from "effect/cli";
import { commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { branchesCommand } from "../../commands/branches/branches.command.ts";
import { GLOBAL_FLAGS, OutputFormatFlag } from "../../command-internal/global-flags.ts";
import { jsonCliOutputFormatter } from "../output/json-formatter.ts";
import { textCliOutputFormatter } from "../output/text-formatter.ts";
import { useTempWorkdir, withEnvVar } from "../../../tests/helpers/command-mocks.ts";
import { emptyEnv, fakeConsole, mockAnalytics, mockOutput } from "../../../tests/helpers/mocks.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";
import { CliProjectHome } from "../config/cli-project-home.service.ts";
import { commandTargetLayer } from "../output/command-target.layer.ts";
import { CliArgs } from "./cli-args.service.ts";
import {
  cliProgramFor,
  exitCodeForFailure,
  prepareCliArgs,
  withoutParseErrorHelpDump,
} from "./run.ts";

const textOutputLayer = () => {
  const out = mockOutput({ format: "text" });
  return Layer.mergeAll(
    out.layer,
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    commandExecutorLayer,
  );
};

const testBranchesCommand = branchesCommand.pipe(
  Command.withGlobalFlags([OutputFormatFlag, ...GLOBAL_FLAGS]),
);

/**
 * Runs the real `branchesCommand` definition directly (not nested under `rootCommand`) through
 * `Command.runWith`, so the `ShowHelp` cause shape is the one the real CLI produces. Bypassing
 * `rootCommand` avoids needing to provide or mock its full production layer graph, since the
 * `ShowHelp` failure these tests care about fires before any leaf handler body runs.
 */
describe("group command exit codes (CLI-1906)", () => {
  const layerFor = (args: ReadonlyArray<string>) =>
    Layer.mergeAll(
      CliOutput.layer(textCliOutputFormatter()),
      Layer.succeed(CliArgs, { args }),
      textOutputLayer(),
      emptyEnv(),
    );

  const runBranches = (args: ReadonlyArray<string>) =>
    Command.runWith(testBranchesCommand, { version: "0.0.0-test" })(args).pipe(
      Effect.provide(layerFor(args)),
      Effect.exit,
    );

  it.effect(
    "bare `branches` (no subcommand, no --help) fails with a clean ShowHelp that maps to exit 0",
    () =>
      Effect.gen(function* () {
        const exit = yield* runBranches([]);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;

        expect(exitCodeForFailure(exit.cause)).toBe(0);
      }),
  );

  it.effect("`branches --help` succeeds outright and exits 0", () =>
    Effect.gen(function* () {
      const exit = yield* runBranches(["--help"]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );

  it.effect(
    "`branches` with an unrecognized flag is a genuine parse error that still exits 1",
    () =>
      Effect.gen(function* () {
        const exit = yield* runBranches(["--this-flag-does-not-exist"]);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;

        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );
});

/**
 * Runs commands through `Command.runWith`, wrapped in `withoutParseErrorHelpDump`, and asserts on
 * the calls recorded by `fakeConsole()` substituted for the real `Console.Console` — the exact
 * service `withoutParseErrorHelpDump` overrides and replays through.
 *
 * `branchesCommand` covers the `UnrecognizedOption` shape end to end. `MissingOption`/
 * `InvalidValue` need a genuinely required flag or `Flag.Literals`, which every shipped command
 * with one also wraps in its own management-API runtime layer — a minimal synthetic
 * `Command.make` runs through the same `Command.runWith`/`showHelp()` machinery without that
 * overhead. A real subprocess run against `sso add` is covered end to end by `sso.e2e.test.ts`.
 */
describe("withoutParseErrorHelpDump (CLI-1901)", () => {
  const layerFor = (args: ReadonlyArray<string>, console: Console.Console) =>
    Layer.mergeAll(
      CliOutput.layer(textCliOutputFormatter()),
      Layer.succeed(CliArgs, { args }),
      Layer.succeed(Console.Console, console),
      textOutputLayer(),
      emptyEnv(),
    );

  const runBranches = (args: ReadonlyArray<string>, console: Console.Console) =>
    withoutParseErrorHelpDump(
      Command.runWith(testBranchesCommand, { version: "0.0.0-test" })(args),
      { rootCommand: testBranchesCommand, args },
    ).pipe(Effect.provide(layerFor(args, console)));

  // `type`'s `-t` alias mirrors the real `sso add --type`/`-t` flag, so the short-alias case
  // below exercises the same shape without pulling in a management-API runtime layer.
  const requiredFlagCommand = Command.make("test-required-flag", {
    type: Flag.Literals("type", ["saml"] as const).pipe(Flag.withAlias("t")),
  });

  const runRequiredFlagCommand = (args: ReadonlyArray<string>, console: Console.Console) =>
    withoutParseErrorHelpDump(
      Command.runWith(requiredFlagCommand, { version: "0.0.0-test" })(args),
      { rootCommand: requiredFlagCommand, args },
    ).pipe(Effect.provide(layerFor(args, console)));

  it.effect(
    "an unrecognized flag: replays the help dump to stderr (never stdout) and drops the duplicate error, but still fails with the original cause",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runBranches(["--this-flag-does-not-exist"], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("error:"))).toBe(true);

        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );

  it.effect(
    "`branches` bare (clean ShowHelp) still flushes its help dump to stdout and exits 0 (untouched)",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runBranches([], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("log:"))).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(0);
      }),
  );

  it.effect(
    "missing a required flag: drops the help dump entirely and the duplicate error, but still fails with the original cause",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runRequiredFlagCommand([], console).pipe(Effect.exit);

        expect(calls).toEqual([]);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );

  it.effect(
    "a required flag present on argv but missing its value: replays the help dump to stderr instead of dropping it",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runRequiredFlagCommand(["--type"], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("error:"))).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );

  it.effect(
    "a required flag present on argv by its short alias but missing its value: replays the help dump to stderr instead of dropping it",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runRequiredFlagCommand(["-t"], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("error:"))).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );

  it.effect(
    "an invalid Flag.Literals value: replays the help dump to stderr (never stdout) and drops the duplicate error, but still fails with the original cause",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runRequiredFlagCommand(["--type", "bogus"], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("error:"))).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
      }),
  );

  it.effect("an invalid global flag value fails without any help dump", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      const exit = yield* runBranches(["--output-format", "xml"], console).pipe(Effect.exit);

      expect(calls).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      expect(exitCodeForFailure(exit.cause)).toBe(1);
      expect(Cause.hasDies(exit.cause)).toBe(false);
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "InvalidValue",
        option: "output-format",
        value: "xml",
      });
    }),
  );

  it.effect(
    "an invalid leaf flag value wins over an invalid global flag value: the help dump goes to stderr and the leaf error is reported",
    () =>
      Effect.gen(function* () {
        const command = requiredFlagCommand.pipe(
          Command.withGlobalFlags([OutputFormatFlag, ...GLOBAL_FLAGS]),
        );
        const args = ["--output-format", "xml", "--type", "bogus"];
        const { console, calls } = fakeConsole();
        const exit = yield* withoutParseErrorHelpDump(
          Command.runWith(command, { version: "0.0.0-test" })(args),
          { rootCommand: command, args },
        ).pipe(Effect.provide(layerFor(args, console)), Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("error:"))).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) return;
        expect(exitCodeForFailure(exit.cause)).toBe(1);
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "ShowHelp",
          errors: [{ _tag: "InvalidValue", option: "type", value: "bogus" }],
        });
      }),
  );

  it.effect(
    "`--help` on a command with a required flag still prints the full help doc to stdout and exits 0 (untouched)",
    () =>
      Effect.gen(function* () {
        const { console, calls } = fakeConsole();
        const exit = yield* runRequiredFlagCommand(["--help"], console).pipe(Effect.exit);

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call.startsWith("log:"))).toBe(true);
        expect(Exit.isSuccess(exit)).toBe(true);
      }),
  );

  it.effect("Effect.log* output during a successful run is still flushed, not lost", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      const program = Effect.gen(function* () {
        yield* Effect.logInfo("hello from a handler");
        return "done" as const;
      });

      const result = yield* withoutParseErrorHelpDump(program, {
        rootCommand: requiredFlagCommand,
        args: [],
      }).pipe(Effect.provideService(Console.Console, console));

      expect(result).toBe("done");
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.some((call) => call.includes("hello from a handler"))).toBe(true);
    }),
  );
});

describe("subcommand help doc", () => {
  it.effect("lists a parent's shared flags among the subcommand's own flags in JSON help", () =>
    Effect.gen(function* () {
      const generate = Command.make("generate", { force: Flag.Boolean("force") });
      const declarative = Command.make("declarative").pipe(
        Command.withSharedFlags({ noCache: Flag.Boolean("no-cache") }),
        Command.withSubcommands([generate]),
      );
      const root = Command.make("supabase").pipe(Command.withSubcommands([declarative]));
      const args = ["declarative", "generate", "--help"];
      const { console, calls } = fakeConsole();

      yield* Command.runWith(root, { version: "0.0.0-test" })(args).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliOutput.layer(jsonCliOutputFormatter()),
            Layer.succeed(CliArgs, { args }),
            Layer.succeed(Console.Console, console),
            textOutputLayer(),
            emptyEnv(),
          ),
        ),
      );

      expect(calls).toHaveLength(1);
      const { doc } = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ doc: Schema.Record(Schema.String, Schema.Unknown) })),
      )(calls[0]?.replace(/^log:/, ""));
      expect(doc["flags"]).toEqual([
        expect.objectContaining({ name: "no-cache" }),
        expect.objectContaining({ name: "force" }),
      ]);
      expect(Object.keys(doc)).not.toContain("inheritedFlags");
      expect(Object.keys(doc)).not.toContain("globalFlagsScope");
      expect(Object.keys(doc)).not.toContain("commandPath");
    }),
  );
});

describe("nested command parsing", () => {
  it.effect("forwards operands after -- to a nested variadic argument", () =>
    Effect.gen(function* () {
      let receivedPaths: ReadonlyArray<string> = [];
      const db = Command.make("db", {
        paths: Argument.String("path").pipe(Argument.variadic()),
      }).pipe(
        Command.withHandler(({ paths }) =>
          Effect.sync(() => {
            receivedPaths = paths;
          }),
        ),
      );
      const testCommand = Command.make("test").pipe(Command.withSubcommands([db]));
      const root = Command.make("supabase").pipe(Command.withSubcommands([testCommand]));
      const args = ["test", "db", "--", "-foo.sql", "--literal"];

      const exit = yield* Command.runWith(root, { version: "0.0.0-test" })(args).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliOutput.layer(textCliOutputFormatter()),
            Layer.succeed(CliArgs, { args }),
            textOutputLayer(),
            emptyEnv(),
          ),
        ),
        Effect.exit,
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(receivedPaths).toEqual(["-foo.sql", "--literal"]);
    }),
  );
});

describe("argv rewrite reaches handlers", () => {
  const tempHome = useTempWorkdir("supabase-run-argv-");

  it.live("a handler reads the rewritten argv from Stdio.args, as it does from CliArgs", () =>
    Effect.gen(function* () {
      const REF = "abcdefghijklmnopqrst";
      let seenByHandler: ReadonlyArray<string> = [];
      const types = Command.make("types", targetFlags({ subject: "database", dbUrl: true }), () =>
        Effect.gen(function* () {
          seenByHandler = yield* (yield* Stdio.Stdio).args;
        }),
      );
      const gen = Command.make("gen").pipe(Command.withSubcommands([types]));
      const root = Command.make("supabase").pipe(Command.withSubcommands([gen]));
      const cliArgs = prepareCliArgs(root, ["gen", "types", "--remote", REF]);

      const projectHomeDir = `${tempHome.current}/.supabase`;
      const projectHome = Layer.succeed(
        CliProjectHome,
        CliProjectHome.of({
          projectRoot: tempHome.current,
          supabaseDir: `${tempHome.current}/supabase`,
          projectHomeDir,
          projectLinkPath: `${projectHomeDir}/project.json`,
          projectLocalVersionsPath: `${projectHomeDir}/local-versions.json`,
          ensureCliProjectHomeDir: Effect.void,
        }),
      );

      yield* withEnvVar(
        "SUPABASE_HOME",
        tempHome.current,
        cliProgramFor(
          root,
          cliArgs,
          {
            beforeParse: Effect.void,
            agentDefaultOutputFormat: "text",
            analyticsLayer: mockAnalytics().layer,
          },
          "text",
        ),
      ).pipe(Effect.provide(projectHome));

      expect(cliArgs.args).toEqual(["gen", "types", `--remote=${REF}`]);
      expect(seenByHandler).toEqual(cliArgs.args);
    }),
  );
});

describe("built-in --completions flag", () => {
  const tempHome = useTempWorkdir("supabase-run-completions-");

  const projectHomeLayer = () => {
    const projectHomeDir = `${tempHome.current}/.supabase`;
    return Layer.succeed(
      CliProjectHome,
      CliProjectHome.of({
        projectRoot: tempHome.current,
        supabaseDir: `${tempHome.current}/supabase`,
        projectHomeDir,
        projectLinkPath: `${projectHomeDir}/project.json`,
        projectLocalVersionsPath: `${projectHomeDir}/local-versions.json`,
        ensureCliProjectHomeDir: Effect.void,
      }),
    );
  };

  const runRoot = (args: ReadonlyArray<string>, console: Console.Console) => {
    const root = Command.make("supabase").pipe(
      Command.withSubcommands([Command.make("hello", {}, () => Effect.void)]),
    );
    return withEnvVar(
      "SUPABASE_HOME",
      tempHome.current,
      cliProgramFor(
        root,
        prepareCliArgs(root, args),
        {
          beforeParse: Effect.void,
          agentDefaultOutputFormat: "text",
          analyticsLayer: mockAnalytics().layer,
        },
        "text",
      ).pipe(Effect.provideService(Console.Console, console)),
    ).pipe(Effect.provide(projectHomeLayer()), Effect.exit);
  };

  it.live("`sh` prints the bash script", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      const exit = yield* runRoot(["--completions", "sh"], console);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("Static completion script for Bash");
    }),
  );

  it.live("rejects a shell the CLI ships no script for", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      const exit = yield* runRoot(["--completions", "powershell"], console);

      expect(calls).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "InvalidValue",
        option: "completions",
        value: "powershell",
      });
    }),
  );

  it.live("help lists the accepted shells", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      yield* runRoot(["--help"], console);

      expect(calls.join("\n")).toContain("--completions <bash|zsh|fish|sh>");
    }),
  );
});
