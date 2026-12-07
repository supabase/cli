import { CliOutput } from "effect/cli";
import {
  permissionSectionForHelp,
  renderPermissionsSection,
} from "../../command-internal/command-permissions/help-section.ts";
import type {
  CliErrorSuggestionContext,
  FormattedCliError,
} from "../cli/subcommand-flag-suggestions.ts";
import { formatCliErrorsForDisplay } from "../cli/subcommand-flag-suggestions.ts";
import { labelSubcommands, targetHelpFor, withRemoteFlagUsage } from "./target-help.ts";
import type { HelpSection } from "../spark-surface/strategy.ts";

function stripSingleErrorHeader(text: string): string {
  const prefix = "\nERROR\n  ";
  return text.startsWith(prefix) ? text.slice(prefix.length) : text.trimStart();
}

function insertBeforeUsage(text: string, section: string): string {
  const at = `\n${text}`.indexOf("\nUSAGE\n");
  return at === -1 ? text : `${text.slice(0, at)}${section}\n\n${text.slice(at)}`;
}

/** A section of a command's help: its title line, then its lines indented. */
const renderHelpSection = ({ title, lines }: HelpSection) =>
  [title, ...lines.map((line) => `  ${line}`)].join("\n");

export function textCliOutputFormatter(
  context?: CliErrorSuggestionContext,
  helpSections: (commandPath: ReadonlyArray<string>) => ReadonlyArray<HelpSection> = () => [],
): CliOutput.Formatter {
  const base = CliOutput.defaultFormatter({ colors: false });
  const formatErrorMessage = (error: FormattedCliError) =>
    error.changed ? error.message : stripSingleErrorHeader(base.formatErrors([error.source]));

  return {
    ...base,
    formatHelpDoc: (doc) => {
      const text = base.formatHelpDoc(
        withRemoteFlagUsage(labelSubcommands(doc, context?.rootCommand)),
      );
      const target = targetHelpFor(doc);
      const withTarget =
        target === undefined ? text : insertBeforeUsage(text, `TARGET\n  ${target.summary}`);
      const section = permissionSectionForHelp(doc);
      const withPermissions =
        section === undefined
          ? withTarget
          : `${withTarget}\n\n${renderPermissionsSection(section)}`;
      return [
        withPermissions,
        ...helpSections(doc.commandPath?.slice(1) ?? []).map(renderHelpSection),
      ].join("\n\n");
    },
    formatErrors: (errors) => {
      const formatted = formatCliErrorsForDisplay(errors, context);
      if (!formatted.changed) return base.formatErrors(errors);
      if (formatted.errors.length === 0) return "";
      if (formatted.errors.length === 1) {
        const [error] = formatted.errors;
        if (!error) return "";
        return error.changed ? `\nERROR\n  ${error.message}` : base.formatErrors([error.source]);
      }

      const sections = ["\nERRORS"];
      const grouped = new Map<string, Array<FormattedCliError>>();
      for (const error of formatted.errors) {
        const group = grouped.get(error._tag) ?? [];
        group.push(error);
        grouped.set(error._tag, group);
      }
      for (const group of grouped.values()) {
        for (const error of group) {
          sections.push(`  ${formatErrorMessage(error)}`);
        }
      }
      return sections.join("\n");
    },
    formatVersion: (_name, version) => version,
  };
}
