import { cliConfigFormatForPath } from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path, Ref } from "effect";
import { Output } from "../../../../../shared/output/output.service.ts";
import { emitSuccessTrailer } from "../../../../../shared/cli/success-trailer.ts";
import { aqua, bold, yellow } from "../../../../../command-internal/colors.ts";
import { validateWorkdirIsDirectory } from "../../../../../command-internal/workdir-validation.ts";
import { CommandSettings } from "../../../../../config/command-settings.service.ts";
import { CliConfigValues } from "../../../../../config/cli-config-values.service.ts";
import { renderComputeDetails } from "../../compute.format.ts";
import { emitComputeMachineOutput, computeMachineOutputRequested } from "../../compute.output.ts";
import { TelemetryState } from "../../../../../telemetry/telemetry-state.service.ts";
import { Tty } from "../../../../../shared/runtime/tty.service.ts";
import { CommandPlatformApiFactory } from "../../../../../auth/command-platform-api-factory.service.ts";
import { LinkedProjectCache } from "../../../../../telemetry/linked-project-cache.service.ts";
import { resolveProjectTarget } from "../../../../../command-internal/target/resolve-project-target.ts";
import {
  commitComputeEntry,
  planComputeEntry,
  ComputeAlreadyConfiguredError,
} from "../../../../../shared/compute/compute-config.ts";
import { confineComputePath, displayPath } from "../../../../../shared/compute/compute-paths.ts";
import {
  COMPUTE_RUNTIME_EXCLUSIONS,
  COMPUTE_SECRETS_SCOPE_DESCRIPTIONS,
  COMPUTE_SECRETS_SCOPE_ENUM,
  COMPUTE_SIZES,
  DEFAULT_COMPUTE_EXPOSURE,
  DEFAULT_COMPUTE_INSTANCES,
  DEFAULT_COMPUTE_SECRETS_SCOPE,
  DEFAULT_COMPUTE_SIZE,
  formatSecretsScope,
  parseComputeSecretsScope,
  parseComputeSize,
  validateComputeNameMessage,
  vcpuForSize,
  type ComputeSecretsScope,
  type ComputeSecretsScopeEnum,
  type ComputeSize,
} from "../../../../../shared/compute/compute-runtimes.ts";
import { COMPUTE_TEMPLATE_STACKS } from "../../../../../shared/compute/compute-stacks.ts";
import {
  FUNCTIONS_MANIFEST_FILE,
  FUNCTIONS_SUBDIR,
} from "../../../../../shared/compute/functions-manifest.ts";
import {
  ComputeDirectoryExistsError,
  MissingComputeNameError,
} from "../../../../../shared/compute/compute.errors.ts";
import {
  loadComputeProject,
  validateComputeName,
  type ComputeProject,
} from "../../compute.shared.ts";
import { ComputeNewWorkdirError } from "../../new/new.errors.ts";
import {
  fetchFunctionsMetadata,
  migrateFunctionsInto,
  promptFunctionSelection,
  selectNamedFunctions,
  type MigratedFunctions,
} from "./new.migrate.ts";
import type { ComputeFunctionsNewFlags } from "./new.command.ts";

/**
 * `supabase compute functions new [name]` — scaffold `supabase/compute/<name>/` as a gateway that
 * serves the project's deployed Edge Functions, download the chosen functions into it, and record
 * the compute in the project config.
 *
 * Everything that can fail is resolved before anything is written, so a failed lookup, a cancelled
 * prompt or an unknown `--function` leaves nothing behind.
 */

function defaultFirst<T>(values: ReadonlyArray<T>, defaultValue: T): Array<T> {
  return [defaultValue, ...values.filter((value) => value !== defaultValue)];
}

/** Whether there is a terminal to ask on: text output on a TTY that `-o` did not redirect. */
const canPromptFor = Effect.fnUntraced(function* (machineOutput: boolean) {
  const output = yield* Output;
  const tty = yield* Tty;
  return output.format === "text" && output.interactive && !machineOutput && tty.stdinIsTty;
});

const resolveName = Effect.fnUntraced(function* (options: {
  readonly explicit: Option.Option<string>;
  readonly canPrompt: boolean;
  readonly project: ComputeProject;
}) {
  if (Option.isSome(options.explicit)) {
    return options.explicit.value;
  }

  if (options.canPrompt) {
    const output = yield* Output;
    return yield* output.promptText("What should this compute be called?", {
      validate: (value) => {
        const invalid = validateComputeNameMessage(value);
        if (invalid !== undefined) {
          return invalid;
        }
        return options.project.section.compute[value] === undefined
          ? undefined
          : `"${value}" is already configured in ${options.project.configPath}.`;
      },
    });
  }

  return yield* new MissingComputeNameError({
    detail: "Compute name is required in non-interactive mode.",
    suggestion: "Pass a compute name, for example `supabase compute functions new api`.",
  });
});

