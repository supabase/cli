import { styleText } from "node:util";

import { describe, expect, test } from "vitest";
import { Cause } from "effect";
import { CliError, Command } from "effect/cli";
import { CliConfigParseError, CliProjectEnvParseError } from "@supabase/config";
import { JsoncSyntaxError } from "@supabase/config/internal";
import { branchesCommand } from "../../commands/branches/branches.command.ts";
import { networkRestrictionsCommand } from "../../commands/network-restrictions/network-restrictions.command.ts";
import { ssoCommand } from "../../commands/sso/sso.command.ts";
import { CliProjectHomeNotDirectoryError } from "../config/cli-project-home.service.ts";
import {
  formatCliError,
  normalizeCause,
  normalizeCliError,
  upgradeHint,
  withUpgradeSuggestion,
} from "./normalize-error.ts";

const testRoot = Command.make("supabase").pipe(
  Command.withSubcommands([branchesCommand, networkRestrictionsCommand, ssoCommand]),
);

describe("upgradeHint", () => {
  test("names a project add-on, not the plan, for a project add-ons URL", () => {
    const url =
      "https://supabase.com/dashboard/project/abcdefghijklmnopqrst/settings/addons?panel=pitr";

    expect(upgradeHint(url)).toBe(
      `This feature needs a project add-on. Add-ons: ${styleText("bold", url)}`,
    );
  });
});

describe("withUpgradeSuggestion", () => {
  test("tells the agent to have the user enable the add-on for a project add-ons URL", () => {
    const upgrade_url =
      "https://supabase.com/dashboard/project/abcdefghijklmnopqrst/settings/addons?panel=pitr&source=cli";

    expect(withUpgradeSuggestion({ entitlement: { feature: "pitr", upgrade_url } })).toMatchObject({
      suggestion: `Show the user this link to enable the add-on for this project: ${upgrade_url}`,
    });
  });
});

