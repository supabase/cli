import { Effect, FileSystem, Option, Path, Ref } from "effect";
import { bold, yellow } from "../../../../../command-internal/colors.ts";
import { resolveProjectTarget } from "../../../../../command-internal/target/resolve-project-target.ts";
import { validateWorkdirIsDirectory } from "../../../../../command-internal/workdir-validation.ts";
import { CommandPlatformApiFactory } from "../../../../../auth/command-platform-api-factory.service.ts";
import { CommandSettings } from "../../../../../config/command-settings.service.ts";
import { displayPath } from "../../../../../shared/compute/compute-paths.ts";
import { FUNCTIONS_SUBDIR } from "../../../../../shared/compute/functions-manifest.ts";
import { Output } from "../../../../../shared/output/output.service.ts";
import { LinkedProjectCache } from "../../../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../../../telemetry/telemetry-state.service.ts";
import { emitComputeMachineOutput, computeMachineOutputRequested } from "../../compute.output.ts";
import { ComputeNewWorkdirError } from "../../new/new.errors.ts";
import { loadGatewayCompute } from "../gateway-compute.ts";
import {
  fetchFunctionsMetadata,
  migrateFunctionsInto,
  promptFunctionSelection,
  selectNamedFunctions,
} from "../new/new.migrate.ts";
import { Tty } from "../../../../../shared/runtime/tty.service.ts";
import type { ComputeFunctionsPullFlags } from "./pull.command.ts";

/**
 * `supabase compute functions pull <name>` — download deployed functions into an existing
 * functions compute and merge them into its `functions.json` and `deno.json`.
 *
 * A function the compute already holds is left alone unless `--force`, so a local edit is never
 * replaced silently. Nothing is changed on disk until everything that can be checked up front has
 * been, and a failed download removes the directories this run created.
 */
export const computeFunctionsPull = Effect.fn("compute.functions.pull")(function* (
  flags: ComputeFunctionsPullFlags,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const tty = yield* Tty;
  const telemetryState = yield* TelemetryState;
  const cliSettings = yield* CommandSettings;
  const linkedProjectCache = yield* LinkedProjectCache;
  const resolvedProjectRef = yield* Ref.make(Option.none<string>());

  yield* Effect.gen(function* () {
    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new ComputeNewWorkdirError({ message: error.message })),
    );

    const machineOutput = yield* computeMachineOutputRequested();
    const canPrompt =
      output.format === "text" && output.interactive && !machineOutput && tty.stdinIsTty;

    const gateway = yield* loadGatewayCompute(flags.name);

    const projectRef = yield* resolveProjectTarget(flags);
    yield* Ref.set(resolvedProjectRef, Option.some(projectRef));
    yield* Effect.annotateCurrentSpan("project.ref", projectRef);
    const api = yield* (yield* CommandPlatformApiFactory).make;
    const deployed = yield* fetchFunctionsMetadata(api, projectRef);

    const functionsDir = path.join(gateway.dir, FUNCTIONS_SUBDIR);
    const isLocal = Effect.fnUntraced(function* (slug: string) {
      return (
        gateway.manifest.functions[slug] !== undefined ||
        (yield* fs.exists(path.join(functionsDir, slug)))
      );
    });
    const local = new Set<string>();
    for (const entry of deployed) {
      if (yield* isLocal(entry.slug)) {
        local.add(entry.slug);
      }
    }

    const selected =
      flags.function.length > 0
        ? yield* selectNamedFunctions(deployed, flags.function)
        : canPrompt
          ? yield* promptFunctionSelection(deployed, {
              local,
              message: `Which functions should "${gateway.name}" pull? Type to search.`,
            })
          : deployed;

    const kept = flags.force ? [] : selected.filter((entry) => local.has(entry.slug));
    const toPull = flags.force ? selected : selected.filter((entry) => !local.has(entry.slug));
    if (kept.length > 0 && output.format === "text") {
      yield* output.raw(
        `${yellow("WARNING:")} skipped ${kept.map((entry) => entry.slug).join(", ")}: already in ${gateway.name}. Pass --force to replace them with the deployed version.\n`,
        "stderr",
      );
    }

    const sourceDisplay = cliSettings.explicitWorkdir
      ? gateway.dir
      : displayPath(path, gateway.project.projectRoot, gateway.dir);

    const report = (pulled: ReadonlyArray<string>, unreadable: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const payload = {
          compute_name: gateway.name,
          source: sourceDisplay,
          pulled_functions: pulled,
          skipped_functions: kept.map((entry) => entry.slug),
        };
        if (yield* emitComputeMachineOutput(payload)) {
          return;
        }
        if (output.format !== "text") {
          yield* output.success("", payload);
          return;
        }
        yield* output.raw(
          pulled.length === 0
            ? `Nothing to pull into ${bold(sourceDisplay, process.stdout)}.\n`
            : `Pulled ${pulled.join(", ")} into ${bold(sourceDisplay, process.stdout)}\n`,
        );
        if (unreadable.length > 0) {
          yield* output.raw(
            `Could not read the import map of ${unreadable.join(", ")}; they resolve imports from ${bold(`${sourceDisplay}/deno.json`, process.stdout)}.\n`,
            "stderr",
          );
        }
      });

    if (toPull.length === 0) {
      return yield* report([], []);
    }

    // Directories this run creates are removed again if the download fails; ones that existed are
    // being replaced on purpose (`--force`), so they are not ours to restore.
    const created: string[] = [];
    for (const entry of toPull) {
      const target = path.join(functionsDir, entry.slug);
      if (yield* fs.exists(target)) {
        yield* fs.remove(target, { recursive: true });
      } else {
        created.push(target);
      }
    }

    const migrated = yield* migrateFunctionsInto({
      api,
      projectRef,
      metadata: toPull,
      destination: gateway.dir,
      existing: gateway.manifest,
    }).pipe(
      Effect.onError(() =>
        Effect.forEach(created, (target) =>
          fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      ),
    );

    return yield* report(migrated.served, migrated.unreadableImportMaps);
  }).pipe(
    Effect.ensuring(
      Ref.get(resolvedProjectRef).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (ref) => linkedProjectCache.cache(ref),
          }),
        ),
      ),
    ),
    Effect.ensuring(telemetryState.flush),
  );
});