const resolveSize = Effect.fnUntraced(function* (options: {
  readonly explicit: Option.Option<ComputeSize>;
  readonly canPrompt: boolean;
}) {
  if (Option.isSome(options.explicit)) {
    return options.explicit.value;
  }

  if (options.canPrompt) {
    const output = yield* Output;
    const selected = yield* output.promptSelect(
      "Which instance size should this compute use?",
      defaultFirst([...COMPUTE_SIZES], DEFAULT_COMPUTE_SIZE).map((size) => ({
        value: size,
        label: `${size} (${vcpuForSize(size)} vCPU)`,
      })),
    );
    return parseComputeSize(selected) ?? DEFAULT_COMPUTE_SIZE;
  }

  return DEFAULT_COMPUTE_SIZE;
});

/** Only the scopes that carry the `SUPABASE_*` secrets are offered, since the functions need them. */
const resolveSecretsScope = Effect.fnUntraced(function* (options: {
  readonly explicit: Option.Option<ComputeSecretsScope>;
  readonly canPrompt: boolean;
}) {
  if (Option.isSome(options.explicit)) {
    return options.explicit.value;
  }

  if (options.canPrompt) {
    const output = yield* Output;
    const offered = COMPUTE_SECRETS_SCOPE_ENUM.filter(
      (scope) => scope === "all" || scope === "supabase",
    );
    const selected = yield* output.promptSelect(
      "Which secrets should be available for this compute? Your functions need the SUPABASE_* ones.",
      defaultFirst([...offered], DEFAULT_COMPUTE_SECRETS_SCOPE as ComputeSecretsScopeEnum).map(
        (scope) => ({
          value: scope,
          label: scope,
          hint: COMPUTE_SECRETS_SCOPE_DESCRIPTIONS[scope],
        }),
      ),
    );
    return parseComputeSecretsScope(selected) ?? DEFAULT_COMPUTE_SECRETS_SCOPE;
  }

  return DEFAULT_COMPUTE_SECRETS_SCOPE;
});

/** `undefined` (write no key) for the default, since an absent `instances` means one. */
function recordedInstances(explicit: Option.Option<number>): number | undefined {
  const instances = Option.getOrUndefined(explicit);
  return instances === undefined || instances === DEFAULT_COMPUTE_INSTANCES ? undefined : instances;
}

const destinationIsFree = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(target).pipe(Effect.option);
  if (Option.isNone(info)) {
    return true;
  }
  if (info.value.type !== "Directory") {
    return false;
  }
  const entries = yield* fs.readDirectory(target).pipe(Effect.orElseSucceed(() => []));
  return entries.length === 0;
});