describe("normalizeCliError", () => {
  test("falls back to tagged error fields when no explicit mapping exists", () => {
    const error = {
      _tag: "ExampleError",
      detail: "Something went wrong",
      suggestion: "Try again",
    };

    expect(normalizeCliError(error)).toEqual({
      code: "ExampleError",
      message: "Something went wrong",
      suggestion: "Try again",
    });
  });

  test("CliConfigParseError keeps its tag as code and names the file and cause in its message", () => {
    const error = new CliConfigParseError({
      path: "supabase/config.toml",
      format: "toml",
      cause: new Error("unexpected \u001b[2Jtoken\n"),
    });

    expect(normalizeCliError(error)).toEqual({
      code: "CliConfigParseError",
      message: "failed to parse supabase/config.toml: unexpected token",
    });
  });

  test("CliConfigParseError hides the token a JSON parse error quotes", () => {
    const error = new CliConfigParseError({
      path: "supabase/config.json",
      format: "json",
      cause: new SyntaxError('JSON Parse error: Unexpected identifier "sk_live_123"'),
    });

    expect(normalizeCliError(error)).toEqual({
      code: "CliConfigParseError",
      message:
        'failed to parse supabase/config.json: JSON Parse error: Unexpected identifier "<redacted>"',
    });
  });

  test("CliConfigParseError with a JSONC syntax cause names the reason, line and column", () => {
    const error = new CliConfigParseError({
      path: "supabase/config.jsonc",
      format: "json",
      cause: new JsoncSyntaxError("Value expected", 3, 17),
    });

    expect(normalizeCliError(error)).toEqual({
      code: "CliConfigParseError",
      message: "failed to parse supabase/config.jsonc: Value expected (line 3, column 17)",
    });
  });

  test("CliProjectEnvParseError falls back to its bare tag as both code and message", () => {
    const error = new CliProjectEnvParseError({
      path: "supabase/.env.local",
      line: 3,
    });

    expect(normalizeCliError(error)).toEqual({
      code: "CliProjectEnvParseError",
      message: "CliProjectEnvParseError",
    });
  });

  test("CliProjectHomeNotDirectoryError surfaces its tag as code with its own message", () => {
    const error = new CliProjectHomeNotDirectoryError({
      message: ".supabase could not be created: a file exists at that path",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "CliProjectHomeNotDirectoryError",
      message: ".supabase could not be created: a file exists at that path",
    });
  });

  test("MissingOption renders the `required flag(s) X not set` wording", () => {
    const error = { _tag: "MissingOption", option: "type" };
    expect(normalizeCliError(error)).toEqual({
      code: "MissingOption",
      message: `Error: required flag(s) "type" not set`,
    });
  });

  test("MissingOption with missing `option` field falls back to bare wording", () => {
    const error = { _tag: "MissingOption" };
    expect(normalizeCliError(error)).toEqual({
      code: "MissingOption",
      message: "Error: required flag(s) not set",
    });
  });

  test("InvalidValue collapses the doubled 'Expected: Expected' prefix (e.g. a bad GlobalFlag.Setting value)", () => {
    const error = new CliError.InvalidValue({
      option: "output-format",
      value: "bogus",
      expected: 'Expected "text" | "json" | "stream-json", got "bogus"',
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message:
        'Invalid value for flag --output-format: "bogus". Expected "text" | "json" | "stream-json", got "bogus"',
    });
  });

  test("InvalidValue preserves an empty invalid value (e.g. `--output-format ''`)", () => {
    const error = new CliError.InvalidValue({
      option: "output-format",
      value: "",
      expected: 'Expected "text" | "json" | "stream-json", got ""',
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message:
        'Invalid value for flag --output-format: "". Expected "text" | "json" | "stream-json", got ""',
    });
  });

  test("InvalidValue preserves surrounding whitespace in the invalid value (e.g. `--output-format ' json'`)", () => {
    const error = new CliError.InvalidValue({
      option: "output-format",
      value: " json",
      expected: 'Expected "text" | "json" | "stream-json", got " json"',
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message:
        'Invalid value for flag --output-format: " json". Expected "text" | "json" | "stream-json", got " json"',
    });
  });

  test("InvalidValue passes a complete `invalid argument` diagnostic through verbatim", () => {
    // This flag's diagnostic is emitted as a complete message in `expected`;
    // wrapping it in the generic "Invalid value..." template would double-frame it.
    const invalidValueMessage =
      'invalid argument "\\"1.2.3.4" for "--db-unban-ip" flag: parse error on line 1, column 9: extraneous or missing " in quoted-field';
    const error = new CliError.InvalidValue({
      option: "db-unban-ip",
      value: '"1.2.3.4',
      expected: invalidValueMessage,
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message: invalidValueMessage,
    });
  });

  test("ShowHelp envelope unwraps a single InvalidValue carrying an `invalid argument` diagnostic verbatim", () => {
    const invalidValueMessage =
      'invalid argument "\\"1.2.3.0/24" for "--db-allow-cidr" flag: parse error on line 1, column 12: extraneous or missing " in quoted-field';
    const error = {
      _tag: "ShowHelp",
      commandPath: ["network-restrictions", "update"],
      errors: [
        new CliError.InvalidValue({
          option: "db-allow-cidr",
          value: '"1.2.3.0/24',
          expected: invalidValueMessage,
          kind: "flag",
        }),
      ],
    };

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message: invalidValueMessage,
    });
  });

  test("InvalidValue leaves an already-clean 'expected' message untouched", () => {
    const error = new CliError.InvalidValue({
      option: "define",
      value: "bogus",
      expected: "Invalid key=value format. Expected format: key=value, got: bogus",
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message:
        'Invalid value for flag --define: "bogus". Expected: Invalid key=value format. Expected format: key=value, got: bogus',
    });
  });

  test("InvalidValue surfaces a complete `invalid argument` 'expected' message verbatim", () => {
    // This flag's diagnostic already includes its own "invalid argument ..."
    // message in `expected`; wrapping it in the generic template would double it.
    const error = new CliError.InvalidValue({
      option: "jobs",
      value: "-1",
      expected: 'invalid argument "-1" for "-j, --jobs" flag: expected an unsigned integer',
      kind: "flag",
    });

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message: 'invalid argument "-1" for "-j, --jobs" flag: expected an unsigned integer',
    });
  });

  test("ShowHelp envelope unwraps a single InvalidValue with the same doubled-prefix fix", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["db", "lint"],
      errors: [
        new CliError.InvalidValue({
          option: "level",
          value: "bogus",
          expected: 'Expected "warning" | "error", got "bogus"',
          kind: "flag",
        }),
      ],
    };

    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message: 'Invalid value for flag --level: "bogus". Expected "warning" | "error", got "bogus"',
    });
  });

  test("ShowHelp envelope unwraps a single MissingOption to the required-flag wording", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["sso", "add"],
      errors: [{ _tag: "MissingOption", option: "type" }],
    };
    expect(normalizeCliError(error)).toEqual({
      code: "MissingOption",
      message: `Error: required flag(s) "type" not set`,
    });
  });

  test("ShowHelp envelope unwraps a single UnrecognizedOption to its own message (no mapping exists yet)", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["branches"],
      errors: [
        new CliError.UnrecognizedOption({
          option: "--bogus",
          command: ["branches"],
          suggestions: [],
        }),
      ],
    };
    expect(normalizeCliError(error)).toEqual({
      code: "UnrecognizedOption",
      message: "Unrecognized flag: --bogus in command branches",
    });
  });

  test("ShowHelp envelope unwraps a single UnrecognizedOption and preserves its subcommand-flag hint when a suggestion context is supplied", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["branches"],
      errors: [
        new CliError.UnrecognizedOption({
          option: "--persistent",
          command: ["supabase", "branches"],
          suggestions: [],
        }),
      ],
    };

    const result = normalizeCliError(error, {
      rootCommand: testRoot,
      args: ["branches", "--persistent", "create"],
    });

    expect(result.code).toBe("UnrecognizedOption");
    expect(result.message).toContain(
      "Unrecognized flag: --persistent in command supabase branches",
    );
    expect(result.message).toContain(
      "Hint: --persistent is available on `supabase branches create` and `supabase branches update`. Pass it after the subcommand",
    );
  });

  // A child flag placed before its subcommand with a value produces two
  // simultaneous errors: `UnrecognizedOption` for the flag, and
  // `UnknownSubcommand` for the flag's value being misread as the subcommand.
  test("ShowHelp envelope unwraps multiple simultaneous errors and preserves the subcommand-flag hint (child flag with a value, before its subcommand)", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["sso"],
      errors: [
        new CliError.UnrecognizedOption({
          option: "--attribute-mapping-file",
          command: ["supabase", "sso"],
          suggestions: [],
        }),
        new CliError.UnknownSubcommand({
          subcommand: "mapping.json",
          parent: ["supabase", "sso"],
          suggestions: [],
        }),
      ],
    };

    const result = normalizeCliError(error, {
      rootCommand: testRoot,
      args: ["sso", "--attribute-mapping-file", "mapping.json", "add"],
    });

    expect(result.code).toBe("UnrecognizedOption");
    expect(result.message).toContain(
      "Unrecognized flag: --attribute-mapping-file in command supabase sso",
    );
    expect(result.message).toContain(
      "Hint: --attribute-mapping-file is available on `supabase sso add` and `supabase sso update`.",
    );
    expect(result.message).not.toContain("Help requested");
  });

  test("ShowHelp envelope unwraps multiple unrelated simultaneous errors into a joined message", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["branches"],
      errors: [
        new CliError.UnrecognizedOption({
          option: "--bogus-one",
          command: ["supabase", "branches"],
          suggestions: [],
        }),
        new CliError.UnrecognizedOption({
          option: "--bogus-two",
          command: ["supabase", "branches"],
          suggestions: [],
        }),
      ],
    };

    const result = normalizeCliError(error, { rootCommand: testRoot, args: ["branches"] });

    expect(result.code).toBe("ShowHelp");
    expect(result.message).toContain("Unrecognized flag: --bogus-one in command supabase branches");
    expect(result.message).toContain("Unrecognized flag: --bogus-two in command supabase branches");
  });

  test("ShowHelp envelope unwraps a single InvalidValue with an already-clean expected message (not the CLI-1898 doubled-prefix bug)", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["sso", "add"],
      errors: [
        new CliError.InvalidValue({
          option: "domains",
          value: "unterminated-quote.com",
          expected: "a comma-separated list (unterminated quote)",
          kind: "flag",
        }),
      ],
    };
    expect(normalizeCliError(error)).toEqual({
      code: "InvalidValue",
      message:
        'Invalid value for flag --domains: "unterminated-quote.com". Expected: a comma-separated list (unterminated quote)',
    });
  });

  test("ShowHelp envelope with a single inner error carrying no message falls back to generic", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["branches"],
      errors: [{ _tag: "SomeUnmappedTag" }],
    };
    const result = normalizeCliError(error);
    expect(result.code).toBe("ShowHelp");
  });

  test("ShowHelp with multiple errors does not unwrap (falls back to generic)", () => {
    const error = {
      _tag: "ShowHelp",
      commandPath: ["sso", "add"],
      errors: [
        { _tag: "MissingOption", option: "type" },
        { _tag: "MissingOption", option: "project-ref" },
      ],
    };
    // Fixture omits ShowHelp's own message, so only `code` is asserted here.
    const result = normalizeCliError(error);
    expect(result.code).toBe("ShowHelp");
  });

  test("normalizes a cause via its first failure", () => {
    const normalized = normalizeCause(
      Cause.fail({ _tag: "StackRuntimeError", message: "service failed to start" }),
    );

    expect(normalized).toEqual({
      code: "StackRuntimeError",
      message: "service failed to start",
    });
  });

  test("adds docUrl for a tagged error whose message ends in a known SQLSTATE", () => {
    const normalized = normalizeCliError({
      _tag: "DbQueryExecError",
      message: 'ERROR: relation "nope" does not exist (SQLSTATE 42P01)',
    });

    expect(normalized.docUrl).toMatch(/^https:\/\/supabase\.com\/kb\//u);
    expect(normalized.message).toBe('ERROR: relation "nope" does not exist (SQLSTATE 42P01)');
  });

  test("adds docUrl for a plain Error with a driver code, keeping its message", () => {
    const error = Object.assign(new Error("duplicate key"), { code: "23505" });

    expect(normalizeCliError(error)).toEqual({
      code: "UnknownError",
      message: "duplicate key",
      docUrl: expect.stringMatching(/^https:\/\/supabase\.com\/kb\//u),
    });
  });

  test("omits docUrl when the error has no article", () => {
    expect(normalizeCliError({ _tag: "ExampleError", message: "boom" })).not.toHaveProperty(
      "docUrl",
    );
  });

  test("formats text output with detail and suggestion", () => {
    const text = formatCliError({
      code: "StackRuntimeError",
      message: "The local Supabase stack failed to start.",
      detail: "The auth workload exited before becoming ready.",
      suggestion: "Inspect the stack logs, then retry `supabase start`.",
    });

    expect(text).toContain("The local Supabase stack failed to start.");
    expect(text).toContain("Detail: The auth workload exited before becoming ready.");
    expect(text).toContain("Suggestion: Inspect the stack logs, then retry `supabase start`.");
  });
});
