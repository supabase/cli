import type { CliConfigConvertError, MovedTomlComment } from "@supabase/config/effect/convert";

import { escapeControlCharacters } from "../../../shared/output/escape-control-characters.ts";
import { shellQuoteArgument, type ShellPlatform } from "../../../command-internal/shell-quote.ts";

const safe = escapeControlCharacters;

export const CONFIG_JSONC_MIN_CLI_VERSION = "3.1.0";

export function dryRunMessage(
  vscodeWouldUpdate: boolean,
  tomlPath: string,
  jsoncPath: string,
  backupPath: string,
): string {
  return vscodeWouldUpdate
    ? `Dry run: would write ${safe(jsoncPath)}, move ${safe(tomlPath)} to ${safe(backupPath)}, and add the schema domain to .vscode/settings.json.`
    : `Dry run: would write ${safe(jsoncPath)} and move ${safe(tomlPath)} to ${safe(backupPath)}.`;
}

export function alreadyConvertedMessage(jsonPath: string): string {
  return `${safe(jsonPath)} is already the project config; nothing to convert.`;
}

export function jsonPrecedenceMessage(tomlPath: string, jsonPath: string): string {
  return `${safe(tomlPath)} is ignored because ${safe(jsonPath)} takes precedence. Delete ${safe(jsonPath)} first to convert ${safe(tomlPath)} again.`;
}

export function convertedMessage(tomlPath: string, jsoncPath: string): string {
  return `Converted ${safe(tomlPath)} to ${safe(jsoncPath)}.`;
}

/** The command that restores config.toml from `backup`, with paths prefixed by `root` (the project root relative to the cwd). */
export function undoCommand(root: string, backup: string, platform: ShellPlatform): string {
  const at = (file: string) => shellQuoteArgument(root === "" ? file : `${root}/${file}`, platform);
  return platform === "windows"
    ? `Move-Item -LiteralPath ${at(backup)} -Destination ${at("supabase/config.toml")}; if ($?) { Remove-Item -LiteralPath ${at("supabase/config.jsonc")} }`
    : `mv -- ${at(backup)} ${at("supabase/config.toml")} && rm -- ${at("supabase/config.jsonc")}`;
}

const COMPATIBILITY_LINES = [
  `Supabase CLI versions before ${CONFIG_JSONC_MIN_CLI_VERSION} ignore config.jsonc and run with defaults.`,
  "Upgrade the Supabase CLI on every machine and CI job that uses this project.",
] as const;

export function minVersionWarning(dryRun: boolean, undo: string): string {
  return `${COMPATIBILITY_LINES.join(" ")} ${dryRun ? "To undo after converting" : "To undo"}, run: ${undo}`;
}

const TRUSTED_DOMAIN = "https://supabase.com/schemas/";

const VSCODE_MANUAL_STEP = `Add "${TRUSTED_DOMAIN}": true under "json.schemaDownload.trustedDomains" to trust the config schema.`;

function vscodeFailureWarning(detail: string): string {
  return `Could not update .vscode/settings.json: ${detail}. ${VSCODE_MANUAL_STEP}`;
}

export function refusalMessage(error: CliConfigConvertError, filePath: string): string {
  const location = error.sourceLine === undefined ? "" : ` at line ${error.sourceLine}`;
  return `cannot convert ${safe(filePath)}${location}: ${error.detail}. ${safe(filePath)} was not changed.`;
}

export function notUtf8Message(tomlPath: string): string {
  return `cannot convert ${safe(tomlPath)}: it is not valid UTF-8, which TOML requires. Re-save it as UTF-8 and rerun the command. ${safe(tomlPath)} was not changed.`;
}

export function tomlSymlinkMessage(tomlPath: string): string {
  return `cannot convert ${safe(tomlPath)}: it is a symbolic link, and converting it would leave the file it points to behind. Replace the link with the file itself, then rerun the command. ${safe(tomlPath)} was not changed.`;
}

export function jsoncSymlinkMessage(jsoncPath: string, tomlPath: string): string {
  return `${safe(jsoncPath)} is a symbolic link to a file that does not exist. Remove it, then rerun the command. ${safe(tomlPath)} was not changed.`;
}

