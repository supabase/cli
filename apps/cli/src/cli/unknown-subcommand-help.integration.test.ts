import { describe, expect, it } from "@effect/vitest";
import { Console, Effect, Exit, Layer } from "effect";
import { CliOutput, Command } from "effect/cli";
import { emptyEnv, fakeConsole, mockOutput } from "../../tests/helpers/mocks.ts";
import type { ConfigFileRef } from "../command-internal/config-advice.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import type { ExperimentalFeature } from "../shared/config/experimental-feature.ts";
import {
  argsForParse,
  argsWithoutHelpForUnknownSubcommand,
  withoutParseErrorHelpDump,
} from "../shared/cli/run.ts";
import { normalizeCause } from "../shared/output/normalize-error.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { rootCommandForFeatures } from "./root.ts";

const root = rootCommandForFeatures({ stackBackend: "legacy" });
const stackRoot = rootCommandForFeatures({ stackBackend: "stack" });
const computeRoot = rootCommandForFeatures({ stackBackend: "legacy", computeEnabled: true });
const warehouseRoot = rootCommandForFeatures({
  stackBackend: "legacy",
  apiFeatures: ["warehouse"],
});

interface OptInOptions {
  readonly configFile?: ConfigFileRef;
  readonly shellOverrides?: Partial<Record<ExperimentalFeature, ReadonlyArray<string>>>;
}

/** Runs `args` the way `runCli` does and returns the outcome plus the normalized failure message. */
const run = (args: ReadonlyArray<string>, options: OptInOptions = {}) =>
  Effect.gen(function* () {
    const optInRoots = [
      { feature: "stack" as const, root: stackRoot },
      { feature: "compute" as const, root: computeRoot },
      { feature: "warehouse" as const, root: warehouseRoot },
    ].map((optIn) => {
      const shellOverrides = options.shellOverrides?.[optIn.feature];
      return shellOverrides ? { ...optIn, shellOverrides } : optIn;
    });
    const context = {
      rootCommand: root,
      args,
      optInRoots,
      ...(options.configFile ? { configFile: options.configFile } : {}),
    };
    const output = fakeConsole();
    const exit = yield* withoutParseErrorHelpDump(
      Command.runWith(root, { version: "0.0.0-test" })(argsForParse(root, args)),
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

describe("the help group", () => {
  for (const args of [
    ["help", "db"],
    ["help", "db", "reset"],
  ]) {
    it.effect(`\`${args.join(" ")}\` fails as an unknown subcommand of help`, () =>
      Effect.gen(function* () {
        const result = yield* run(args);
        expect(result.failed).toBe(true);
        expect(result.message).toContain('Unknown subcommand "db" for "supabase help"');
      }),
    );
  }

  for (const args of [
    ["help"],
    ["--debug", "help"],
    ["--debug", "false", "help"],
    ["help", "--output-format", "text"],
  ]) {
    it.effect(`\`${args.join(" ")}\` prints the root help, as \`supabase\` alone does`, () =>
      Effect.gen(function* () {
        const result = yield* run(args);
        expect(result.printed).toContain("supabase <subcommand>");
        expect(result.printed).not.toContain("supabase help <subcommand>");
        expect(result).toEqual(yield* run([]));
      }),
    );
  }

  it.effect("`help --help` describes the help group", () =>
    Effect.gen(function* () {
      const result = yield* run(["help", "--help"]);
      expect(result.failed).toBe(false);
      expect(result.printed).toContain("supabase help <subcommand>");
    }),
  );

  it.effect("`help search` without task words fails as a missing argument", () =>
    Effect.gen(function* () {
      const result = yield* run(["help", "search"]);
      expect(result.failed).toBe(true);
      expect(result.message).toContain("Missing required argument: task");
    }),
  );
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

  const jsonConfig: ConfigFileRef = { format: "json", path: "supabase/config.jsonc" };
  const optInCases = [
    {
      name: "TOML project",
      options: { configFile: { format: "toml", path: "supabase/config.toml" } },
      advice: (feature: string, env: string) =>
        `Set [experimental.${feature}] enabled = true in supabase/config.toml, or set ${env}_ENABLED=1.`,
    },
    {
      name: "JSON project",
      options: { configFile: jsonConfig },
      advice: (feature: string, env: string) =>
        `Set \`experimental.${feature}.enabled\` to \`true\` in supabase/config.jsonc, or set ${env}_ENABLED=1.`,
    },
    {
      name: "no project",
      options: {},
      advice: (feature: string, env: string) =>
        `Run \`supabase init\` and set \`experimental.${feature}.enabled\` to \`true\` in supabase/config.jsonc, or set ${env}_ENABLED=1.`,
    },
  ] as const;

  for (const feature of ["stack", "compute", "warehouse"] as const) {
    const env = `SUPABASE_EXPERIMENTAL_${feature.toUpperCase()}`;
    for (const { name, options, advice } of optInCases) {
      it.effect(`tells how to enable the ${feature} command that is off (${name})`, () =>
        Effect.gen(function* () {
          const result = yield* run([feature, "--help"], options);
          expect(result.failed).toBe(true);
          expect(result.message).toContain(
            `\`${feature}\` is experimental and not enabled. ${advice(feature, env)}`,
          );
          expect(result.message).not.toContain("Did you mean");
        }),
      );
    }

    it.effect(`names the shell variable that turns the ${feature} command off`, () =>
      Effect.gen(function* () {
        const result = yield* run([feature, "--help"], {
          configFile: jsonConfig,
          shellOverrides: { [feature]: [`${env}=0`] },
        });
        expect(result.message).toContain(
          `\`${feature}\` is experimental and not enabled. ${env}=0 in your shell turns it off; set ${env}_ENABLED=1 instead.`,
        );
      }),
    );
  }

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
