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
          Layer.succeed(Console.Console, fakeConsole().console),
          mockOutput({ format: "text" }).layer,
        ),
      ),
      Effect.exit,
    );
    if (Exit.isSuccess(exit)) return { failed: false, message: "" };
    return { failed: true, message: normalizeCause(exit.cause, context).message };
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
      expect(result.message).toContain("SUPABASE_EXPERIMENTAL_STACK=1");
    }),
  );

  it.effect("tells how to enable a compute command that is off", () =>
    Effect.gen(function* () {
      const result = yield* run(["compute", "--help"]);
      expect(result.failed).toBe(true);
      expect(result.message).toContain("SUPABASE_EXPERIMENTAL_COMPUTE=1");
    }),
  );

  for (const args of [["--help"], ["db", "--help"], ["db", "push", "--help"], ["link", "--help"]]) {
    it.effect(`\`${args.join(" ")}\` still shows help`, () =>
      Effect.gen(function* () {
        const result = yield* run(args);
        expect(result.failed).toBe(false);
      }),
    );
  }

  it("leaves argv alone when a flag value or the -- terminator holds the help token", () => {
    const withTerminator = ["db", "--", "bogus", "--help"];
    expect(argsWithoutHelpForUnknownSubcommand(root, withTerminator)).toEqual(withTerminator);
  });
});
