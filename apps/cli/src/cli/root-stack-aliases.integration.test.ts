import { describe, expect, it } from "@effect/vitest";
import { Console, Effect, Layer, Option, Schema } from "effect";
import { CliOutput, Command } from "effect/cli";
import { emptyEnv, fakeConsole, mockOutput } from "../../tests/helpers/mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { commandTargetLayer } from "../shared/output/command-target.layer.ts";
import { jsonCliOutputFormatter } from "../shared/output/json-formatter.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  ExperimentalFlag,
  ProfileFlag,
  ROOT_GLOBAL_FLAGS,
  WorkdirFlag,
  YesFlag,
} from "../command-internal/global-flags.ts";
import { statusCommand } from "../commands/status/status.command.ts";
import { whoamiCommand } from "../commands/whoami/whoami.command.ts";
import { stackStartAliasCommand, stackStopAliasCommand } from "./root.ts";
import { stackModeStatusCommand } from "../commands/experimental/stack/status/stack-mode-status.command.ts";

const layerFor = (
  args: ReadonlyArray<string>,
  console: Console.Console,
  formatter: CliOutput.Formatter = textCliOutputFormatter(),
) =>
  Layer.mergeAll(
    emptyEnv(),
    CliOutput.layer(formatter),
    Layer.succeed(CliArgs, { args }),
    Layer.succeed(Console.Console, console),
    Layer.succeed(DebugFlag, false),
    Layer.succeed(ExperimentalFlag, false),
    Layer.succeed(ProfileFlag, "supabase"),
    Layer.succeed(WorkdirFlag, Option.none()),
    Layer.succeed(YesFlag, false),
    Layer.succeed(DnsResolverFlag, "native"),
    commandTargetLayer.pipe(Layer.provideMerge(mockOutput({ format: "text" }).layer)),
  );

const helpOf = Effect.fnUntraced(function* (
  leaf:
    | typeof stackStartAliasCommand
    | typeof stackModeStatusCommand
    | typeof stackStopAliasCommand
    | typeof statusCommand
    | typeof whoamiCommand,
  formatter: CliOutput.Formatter,
) {
  const { console, calls } = fakeConsole();
  const args = [leaf.name, "--help"];
  const root = Command.make("supabase").pipe(
    Command.withSubcommands([leaf]),
    Command.withGlobalFlags(ROOT_GLOBAL_FLAGS),
  );
  yield* Effect.scoped(
    Command.runWith(root, { version: "0.0.0-test" })(args).pipe(
      Effect.provide(layerFor(args, console, formatter)),
    ),
  );
  return calls.join("\n").replace(/^log:/, "");
});

const decodeHelpGlobalFlags = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      doc: Schema.Struct({ globalFlags: Schema.Array(Schema.Struct({ name: Schema.String })) }),
    }),
  ),
);

// The stack backend aliases `stack start`/`stack stop` to the top-level `start`/`stop`, and
// `status` wraps `stack status` — their `--help` text must describe the top-level command, not
// leak the `stack <name>` invocation it is built from.
describe("stack backend top-level alias help text", () => {
  it.effect("`start --help` describes the top-level command, not `stack start`", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      yield* Effect.scoped(
        Command.runWith(stackStartAliasCommand, { version: "0.0.0-test" })(["--help"]).pipe(
          Effect.provide(layerFor(["--help"], console)),
        ),
      );
      const text = calls.join("\n");
      expect(text).toContain("supabase start");
      expect(text).not.toContain("stack start");
      expect(text).not.toContain("Start a managed local stack");
    }),
  );

  it.effect("`status --help` describes the top-level command, not `stack status`", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      yield* Effect.scoped(
        Command.runWith(stackModeStatusCommand, { version: "0.0.0-test" })(["--help"]).pipe(
          Effect.provide(layerFor(["--help"], console)),
        ),
      );
      const text = calls.join("\n");
      expect(text).toContain("supabase status");
      expect(text).not.toContain("stack status");
    }),
  );

  it.effect("`stop --help` describes the top-level command, not `stack stop`", () =>
    Effect.gen(function* () {
      const { console, calls } = fakeConsole();
      yield* Effect.scoped(
        Command.runWith(stackStopAliasCommand, { version: "0.0.0-test" })(["--help"]).pipe(
          Effect.provide(layerFor(["--help"], console)),
        ),
      );
      const text = calls.join("\n");
      expect(text).toContain("supabase stop");
      expect(text).not.toContain("stack stop");
    }),
  );

  it.effect.each([
    { name: "stack backend start", leaf: stackStartAliasCommand, listsOutput: false },
    { name: "stack backend status", leaf: stackModeStatusCommand, listsOutput: false },
    { name: "stack backend stop", leaf: stackStopAliasCommand, listsOutput: false },
    { name: "whoami", leaf: whoamiCommand, listsOutput: false },
    { name: "legacy status", leaf: statusCommand, listsOutput: true },
  ])("$name --help lists -o/--output only when the command accepts it", ({ leaf, listsOutput }) =>
    Effect.gen(function* () {
      const text = yield* helpOf(leaf, textCliOutputFormatter());
      expect(text).toContain("--output-format");
      expect(text.includes("--output, -o")).toBe(listsOutput);
      const { doc } = yield* decodeHelpGlobalFlags(yield* helpOf(leaf, jsonCliOutputFormatter()));
      const names = doc.globalFlags.map((flag) => flag.name);
      expect(names).toContain("output-format");
      expect(names.includes("output")).toBe(listsOutput);
    }),
  );
});
