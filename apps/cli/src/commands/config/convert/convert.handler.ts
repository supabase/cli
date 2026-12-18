import { convertCliConfigTomlToJsonc } from "@supabase/config/effect/convert";
import { Effect, FileSystem, Option, Path } from "effect";

import { escapeControlCharacters } from "../../../shared/output/escape-control-characters.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { unsupportedOutputFlagMessage } from "../../../command-internal/output-formats.ts";
import { validateWorkdirIsDirectory } from "../../../command-internal/workdir-validation.ts";
import { trustSupabaseSchemaDomain } from "../../../shared/init/project-init.ts";
import { InitParseSettingsError } from "../../../shared/init/project-init.errors.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import {
  PropConvertMovedCommentCount,
  PropConvertTarget,
} from "../../../shared/telemetry/event-catalog.ts";
import { recordCommandTelemetry } from "../../../telemetry/command-telemetry-attributes.ts";
import type { ConfigConvertFlags } from "./convert.command.ts";
import {
  ConfigConvertAlreadyJsonError,
  ConfigConvertLoadConfigError,
  ConfigConvertOutputFlagUnsupportedError,
  ConfigConvertReasonWithoutTomlTargetError,
  ConfigConvertUnsupportedError,
  ConfigConvertWorkdirError,
} from "./convert.errors.ts";
import {
  alreadyConvertedMessage,
  alreadyConvertedPayload,
  convertedMessage,
  convertPayload,
  convertReport,
  convertWarnings,
  dryRunMessage,
  dryRunPayload,
  jsonPrecedenceMessage,
  refusalMessage,
  jsoncAppearedMessage,
  jsoncChangedNote,
  jsoncRemovedNote,
  jsoncSymlinkMessage,
  notUtf8Message,
  tomlSymlinkMessage,
  backupCheckFailureMessage,
  backupFailureMessage,
  backupUnverifiedMessage,
  jsoncRemovalFailureNote,
  tomlChangedMessage,
  undoCommand,
  writeFailureMessage,
} from "./convert.format.ts";
import {
  freeBackupPath,
  isSymlink,
  readConfigDocument,
  reportStyle,
  requireUtf8,
  writeConversion,
} from "./convert.shared.ts";
import { configConvertToToml } from "./convert-to-toml.handler.ts";
import { REASON_WITHOUT_TOML_TARGET_MESSAGE } from "./convert-to-toml.format.ts";

const trustSchemaDomainInVscode = Effect.fn("config.convert.vscode")(function* (
  workdir: string,
  dryRun: boolean,
) {
  const result = yield* trustSupabaseSchemaDomain(workdir, { dryRun }).pipe(
    Effect.match({
      onSuccess: (updated): { readonly updated: boolean; readonly failure?: string } => ({
        updated,
      }),
      onFailure: (error) => ({
        updated: false,
        failure: error instanceof InitParseSettingsError ? error.detail : error.message,
      }),
    }),
  );
  yield* Effect.annotateCurrentSpan("config.vscode_updated", result.updated);
  return result;
});

const refuseSymlinks = Effect.fnUntraced(function* (tomlPath: string, jsoncPath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* isSymlink(fs, tomlPath)) {
    return yield* new ConfigConvertUnsupportedError({ message: tomlSymlinkMessage(tomlPath) });
  }
  if (yield* isSymlink(fs, jsoncPath)) {
    return yield* new ConfigConvertUnsupportedError({
      message: jsoncSymlinkMessage(jsoncPath, tomlPath),
    });
  }
});