export const computeFunctionsNew = Effect.fn("compute.functions.new")(function* (
  flags: ComputeFunctionsNewFlags,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const telemetryState = yield* TelemetryState;
  const cliSettings = yield* CommandSettings;
  const configValues = yield* CliConfigValues;
  const linkedProjectCache = yield* LinkedProjectCache;
  const resolvedProjectRef = yield* Ref.make(Option.none<string>());

  yield* Effect.gen(function* () {
    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new ComputeNewWorkdirError({ message: error.message })),
    );

    const project = yield* loadComputeProject;
    const machineOutput = yield* computeMachineOutputRequested();
    const canPrompt = yield* canPromptFor(machineOutput);

    const name = yield* resolveName({ explicit: flags.name, canPrompt, project });
    yield* validateComputeName(name);

    if (project.section.compute[name] !== undefined) {
      const entryRef =
        cliConfigFormatForPath(project.configPath) === "toml"
          ? `[compute.${name}]`
          : `compute.${name}`;
      return yield* new ComputeAlreadyConfiguredError({
        detail: `"${name}" is already configured in ${project.configPath}.`,
        suggestion: `Edit ${entryRef} in ${project.configPath} yourself, or pick a different compute name.`,
      });
    }

    // Fetched before any prompt about the compute itself, so an unreachable project, one with no
    // functions or an unknown `--function` leaves nothing behind.
    const projectRef = yield* resolveProjectTarget(flags);
    yield* Ref.set(resolvedProjectRef, Option.some(projectRef));
    yield* Effect.annotateCurrentSpan("project.ref", projectRef);
    const api = yield* (yield* CommandPlatformApiFactory).make;
    const deployed = yield* fetchFunctionsMetadata(api, projectRef);
    // `--function` names slugs, never "all": a function may be deployed as `all`.
    const metadata =
      flags.function.length > 0
        ? yield* selectNamedFunctions(deployed, flags.function)
        : canPrompt
          ? yield* promptFunctionSelection(deployed)
          : deployed;

    const size = yield* resolveSize({ explicit: flags.size, canPrompt });
    // Functions are HTTP endpoints, so the compute is public unless `--exposure` says otherwise.
    const exposure = Option.getOrElse(flags.exposure, () => DEFAULT_COMPUTE_EXPOSURE);
    const secretsScope = yield* resolveSecretsScope({
      explicit: flags.secretsScope.pipe(Option.orElse(() => flags.secretsScopeCustom)),
      canPrompt,
    });
    if (secretsScope === "none") {
      yield* output.raw(
        `${yellow("WARNING:")} secrets scope "none" hides the SUPABASE_* secrets the functions need. Use "all" or "supabase".\n`,
        "stderr",
      );
    }

    const instances = recordedInstances(flags.instances);
    const exclude = COMPUTE_RUNTIME_EXCLUSIONS.deno;

    const destination = yield* confineComputePath({
      projectRoot: project.projectRoot,
      target: path.join(project.computeDir, name),
      subject: `The default directory for "${name}"`,
      suggestion:
        "supabase/compute, or a directory above it, is a symlink leading outside the project. Replace it with a real directory.",
    });

    if (!(yield* destinationIsFree(destination))) {
      const shown = cliSettings.explicitWorkdir
        ? destination
        : displayPath(path, project.projectRoot, destination);
      return yield* new ComputeDirectoryExistsError({
        detail: `${shown} already exists and is not empty.`,
        suggestion: `Remove ${shown} yourself if you meant to replace it, or pick a different compute name.`,
      });
    }

    const configWrite = yield* planComputeEntry({
      configPath: project.configPath,
      name,
      existingCompute: project.section.compute,
      patch: {
        runtime: "deno",
        size,
        exposure,
        secrets_scope: secretsScope,
        ...(instances === undefined ? {} : { instances }),
        ...(exclude.length === 0 ? {} : { exclude }),
      },
    });

    // Everything below changes the user's disk.
    const starters = Object.entries(COMPUTE_TEMPLATE_STACKS["functions-gateway"]);
    yield* Effect.annotateCurrentSpan({
      "compute.size": size,
      "compute.exposure": exposure,
      "compute.secrets_scope": secretsScope,
      "compute.function_count": metadata.length,
    });
    const destinationExisted = yield* fs.exists(destination);
    const removeScaffold = Effect.gen(function* () {
      for (const [filename] of starters) {
        yield* fs.remove(path.join(destination, filename)).pipe(Effect.ignore);
      }
      yield* fs
        .remove(path.join(destination, FUNCTIONS_SUBDIR), { recursive: true, force: true })
        .pipe(Effect.ignore);
      yield* fs
        .remove(path.join(destination, FUNCTIONS_MANIFEST_FILE), { force: true })
        .pipe(Effect.ignore);
      if (!destinationExisted && (yield* destinationIsFree(destination))) {
        yield* fs.remove(destination, { recursive: true }).pipe(Effect.ignore);
      }
    });

    yield* fs.makeDirectory(destination, { recursive: true });

    let migrated: MigratedFunctions | undefined;
    yield* Effect.gen(function* () {
      for (const [filename, contents] of starters) {
        yield* fs.writeFileString(path.join(destination, filename), contents);
      }
      migrated = yield* migrateFunctionsInto({ api, projectRef, metadata, destination });
      yield* configValues.writeThrough(commitComputeEntry(configWrite));
    }).pipe(Effect.onError(() => removeScaffold));

    const sourceDisplay = cliSettings.explicitWorkdir
      ? destination
      : displayPath(path, project.projectRoot, destination);

    const payload = {
      compute_name: name,
      runtime: "deno",
      size,
      vcpu: vcpuForSize(size),
      exposure,
      secrets_scope: secretsScope,
      instances: instances ?? DEFAULT_COMPUTE_INSTANCES,
      source: sourceDisplay,
      exclude,
      config_path: project.configPath,
      migrated_functions: migrated?.served ?? [],
      skipped_functions: migrated?.skipped ?? [],
    };

    if (yield* emitComputeMachineOutput(payload)) {
      return;
    }

    if (output.format !== "text") {
      yield* output.success("", payload);
      return;
    }

    yield* output.raw(`Created new Compute at ${bold(sourceDisplay, process.stdout)}\n`);
    yield* output.raw(
      renderComputeDetails([
        ["Runtime", "deno"],
        ["Size", `${size} (${vcpuForSize(size)} vCPU)`],
        ["Access", exposure],
        ["Secrets Scope", formatSecretsScope(secretsScope)],
        ["Instances", `${instances ?? DEFAULT_COMPUTE_INSTANCES} declared`],
        ["Excluded", exclude.join(", ")],
        ["Functions", migrated?.served.join(", ") ?? ""],
      ]),
    );
    if (migrated !== undefined && migrated.unreadableImportMaps.length > 0) {
      yield* output.raw(
        `Could not read the import map of ${migrated.unreadableImportMaps.join(", ")}; they resolve imports from ${bold(`${sourceDisplay}/deno.json`, process.stdout)}.\n`,
        "stderr",
      );
    }
    yield* emitSuccessTrailer(`Deploy it with ${aqua(`supabase compute push ${name}`)}.\n`);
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
