import { Effect, FileSystem, Path } from "effect";
import { bold } from "../../../../../command-internal/colors.ts";
import { resolveYes } from "../../../../../command-internal/global-flags.ts";
import { validateWorkdirIsDirectory } from "../../../../../command-internal/workdir-validation.ts";
import { CommandSettings } from "../../../../../config/command-settings.service.ts";
import {
  ComputeFunctionsInputRequiredError,
  ComputeFunctionsNotServedError,
} from "../../../../../shared/compute/compute.errors.ts";
import { displayPath } from "../../../../../shared/compute/compute-paths.ts";
import {
  encodeFunctionsManifest,
  FUNCTIONS_MANIFEST_FILE,
  FUNCTIONS_SUBDIR,
  withoutFunctions,
} from "../../../../../shared/compute/functions-manifest.ts";
import { withoutImportScopes } from "../../../../../shared/compute/functions-import-scopes.ts";
import { Output } from "../../../../../shared/output/output.service.ts";
import { Tty } from "../../../../../shared/runtime/tty.service.ts";
import { TelemetryState } from "../../../../../telemetry/telemetry-state.service.ts";
import { emitComputeMachineOutput, computeMachineOutputRequested } from "../../compute.output.ts";
import { ComputeNewWorkdirError } from "../../new/new.errors.ts";
import { loadGatewayCompute } from "../gateway-compute.ts";
import type { ComputeFunctionsDeleteFlags } from "./delete.command.ts";

/**
 * `supabase compute functions delete <name>` — remove functions from a functions compute on disk.
 * The manifest and `deno.json` are rewritten before the directories go, so a failure part-way
 * never leaves `functions.json` naming a function that has no source.
 */
export const computeFunctionsDelete = Effect.fn("compute.functions.delete")(function* (
  flags: ComputeFunctionsDeleteFlags,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const tty = yield* Tty;
  const telemetryState = yield* TelemetryState;
  const cliSettings = yield* CommandSettings;
  const yes = yield* resolveYes;

  yield* Effect.gen(function* () {
    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new ComputeNewWorkdirError({ message: error.message })),
    );

    const machineOutput = yield* computeMachineOutputRequested();
    const canPrompt =
      output.format === "text" && output.interactive && !machineOutput && tty.stdinIsTty;

    const gateway = yield* loadGatewayCompute(flags.name);
    const served = Object.keys(gateway.manifest.functions);

    const requested = [...new Set(flags.function)];
    const unknown = requested.filter((slug) => !served.includes(slug));
    if (unknown.length > 0) {
      return yield* new ComputeFunctionsNotServedError({
        detail: `"${gateway.name}" does not serve ${unknown.join(", ")}.`,
        suggestion: `It serves: ${served.join(", ") || "no functions"}.`,
      });
    }

    const selected =
      requested.length > 0
        ? requested
        : canPrompt
          ? yield* output.promptMultiSelect(
              `Which functions should be removed from "${gateway.name}"? Type to search.`,
              served.map((slug) => ({ value: slug, label: slug })),
              {
                searchable: true,
                required: true,
                placeholder: "Search functions",
                stream: "stderr",
              },
            )
          : yield* new ComputeFunctionsInputRequiredError({
              detail: "No functions were chosen to remove, and there is no terminal to ask on.",
              suggestion: "Pass --function <slug> for each function to remove.",
            });
    if (selected.length === 0) {
      return;
    }

    if (!yes) {
      if (!canPrompt) {
        return yield* new ComputeFunctionsInputRequiredError({
          detail: `Removing ${selected.join(", ")} deletes their local source, including your edits.`,
          suggestion: "Pass --yes to confirm.",
        });
      }
      const confirmed = yield* output.promptConfirm(
        `Remove ${selected.join(", ")} from "${gateway.name}"? Their local source, including your edits, is deleted.`,
        { defaultValue: false },
      );
      if (!confirmed) {
        yield* output.info("Nothing was removed.");
        return;
      }
    }

    yield* Effect.annotateCurrentSpan("function.count", selected.length);
    const manifestPath = path.join(gateway.dir, FUNCTIONS_MANIFEST_FILE);
    const denoJson = path.join(gateway.dir, "deno.json");
    const remaining = withoutFunctions(gateway.manifest, selected);
    yield* fs.writeFileString(manifestPath, encodeFunctionsManifest(remaining));
    const config = yield* fs.readFileString(denoJson).pipe(Effect.option);
    if (config._tag === "Some") {
      const next = withoutImportScopes(config.value, selected);
      if (next !== config.value) {
        yield* fs.writeFileString(denoJson, next);
      }
    }
    for (const slug of selected) {
      yield* fs.remove(path.join(gateway.dir, FUNCTIONS_SUBDIR, slug), {
        recursive: true,
        force: true,
      });
    }

    const sourceDisplay = cliSettings.explicitWorkdir
      ? gateway.dir
      : displayPath(path, gateway.project.projectRoot, gateway.dir);
    const payload = {
      compute_name: gateway.name,
      source: sourceDisplay,
      removed_functions: selected,
      remaining_functions: Object.keys(remaining.functions),
    };
    if (yield* emitComputeMachineOutput(payload)) {
      return;
    }
    if (output.format !== "text") {
      yield* output.success("", payload);
      return;
    }
    yield* output.raw(
      `Removed ${selected.join(", ")} from ${bold(sourceDisplay, process.stdout)}\n`,
    );
  }).pipe(Effect.ensuring(telemetryState.flush));
});
