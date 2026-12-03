import { describe, expect, it } from "@effect/vitest";
import { Console, Effect, Exit, Layer } from "effect";
import { CliOutput, Command } from "effect/cli";
import { emptyEnv, fakeConsole, mockOutput } from "../../tests/helpers/mocks.ts";
import type { ConfigFileRef } from "../command-internal/config-advice.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { withoutParseErrorHelpDump } from "../shared/cli/run.ts";
import { normalizeCause } from "../shared/output/normalize-error.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { rootCommandForFeatures } from "./root.ts";

const legacyRoot = rootCommandForFeatures({ stackBackend: "legacy" });
const stackRoot = rootCommandForFeatures({ stackBackend: "stack" });

type Root = typeof legacyRoot;

const tomlConfig: ConfigFileRef = { format: "toml", path: "supabase/config.toml" };

/** Parses `args` against `root` and returns the normalized failure message `runCli` reports. */
const parse = (
  root: Root,
  args: ReadonlyArray<string>,
  options: {
    readonly stackRoot?: Root;
    readonly configFile?: ConfigFileRef;
    readonly shellOverrides?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const context = {
      rootCommand: root,
      args,
      ...(options.stackRoot
        ? {
            optInRoots: [
              {
                feature: "stack" as const,
                root: options.stackRoot,
                ...(options.shellOverrides ? { shellOverrides: options.shellOverrides } : {}),
              },
            ],
          }
        : {}),
      ...(options.configFile ? { configFile: options.configFile } : {}),
    };
    const exit = yield* withoutParseErrorHelpDump(
      Command.runWith(root, { version: "0.0.0-test" })(args),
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

describe("stack-only flags rejected by the legacy backend", () => {
  const stackOnlyInvocations: ReadonlyArray<ReadonlyArray<string>> = [
    ["start", "--runtime", "native"],
    ["start", "--stack", "feature-a"],
    ["start", "--preparation", "frozen"],
    ["start", "--frozen"],
    ["start", "--eager"],
    ["stop", "--stack", "feature-a"],
    ["status", "--stack", "feature-a"],
  ];

  for (const args of stackOnlyInvocations) {
    const [command, flag] = args;
    it.effect(`\`${command} ${flag}\` names the stack opt-in`, () =>
      Effect.gen(function* () {
        const result = yield* parse(legacyRoot, args, { stackRoot, configFile: tomlConfig });
        expect(result.failed).toBe(true);
        expect(result.message).toContain(`Unrecognized flag: ${flag}`);
        expect(result.message).toContain(
          `Hint: ${flag} needs the stack backend. Set [experimental.stack] enabled = true in supabase/config.toml, or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.`,
        );
      }),
    );
  }

  const adviceCases: ReadonlyArray<{
    readonly name: string;
    readonly options: { configFile?: ConfigFileRef; shellOverrides?: ReadonlyArray<string> };
    readonly advice: string;
  }> = [
    {
      name: "a JSON config file",
      options: { configFile: { format: "json", path: "supabase/config.jsonc" } },
      advice:
        "Set `experimental.stack.enabled` to `true` in supabase/config.jsonc, or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.",
    },
    {
      name: "no project",
      options: {},
      advice:
        "Run `supabase init` and set `experimental.stack.enabled` to `true` in supabase/config.jsonc, or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.",
    },
    {
      name: "a shell variable that turns it off",
      options: { configFile: tomlConfig, shellOverrides: ["SUPABASE_EXPERIMENTAL_STACK=0"] },
      advice:
        "SUPABASE_EXPERIMENTAL_STACK=0 in your shell turns it off; unset it or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.",
    },
    {
      name: "both shell variables turning it off",
      options: {
        shellOverrides: ["SUPABASE_EXPERIMENTAL_STACK_ENABLED=0", "SUPABASE_EXPERIMENTAL_STACK=0"],
      },
      advice:
        "SUPABASE_EXPERIMENTAL_STACK_ENABLED=0 and SUPABASE_EXPERIMENTAL_STACK=0 in your shell turn it off; unset them or set SUPABASE_EXPERIMENTAL_STACK_ENABLED=1.",
    },
  ];

  for (const { name, options, advice } of adviceCases) {
    it.effect(`words the opt-in for ${name}`, () =>
      Effect.gen(function* () {
        const { message } = yield* parse(legacyRoot, ["start", "--runtime", "native"], {
          stackRoot,
          ...options,
        });
        expect(message).toContain(`Hint: --runtime needs the stack backend. ${advice}`);
      }),
    );
  }

  it.effect("adds no hint for a flag neither backend accepts", () =>
    Effect.gen(function* () {
      const { message } = yield* parse(legacyRoot, ["start", "--bogus"], { stackRoot });
      expect(message).toContain("Unrecognized flag: --bogus");
      expect(message).not.toContain("Hint:");
    }),
  );

  it.effect("adds no hint when the stack opt-in is not offered", () =>
    Effect.gen(function* () {
      const { message } = yield* parse(legacyRoot, ["start", "--runtime", "native"]);
      expect(message).toContain("Unrecognized flag: --runtime");
      expect(message).not.toContain("Hint:");
    }),
  );

  it.effect("the stack backend's own start recognizes the flag", () =>
    Effect.gen(function* () {
      const result = yield* parse(stackRoot, ["start", "--runtime", "bogus"]);
      expect(result.failed).toBe(true);
      expect(result.message).toContain('Invalid value for flag --runtime: "bogus"');
    }),
  );
});