export function writeFailureMessage(cause: string, tomlPath: string): string {
  return `${cause}. ${safe(tomlPath)} was not changed.`;
}

export function jsoncAppearedMessage(jsoncPath: string, tomlPath: string): string {
  return `${safe(jsoncPath)} appeared while config convert was running, so it was left as is and ${safe(tomlPath)} is unchanged. Check which file you want to keep; another conversion may have finished first.`;
}

export function jsoncRemovedNote(jsoncPath: string, tomlPath: string): string {
  return `Removed ${safe(jsoncPath)} and kept ${safe(tomlPath)}; rerun the command to convert the current file.`;
}

export function jsoncChangedNote(jsoncPath: string, tomlPath: string): string {
  return `${safe(jsoncPath)} changed after config convert wrote it, so it was left as is alongside ${safe(tomlPath)}; ${safe(jsoncPath)} takes precedence, so check which file you want to keep.`;
}

export function jsoncRemovalFailureNote(
  cause: string,
  jsoncPath: string,
  tomlPath: string,
): string {
  return `Could not remove the new ${safe(jsoncPath)} (${cause}); it takes precedence over ${safe(tomlPath)}, so delete it before rerunning the command.`;
}

export function backupCheckFailureMessage(cause: string, tomlPath: string): string {
  return `Could not check for an existing backup of ${safe(tomlPath)}: ${cause}. ${safe(tomlPath)} was not changed.`;
}

export function backupUnverifiedMessage(
  tomlPath: string,
  jsoncPath: string,
  backupPath: string,
  cause: string,
  undo: string,
): string {
  return `Converted ${safe(tomlPath)} to ${safe(jsoncPath)} and moved it to ${safe(backupPath)}, but could not read the backup to confirm ${safe(tomlPath)} did not change during the run: ${cause}. Compare ${safe(backupPath)} with ${safe(jsoncPath)}; to undo, run: ${undo}`;
}

export function backupFailureMessage(
  tomlPath: string,
  backupPath: string,
  cause: string,
  note: string,
): string {
  return `Could not move ${safe(tomlPath)} to ${safe(backupPath)}: ${cause}. ${note}`;
}

export function tomlChangedMessage(
  tomlPath: string,
  jsoncPath: string,
  backupPath: string,
  undo: string,
): string {
  return `${safe(tomlPath)} changed while config convert was running, so ${safe(jsoncPath)} holds the earlier version. The latest ${safe(tomlPath)} is at ${safe(backupPath)}; to restore it, run: ${undo}, then rerun the command.`;
}

function movedCommentsWarning(moved: ReadonlyArray<MovedTomlComment>): ReadonlyArray<string> {
  if (moved.length === 0) {
    return [];
  }
  return [
    `Moved ${moved.length} comment(s) that were inside nested arrays or inline tables to the line above their key:`,
    ...moved.map(
      (comment) => `  line ${comment.line} → ${comment.anchor.join(".")}: ${comment.text}`,
    ),
  ];
}

export function convertWarnings(input: {
  readonly dryRun: boolean;
  readonly undo: string;
  readonly moved: ReadonlyArray<MovedTomlComment>;
  readonly vscodeFailure: string | undefined;
}): ReadonlyArray<string> {
  return [
    ...movedCommentsWarning(input.moved),
    minVersionWarning(input.dryRun, input.undo),
    ...(input.vscodeFailure === undefined ? [] : [vscodeFailureWarning(input.vscodeFailure)]),
  ];
}

/** ANSI styling applied to the text report; the handler passes stream-gated colours. */
export interface ReportStyle {
  readonly bold: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly green: (text: string) => string;
  readonly yellow: (text: string) => string;
  readonly blue: (text: string) => string;
  readonly code: (text: string) => string;
}

const plain = (text: string) => text;

export const PLAIN_REPORT_STYLE: ReportStyle = {
  bold: plain,
  dim: plain,
  green: plain,
  yellow: plain,
  blue: plain,
  code: plain,
};

