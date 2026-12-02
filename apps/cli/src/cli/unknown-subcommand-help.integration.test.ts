import { describe, expect, it } from "@effect/vitest";
import { Console, Effect, Exit, Layer } from "effect";
import { CliOutput, Command } from "effect/cli";
import { emptyEnv, fakeConsole, mockOutput } from "../../tests/helpers/mocks.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import {
  argsWithoutHelpForUnknownSubcommand,
  withoutParseErrorHelpDump,
} from "../shared/cli/run.ts";
import { normalizeCause } from "../shared/output/normalize-error.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { rootCommandForFeatures } from "./root.ts";

const root = rootCommandForFeatures({ stackBackend: "legacy" });
const optInRoots = [
  { feature: "stack" as const, root: rootCommandForFeatures({ stackBackend: "stack" }) },
  {
    feature: "compute" as const,
    root: rootCommandForFeatures({ stackBackend: "legacy", computeEnabled: true }),
  },
];

/** Runs `args` the way `runCli` does and returns the outcome plus the normalized failure message. */
const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const context = { rootCommand: root, args, optInRoots };
    const output = fakeConsole();
    const exit = yield* withoutParseErrorHelpDump(
      Command.runWith(root, { version: "0.0.0-test" })(
        argsWithoutHelpForUnknownSubcommand(root, args),
      ),
      context,
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          emptyEnv(),
          CliOutput.layer(textCliOutputFormatter(context)),
          Layer.succeed(CliArgs, { args }),
          Layer.succeed(Console.Console, output.console),
          mockOutput({ format: "text" }).layer,
        ),
      ),
      Effect.exit,
    );
    const printed = output.calls.join("\n");
    if (Exit.isSuccess(exit)) return { failed: false, message: "", printed };
    return { failed: true, message: normalizeCause(exit.cause, context).message, printed };
  });

describe("unknown subcommand with --help", () => {
  for (const args of [
    ["bogus", "--help"],
    ["--help", "bogus"],
    ["bogus", "-h"],
    ["db", "bogus", "--help"],
    ["db", "-h", "bogus"],
  ]) {
    it.effect(`\`${args.join(" ")}\` fails naming the unknown word`, () =>
      Effect.gen(function* () {
        const result = yield* run(args);
        expect(result.failed).toBe(true);
        expect(result.message).toContain('Unknown subcommand "bogus"');
      }),
    );
  }

  it.effect("tells how to enable a stack command that is off", () =>
    Effect.gen(function* () {
      const result = yield* run(["stack", "--help"]);
      expect(result.failed).toBe(true);
      expect(result.message).toContain("SUPABASE_EXPERIMENTAL_STACK_ENABLED=1");
      expect(result.message).not.toContain("Did you mean");
    }),
  );

  it.effect("tells how to enable a compute command that is off", () =>
    Effect.gen(function* () {
      const result = yield* run(["compute", "--help"]);
      expect(result.failed).toBe(true);
      expect(result.message).toContain("SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1");
    }),
  );

  for (const [args, usage] of [
    [["--help"], "supabase <subcommand>"],
    [["db", "--help"], "supabase db <subcommand>"],
    [["db", "push", "--help"], "supabase db push"],
    [["link", "--help"], "supabase link"],
  ] as const) {
    it.effect(`\`${args.join(" ")}\` still shows help`, () =>
      Effect.gen(function* () {
        const result = yield* run(args);
        expect(result.failed).toBe(false);
        expect(result.printed).toContain(usage);
      }),
    );
  }

  it.effect("fails with a repeated or valued short help flag", () =>
    Effect.gen(function* () {
      for (const args of [
        ["bogus", "-hh"],
        ["bogus", "-h=true"],
      ]) {
        const result = yield* run(args);
        expect(result.failed).toBe(true);
        expect(result.message).toContain('Unknown subcommand "bogus"');
      }
    }),
  );

  it("removes every help token and its inline value but keeps other flags", () => {
    expect(argsWithoutHelpForUnknownSubcommand(root, ["bogus", "-hh"])).toEqual(["bogus"]);
    expect(argsWithoutHelpForUnknownSubcommand(root, ["bogus", "-h=true"])).toEqual(["bogus"]);
    expect(argsWithoutHelpForUnknownSubcommand(root, ["bogus", "--help=false", "--debug"])).toEqual(
      ["bogus", "--debug"],
    );
  });

  it("leaves argv alone when the help token is a flag value or follows `--`", () => {
    for (const args of [
      ["db", "--", "bogus", "--help"],
      ["db", "bogus", "--profile", "--help"],
    ]) {
      expect(argsWithoutHelpForUnknownSubcommand(root, args)).toEqual(args);
    }
  });

  it("leaves a valid command's help alone after a space-separated boolean value", () => {
    const args = ["--debug", "false", "init", "--force", "--help"];
    expect(argsWithoutHelpForUnknownSubcommand(root, args)).toEqual(args);
  });
});
