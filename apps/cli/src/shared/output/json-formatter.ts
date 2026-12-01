import type { CliOutput, HelpDoc } from "effect/cli";
import { withDeprecatedDescriptions } from "./subcommand-help.ts";
import { withOptionalSubcommandUsage } from "./optional-subcommand-usage.ts";
import { permissionSectionForHelp } from "../../command-internal/command-permissions/help-section.ts";
import { withoutRejectedOutputFlag } from "../../command-internal/output-formats.ts";
import type { CliErrorSuggestionContext } from "../cli/subcommand-flag-suggestions.ts";
import { cliErrorCode, formatCliErrorsForDisplay } from "../cli/subcommand-flag-suggestions.ts";
import { subcommandScopes, targetHelpFor, withRemoteFlagValue } from "./target-help.ts";

export function jsonCliOutputFormatter(context?: CliErrorSuggestionContext): CliOutput.Formatter {
  return {
    formatHelpDoc: (doc: HelpDoc.HelpDoc) => {
      const scopes = subcommandScopes(doc, context?.rootCommand);
      const target = targetHelpFor(doc);
      const permissions = permissionSectionForHelp(doc);
      const { annotations: _annotations, ...serializable } = withOptionalSubcommandUsage(
        withRemoteFlagValue(
          withDeprecatedDescriptions(withoutRejectedOutputFlag(doc), context?.rootCommand),
        ),
      );
      return JSON.stringify({
        _tag: "Help",
        doc: {
          ...serializable,
          ...(target === undefined ? {} : { target }),
          ...(serializable.subcommands === undefined
            ? {}
            : {
                subcommands: serializable.subcommands.map((group) => ({
                  ...group,
                  commands: group.commands.map((sub) => {
                    const scope = scopes.get(sub.name);
                    return scope === undefined ? sub : { ...sub, target: { scope } };
                  }),
                })),
              }),
        },
        ...(permissions === undefined ? {} : { permissions }),
      });
    },
    formatCliError: (error) =>
      JSON.stringify({
        _tag: "Error",
        error: { code: cliErrorCode(error), message: error.message },
      }),
    formatError: (error) =>
      JSON.stringify({ _tag: "Error", error: { code: error._tag, message: error.message } }),
    formatVersion: (name, version) => JSON.stringify({ _tag: "Version", name, version }),
    formatErrors: (errors) =>
      JSON.stringify({
        _tag: "Errors",
        errors: formatCliErrorsForDisplay(errors, context).errors.map((e) => ({
          code: e._tag,
          message: e.message,
        })),
      }),
  };
}