export const configConvert = Effect.fn("config.convert")(function* (flags: ConfigConvertFlags) {
  const output = yield* Output;
  const telemetryState = yield* TelemetryState;
  const cliSettings = yield* CommandSettings;
  const outputFlag = yield* OutputFlag;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;

  yield* Effect.gen(function* () {
    yield* recordCommandTelemetry({ [PropConvertTarget]: flags.to === "toml" ? "toml" : "jsonc" });
    if (Option.isSome(outputFlag)) {
      return yield* new ConfigConvertOutputFlagUnsupportedError({
        message: unsupportedOutputFlagMessage("config convert"),
      });
    }

    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new ConfigConvertWorkdirError({ message: error.message })),
    );

    if (Option.isSome(flags.reason) && flags.to !== "toml") {
      return yield* new ConfigConvertReasonWithoutTomlTargetError({
        message: REASON_WITHOUT_TOML_TARGET_MESSAGE,
      });
    }
    if (flags.to === "toml") {
      return yield* configConvertToToml(flags);
    }

    yield* Effect.annotateCurrentSpan("config.dry_run", flags.dryRun);
    yield* Effect.annotateCurrentSpan("config.convert.target", "jsonc");
    const parsed = yield* readConfigDocument();
    const configDir = path.dirname(parsed.path);
    if (parsed.format === "json") {
      const tomlExists = yield* fs
        .exists(path.join(configDir, "config.toml"))
        .pipe(
          Effect.mapError((cause) => new ConfigConvertLoadConfigError({ message: cause.message })),
        );
      if (tomlExists) {
        return yield* new ConfigConvertAlreadyJsonError({
          message: jsonPrecedenceMessage(path.join(configDir, "config.toml"), parsed.path),
        });
      }
      if (output.format === "text") {
        yield* output.raw(`${alreadyConvertedMessage(parsed.path)}\n`);
      } else {
        yield* output.success(
          alreadyConvertedMessage(parsed.path),
          alreadyConvertedPayload(path.basename(parsed.path)),
        );
      }
      return;
    }

    yield* requireUtf8(parsed.path, notUtf8Message(parsed.path));
    const outcome = yield* convertCliConfigTomlToJsonc(parsed.rawText).pipe(
      Effect.catchTag(
        "CliConfigConvertError",
        (error) =>
          new ConfigConvertUnsupportedError({ message: refusalMessage(error, parsed.path) }),
      ),
      Effect.withSpan("config.convert.render"),
    );
    yield* Effect.annotateCurrentSpan({
      "config.schema_source": outcome.schemaSource,
      "config.comment_count": outcome.commentCount,
      "config.moved_comment_count": outcome.movedComments.length,
    });
    yield* recordCommandTelemetry({ [PropConvertMovedCommentCount]: outcome.movedComments.length });

    const jsoncPath = path.join(configDir, "config.jsonc");
    yield* refuseSymlinks(parsed.path, jsoncPath);
    const backupPath = yield* freeBackupPath(configDir, "config.toml", (cause) =>
      backupCheckFailureMessage(cause, parsed.path),
    );
    const backup = `supabase/${path.basename(backupPath)}`;
    const windows = runtimeInfo.platform === "win32";
    const root = path.relative(runtimeInfo.cwd, cliSettings.workdir);
    const undo = undoCommand(
      windows ? root.replaceAll("\\", "/") : root,
      backup,
      windows ? "windows" : "posix",
    );

    if (flags.dryRun) {
      const vscode = yield* trustSchemaDomainInVscode(cliSettings.workdir, true);
      const warnings = convertWarnings({
        dryRun: true,
        undo,
        moved: outcome.movedComments,
        vscodeFailure: vscode.failure,
      });
      const message = dryRunMessage(vscode.updated, parsed.path, jsoncPath, backupPath);
      if (output.format === "text") {
        yield* output.raw(outcome.text);
        yield* output.raw(
          `\n${convertReport(
            {
              dryRun: true,
              tomlPath: parsed.path,
              jsoncPath,
              backupPath,
              undo,
              moved: outcome.movedComments,
              vscodeUpdated: vscode.updated,
              vscodeFailure: vscode.failure,
            },
            reportStyle(process.stderr),
          )}`,
          "stderr",
        );
      } else {
        yield* output.success(
          message,
          dryRunPayload({
            schema: outcome.schemaRef,
            backup,
            moved: outcome.movedComments,
            vscodeWouldUpdate: vscode.updated,
            warnings,
            content: outcome.text,
          }),
        );
      }
      return;
    }

    yield* writeConversion({
      sourcePath: parsed.path,
      targetPath: jsoncPath,
      backupPath,
      text: outcome.text,
      sourceText: parsed.rawText,
      messages: {
        permissions: (cause) =>
          `Could not read the permissions of ${escapeControlCharacters(parsed.path)}: ${cause}. Nothing was converted.`,
        write: (cause) => writeFailureMessage(cause, parsed.path),
        targetAppeared: jsoncAppearedMessage(jsoncPath, parsed.path),
        rollback: {
          removed: jsoncRemovedNote(jsoncPath, parsed.path),
          changed: jsoncChangedNote(jsoncPath, parsed.path),
          removalFailure: (cause) => jsoncRemovalFailureNote(cause, jsoncPath, parsed.path),
        },
        backupFailure: (cause, note) => backupFailureMessage(parsed.path, backupPath, cause, note),
        backupUnverified: (cause) =>
          backupUnverifiedMessage(parsed.path, jsoncPath, backupPath, cause, undo),
        sourceChanged: tomlChangedMessage(parsed.path, jsoncPath, backupPath, undo),
      },
    });

    const vscode = yield* trustSchemaDomainInVscode(cliSettings.workdir, false);

    if (output.format === "text") {
      yield* output.raw(
        convertReport(
          {
            dryRun: false,
            tomlPath: parsed.path,
            jsoncPath,
            backupPath,
            undo,
            moved: outcome.movedComments,
            vscodeUpdated: vscode.updated,
            vscodeFailure: vscode.failure,
          },
          reportStyle(process.stdout),
        ),
      );
    } else {
      yield* output.success(
        convertedMessage(parsed.path, jsoncPath),
        convertPayload({
          schema: outcome.schemaRef,
          backup,
          moved: outcome.movedComments,
          vscodeUpdated: vscode.updated,
          warnings: convertWarnings({
            dryRun: false,
            undo,
            moved: outcome.movedComments,
            vscodeFailure: vscode.failure,
          }),
        }),
      );
    }
  }).pipe(Effect.ensuring(telemetryState.flush));
});