/** Renders the text-mode summary of a conversion, or of the conversion `--dry-run` previews. */
export function convertReport(
  input: {
    readonly dryRun: boolean;
    readonly tomlPath: string;
    readonly jsoncPath: string;
    readonly backupPath: string;
    readonly undo: string;
    readonly moved: ReadonlyArray<MovedTomlComment>;
    readonly vscodeUpdated: boolean;
    readonly vscodeFailure: string | undefined;
  },
  style: ReportStyle = PLAIN_REPORT_STYLE,
): string {
  const { bold, dim, green, yellow, blue, code } = style;
  const verb = (planned: string, done: string) => (input.dryRun ? planned : done);
  const change = (marker: string, planned: string, done: string, target: string) =>
    `    ${marker} ${verb(planned, done).padEnd(input.dryRun ? 6 : 7)}  ${target}`;
  const lines: Array<string> = input.dryRun
    ? [
        `${green("✓")} ${bold("Config conversion preview")}`,
        `  ${dim("Dry run. No files were changed.")}`,
      ]
    : [`${green("✓")} ${bold(`Converted ${safe(input.tomlPath)} to ${safe(input.jsoncPath)}`)}`];

  lines.push(
    "",
    `  ${bold(verb("Planned changes", "Changes"))}`,
    change(green("+"), "Create", "Created", code(safe(input.jsoncPath))),
    change(
      blue(">"),
      "Move",
      "Moved",
      `${code(safe(input.tomlPath))} ${dim("to")} ${code(safe(input.backupPath))}`,
    ),
  );
  if (input.vscodeUpdated) {
    lines.push(
      change(
        yellow("~"),
        "Update",
        "Updated",
        `${code(".vscode/settings.json")} ${dim(`(trusts ${TRUSTED_DOMAIN})`)}`,
      ),
    );
  }

  if (input.moved.length > 0) {
    const count = input.moved.length;
    lines.push(
      "",
      `  ${blue("ℹ")} ${bold(`${count} ${count === 1 ? "comment" : "comments"} relocated`)}`,
      `    ${dim("Comments inside nested arrays or inline tables move to the line above their key.")}`,
      ...input.moved.map(
        (comment) =>
          `    line ${comment.line} → ${code(escapeControlCharacters(comment.anchor.join(".")))}  ${dim(escapeControlCharacters(comment.text))}`,
      ),
    );
  }

  if (input.vscodeFailure !== undefined) {
    lines.push(
      "",
      `  ${yellow("⚠")} ${bold("Could not update .vscode/settings.json")}`,
      `    ${input.vscodeFailure}.`,
      `    ${VSCODE_MANUAL_STEP}`,
    );
  }

  lines.push(
    "",
    `  ${yellow("⚠")} ${bold("Compatibility")}`,
    ...COMPATIBILITY_LINES.map((line) => `    ${line}`),
    "",
    `  ${dim(verb("To undo after converting:", "To undo:"))}`,
    `    ${code(input.undo)}`,
    "",
  );
  return lines.join("\n");
}

interface PayloadInput {
  readonly schema: string;
  readonly backup: string;
  readonly moved: ReadonlyArray<MovedTomlComment>;
  readonly warnings: ReadonlyArray<string>;
}

function payloadBase(input: PayloadInput) {
  return {
    path: "supabase/config.jsonc",
    schema: input.schema,
    moved_comments: input.moved.map((comment) => ({
      line: comment.line,
      key: comment.anchor.join("."),
      text: comment.text,
    })),
    min_cli_version: CONFIG_JSONC_MIN_CLI_VERSION,
    warnings: input.warnings,
  };
}

export function convertPayload(input: PayloadInput & { readonly vscodeUpdated: boolean }) {
  return {
    ...payloadBase(input),
    converted: true,
    backup: input.backup,
    vscode_settings_updated: input.vscodeUpdated,
  };
}

export function dryRunPayload(
  input: PayloadInput & { readonly vscodeWouldUpdate: boolean; readonly content: string },
) {
  return {
    ...payloadBase(input),
    converted: false,
    dry_run: true,
    would_backup: input.backup,
    would_update_vscode_settings: input.vscodeWouldUpdate,
    content: input.content,
  };
}

export function alreadyConvertedPayload(jsonFile: string) {
  return { converted: false, path: `supabase/${jsonFile}` };
}
