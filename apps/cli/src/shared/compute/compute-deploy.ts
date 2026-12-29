import { cliConfigFormatForPath } from "@supabase/config/internal";
import { Clock, Effect, FileSystem, Option, Path, type Schedule } from "effect";
import { Output } from "../output/output.service.ts";
import { emitSuccessTrailer } from "../cli/success-trailer.ts";
import { formatWaited, renderComputeDetails } from "./compute-format.ts";
import { aqua } from "../../command-internal/colors.ts";
import { type ConfigFileRef, configSetting } from "../../command-internal/config-advice.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { classifyComputeDir } from "./compute-classify.ts";
import { formatBytes, packageComputeDirectory } from "./compute-package.ts";
import { compileComputeExclude } from "./compute-exclude.ts";
import { displayPath } from "./compute-paths.ts";
import type { ComputeEntry } from "./compute-config.ts";
import {
  apiSizeFor,
  DEFAULT_COMPUTE_EXPOSURE,
  DEFAULT_COMPUTE_INSTANCES,
  DEFAULT_COMPUTE_SIZE,
  formatApiSize,
  parseComputeExposure,
  parseComputeRuntime,
  parseComputeSize,
  COMPUTE_EXPOSURES,
  COMPUTE_RUNTIMES,
  COMPUTE_SIZES,
  type ComputeExposure,
  COMPUTE_SECRETS_SCOPE,
  parseComputeSecretsScope,
  DEFAULT_COMPUTE_SECRETS_SCOPE,
  formatSecretsScope,
  type ComputeSecretsScope,
} from "./compute-runtimes.ts";
import { computeUrl } from "./compute-url.ts";
import {
  awaitComputeBuild,
  awaitComputeServing,
  createComputeUpload,
  deployCompute,
  isComputeServing,
  parseComputeSecretsScopeToAPIFormat,
  uploadBuildContext,
  type ComputeDeploySpec,
  type ComputeRecord,
} from "./compute-api.ts";
import {
  UnknownComputeExposureError,
  UnknownComputeRuntimeError,
  UnknownComputeSizeError,
  ComputeBuildFailedError,
  ComputeSourceMissingError,
  UnknownComputeSecretsScopeError,
} from "./compute.errors.ts";
import { describeCompute, type ComputeProject } from "./compute-project.ts";

const entryRef = ({ format }: ConfigFileRef, name: string): string =>
  format === "toml" ? `[compute.${name}]` : `compute.${name}`;

const settingRef = ({ format }: ConfigFileRef, name: string, key: string): string =>
  format === "toml" ? `[compute.${name}] ${key}` : `compute.${name}.${key}`;

const resolveRuntime = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | undefined;
  readonly sourceDir: string;
}) {
  if (options.recorded !== undefined) {
    const recorded = parseComputeRuntime(options.recorded);
    if (recorded === undefined) {
      return yield* new UnknownComputeRuntimeError({
        detail: `${options.config.path} records an unknown runtime "${options.recorded}" for "${options.name}".`,
        suggestion: `Set ${settingRef(options.config, options.name, "runtime")} to one of: ${COMPUTE_RUNTIMES.join(", ")}.`,
      });
    }
    return recorded;
  }

  const output = yield* Output;
  const classified = yield* classifyComputeDir(options.sourceDir);
  yield* output.raw(
    `No runtime configured for ${options.name}: guessed ${classified.runtime} (${classified.reason}). ` +
      `Set ${configSetting(options.config.format, `compute.${options.name}`, "runtime", `"${classified.runtime}"`)} in ${options.config.path}.\n`,
    "stderr",
  );
  return classified.runtime;
});

const resolveSize = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | undefined;
}) {
  if (options.recorded === undefined) {
    return DEFAULT_COMPUTE_SIZE;
  }
  const recorded = parseComputeSize(options.recorded);
  if (recorded === undefined) {
    return yield* new UnknownComputeSizeError({
      detail: `${options.config.path} records an unknown size "${options.recorded}" for "${options.name}".`,
      suggestion: `Set ${settingRef(options.config, options.name, "size")} to one of: ${COMPUTE_SIZES.join(", ")}.`,
    });
  }
  return recorded;
});

function resolveInstances(options: {
  readonly recorded: number | undefined;
  readonly override: Option.Option<number>;
}): number {
  return Option.getOrElse(options.override, () => options.recorded ?? DEFAULT_COMPUTE_INSTANCES);
}

const resolveExposure = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | undefined;
  readonly configured: boolean;
  readonly override: Option.Option<ComputeExposure>;
}) {
  if (Option.isSome(options.override)) {
    const chosen = options.override.value;
    const withoutTheFlag =
      options.recorded === undefined
        ? DEFAULT_COMPUTE_EXPOSURE
        : parseComputeExposure(options.recorded);
    if (!options.configured || withoutTheFlag !== chosen) {
      const output = yield* Output;
      const message = options.configured
        ? `--exposure ${chosen} applies to this deploy only: ${options.config.path} ${
            options.recorded === undefined
              ? `records no exposure for ${options.name}`
              : `records exposure = "${options.recorded}"`
          }, so the next bare push will not use ${chosen}. Set ${configSetting(options.config.format, `compute.${options.name}`, "exposure", `"${chosen}"`)} in ${options.config.path}.\n`
        : `--exposure ${chosen} is required for an unconfigured source directory. Record it under ${settingRef(options.config, options.name, "exposure")} for future pushes.\n`;
      yield* output.raw(message, "stderr");
    }
    return chosen;
  }
  if (options.recorded === undefined) {
    return DEFAULT_COMPUTE_EXPOSURE;
  }
  const recorded = parseComputeExposure(options.recorded);
  if (recorded === undefined) {
    return yield* new UnknownComputeExposureError({
      detail:
        options.recorded.trim() === ""
          ? `${options.config.path} records a blank exposure for "${options.name}".`
          : `${options.config.path} records an unknown exposure "${options.recorded}" for "${options.name}".`,
      suggestion: `Set ${settingRef(options.config, options.name, "exposure")} to one of: ${COMPUTE_EXPOSURES.join(", ")}.`,
    });
  }
  return recorded;
});

const resolveSecretsScope = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | readonly string[] | undefined;
  readonly configured: boolean;
  readonly override: Option.Option<ComputeSecretsScope>;
}) {
  if (Option.isSome(options.override)) {
    const chosen = options.override.value;
    const withoutTheFlag =
      options.recorded === undefined
        ? DEFAULT_COMPUTE_SECRETS_SCOPE
        : parseComputeSecretsScope(options.recorded as string | string[]);

    const isCustom = Array.isArray(chosen);
    const isChosenEquals =
      isCustom && Array.isArray(withoutTheFlag)
        ? withoutTheFlag.length === chosen.length && chosen.every((v) => withoutTheFlag.includes(v))
        : withoutTheFlag === chosen;

    if (!options.configured || !isChosenEquals) {
      const flagName = `--secrets-scope${isCustom ? ":custom" : ""}`;
      const output = yield* Output;

      const applyFormat = (v: string | string[] | readonly string[]) =>
        Array.isArray(v) ? `[${formatSecretsScope(v.map((i) => `"${i}"`))}]` : `"${v}"`;

      const message = options.configured
        ? `${flagName} ${chosen} applies to this deploy only: ${options.config.path} ${
            options.recorded === undefined
              ? `records no secrets_scope for ${options.name}`
              : `records secrets_scope = ${applyFormat(options.recorded)}`
          }, so the next bare push will not use ${chosen}. Set ${configSetting(options.config.format, `compute.${options.name}`, "secrets_scope", applyFormat(chosen))} in ${options.config.path}.\n`
        : `${flagName} ${chosen} is required for an unconfigured source directory. Record it under ${settingRef(options.config, options.name, "secrets_scope")} for future pushes.\n`;
      yield* output.raw(message, "stderr");
    }
    return chosen;
  }

  if (options.recorded === undefined) {
    return DEFAULT_COMPUTE_SECRETS_SCOPE;
  }
  const recorded = parseComputeSecretsScope(options.recorded as string | string[]);
  if (recorded === undefined) {
    return yield* new UnknownComputeSecretsScopeError({
      detail: `${options.config.path} records an unknown secrets scope "${options.recorded}" for "${options.name}".`,
      suggestion: `Set ${settingRef(options.config, options.name, "secrets_scope")} to one of: ${COMPUTE_SECRETS_SCOPE.join(", ")}.`,
    });
  }

  return recorded;
});

function missingSourceSuggestion(input: {
  readonly name: string;
  readonly sourceDisplay: string;
  readonly config: ConfigFileRef;
  readonly entry: ComputeEntry | undefined;
}): string {
  if (input.entry === undefined) {
    return `Scaffold it with \`supabase compute new ${input.name}\`.`;
  }
  if (input.entry.source !== undefined) {
    return `Create ${input.sourceDisplay}, or correct \`source\` under ${entryRef(input.config, input.name)} in ${input.config.path}.`;
  }
  return `Create ${input.sourceDisplay} and add your compute's code, then run this command again.`;
}

function addYourCode(sourceDisplay: string): string {
  return `Add your compute's code to ${sourceDisplay}, then run this command again.`;
}

export const prepareComputeDeployment = Effect.fn("compute.push.prepare")(function* (input: {
  readonly project: ComputeProject;
  readonly name: string;
  readonly instances: Option.Option<number>;
  readonly exposure: Option.Option<ComputeExposure>;
  readonly secretsScope: Option.Option<ComputeSecretsScope>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;

  const { project, name } = input;
  const compute = yield* describeCompute(project, name);

  const sourceDisplay = displayPath(path, project.projectRoot, compute.sourceDir);
  const config: ConfigFileRef = {
    format: cliConfigFormatForPath(project.configPath),
    path: displayPath(path, project.projectRoot, project.configPath),
  };
  {
    const sourceMissing = new ComputeSourceMissingError({
      detail: `There is no compute source at ${sourceDisplay}.`,
      suggestion: missingSourceSuggestion({
        name,
        sourceDisplay,
        config,
        entry: compute.entry,
      }),
    });
    const info = yield* fs
      .stat(compute.sourceDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.fail(sourceMissing)));
    if (info.type !== "Directory") {
      return yield* new ComputeSourceMissingError({
        detail: `${sourceDisplay} is not a directory.`,
        suggestion: `Replace it with a directory holding your compute's code, then run this command again.`,
      });
    }
    const contents = yield* fs.readDirectory(compute.sourceDir);
    if (contents.length === 0) {
      return yield* new ComputeSourceMissingError({
        detail: `${sourceDisplay} is empty, so there is nothing to deploy.`,
        suggestion: addYourCode(sourceDisplay),
      });
    }
  }

  const runtime = yield* resolveRuntime({
    config,
    name,
    recorded: compute.entry?.runtime,
    sourceDir: compute.sourceDir,
  });
  const size = yield* resolveSize({ config, name, recorded: compute.entry?.size });

  const instances = resolveInstances({
    recorded: compute.entry?.instances,
    override: input.instances,
  });
  const exposure = yield* resolveExposure({
    config,
    name,
    recorded: compute.entry?.exposure,
    configured: compute.entry !== undefined,
    override: input.exposure,
  });

  const secretsScope = yield* resolveSecretsScope({
    config,
    name,
    recorded: compute.entry?.secrets_scope,
    configured: compute.entry !== undefined,
    override: input.secretsScope,
  });
  const exclude = yield* compileComputeExclude({ name, patterns: compute.entry?.exclude });

  const packaging = yield* output.task("Packaging compute...");
  const packaged = yield* packageComputeDirectory(compute.sourceDir, exclude).pipe(
    Effect.tapError(() => packaging.fail()),
  );
  yield* packaging.clear;
  if (packaged.fileCount === 0) {
    const excludedSomething = packaged.excludedCount > 0;
    return yield* new ComputeSourceMissingError({
      detail: excludedSomething
        ? `Every file in ${sourceDisplay} is matched by ${settingRef(config, name, "exclude")}, so there is nothing to deploy.`
        : `${sourceDisplay} holds no files to deploy, only empty directories.`,
      suggestion: excludedSomething
        ? `Narrow ${settingRef(config, name, "exclude")} in ${config.path} so the files the build needs are packaged.`
        : addYourCode(sourceDisplay),
    });
  }

  return { runtime, size, exposure, secretsScope, instances, packaged, sourceDisplay, exclude };
});

export type PreparedComputeDeployment = Effect.Success<ReturnType<typeof prepareComputeDeployment>>;

export const deployOneCompute = Effect.fn("compute.push.deployOne")(function* <
  E = never,
  R = never,
>(input: {
  readonly prepared?: PreparedComputeDeployment;
  readonly recoverySuggestion?: string;
  readonly statusCommand?: string;
  readonly beforeDeploy?: () => Effect.Effect<void, E, R>;
  readonly onAccepted?: (record: ComputeRecord) => Effect.Effect<void, E, R>;
  readonly onSettled?: (record: ComputeRecord) => Effect.Effect<void, E, R>;
  readonly project: ComputeProject;
  readonly name: string;
  readonly projectRef: string;

  readonly refSuffix: string;
  readonly instances: Option.Option<number>;
  readonly exposure: Option.Option<ComputeExposure>;
  readonly secretsScope: Option.Option<ComputeSecretsScope>;

  readonly noWait: boolean;
  readonly waitForServing?: boolean;
  readonly pollSchedule?: Schedule.Schedule<unknown>;
  readonly pollRetrySchedule?: Schedule.Schedule<unknown>;

  readonly machineOutput: boolean;
}) {
  const output = yield* Output;
  const api = yield* CommandPlatformApi;
  const settings = yield* CommandSettings;
  const { name, projectRef } = input;
  const { runtime, size, exposure, secretsScope, instances, packaged, sourceDisplay, exclude } =
    input.prepared ?? (yield* prepareComputeDeployment(input));

  yield* Effect.annotateCurrentSpan({
    "compute.runtime": runtime,
    "compute.size": size,
    "compute.exposure": exposure,
    "compute.instances": instances,
    "compute.secrets_scope": secretsScope,
  });

  let contextUploadId: string;
  {
    yield* Effect.annotateCurrentSpan({
      "compute.file_count": packaged.fileCount,
      "compute.excluded_count": packaged.excludedCount,
      "compute.bundle_bytes": packaged.archive.length,
    });
    const excludedNote = exclude.active
      ? `, excluded ${packaged.excludedCount} ${packaged.excludedCount === 1 ? "path" : "paths"}`
      : "";
    yield* output.raw(
      `Packaged ${sourceDisplay} (${packaged.fileCount} files, ${formatBytes(
        packaged.archive.length,
      )}${excludedNote}).\n`,
      "stderr",
    );
    const uploading = yield* output.task("Uploading build context...");
    const slot = yield* createComputeUpload(api, projectRef, name).pipe(
      Effect.tapError(() => uploading.fail()),
    );
    yield* uploadBuildContext(slot, packaged.archive).pipe(Effect.tapError(() => uploading.fail()));
    yield* uploading.clear;
    yield* output.raw("Uploaded build context.\n", "stderr");
    contextUploadId = slot.uploadId;
  }

  const spec: ComputeDeploySpec = {
    ...(runtime === "dockerfile" ? {} : { runtime }),
    size: apiSizeFor(size),
    exposure,
    secrets_scope: parseComputeSecretsScopeToAPIFormat(secretsScope),
    instances,
  };

  yield* input.beforeDeploy?.() ?? Effect.void;

  const deploying = yield* output.task("Deploying compute...");
  const accepted = yield* deployCompute(api, projectRef, name, { spec, contextUploadId }).pipe(
    Effect.tapError(() => deploying.fail()),
  );

  yield* input.onAccepted?.(accepted) ?? Effect.void;
  const shortCircuit = input.noWait || accepted.buildState === "failed";
  const startedAt = yield* Clock.currentTimeMillis;
  let builtAt: number | undefined = accepted.buildState === "building" ? undefined : startedAt;
  const settled = shortCircuit
    ? accepted
    : input.waitForServing
      ? yield* awaitComputeServing(api, projectRef, name, {
          schedule: input.pollSchedule,
          retrySchedule: input.pollRetrySchedule,
          refSuffix: input.refSuffix,
          statusCommand: input.statusCommand,
          onPoll: (polled) =>
            Effect.gen(function* () {
              if (polled.buildState === "building") {
                return yield* deploying.message("Building compute...");
              }
              builtAt ??= yield* Clock.currentTimeMillis;
              if (!isComputeServing(polled)) {
                const tally =
                  polled.instances === undefined
                    ? `${polled.spec.instances} declared`
                    : `${polled.instances.ready}/${polled.instances.declared} serving${
                        polled.instances.stale > 0 ? `, ${polled.instances.stale} stale` : ""
                      }`;
                yield* deploying.message(`Starting instances... ${tally}`);
              }
            }),
        }).pipe(Effect.tapError(() => deploying.fail()))
      : accepted.buildState === "building"
        ? yield* awaitComputeBuild(api, projectRef, name, {
            schedule: input.pollSchedule,
            retrySchedule: input.pollRetrySchedule,
            refSuffix: input.refSuffix,
            statusCommand: input.statusCommand,
            onPoll: (polled) =>
              polled.buildState === "building"
                ? deploying.message("Building compute...")
                : Effect.void,
          }).pipe(Effect.tapError(() => deploying.fail()))
        : accepted;
  const finishedAt = yield* Clock.currentTimeMillis;
  const waited = shortCircuit
    ? undefined
    : { total: finishedAt - startedAt, build: (builtAt ?? finishedAt) - startedAt };

  yield* Effect.annotateCurrentSpan({
    "compute.waited": !input.noWait && accepted.buildState === "building",
    "compute.build_state": settled.buildState,
  });
  if (settled.buildState === "failed") {
    yield* deploying.clear;
    return yield* new ComputeBuildFailedError({
      detail: `The build for "${name}" failed${
        settled.stateReason === undefined ? "" : `: ${settled.stateReason}`
      }.`,
      suggestion:
        input.recoverySuggestion ??
        `Fix the issue, then re-run \`supabase compute push ${name}${input.refSuffix}\`.`,
    });
  }

  yield* input.onSettled?.(settled) ?? Effect.void;

  yield* deploying.clear;

  const url =
    settled.spec.exposure === "public"
      ? computeUrl(projectRef, settings.projectHost, name)
      : undefined;
  const imageVersion = settled.buildState === "building" ? undefined : settled.imageVersion;

  const settledSecretsScope =
    typeof settled.spec.secrets_scope === "string"
      ? (settled.spec.secrets_scope as string)
      : settled.spec.secrets_scope?.map(({ secret_name }) => secret_name);
  if (output.format === "text" && !input.machineOutput) {
    yield* output.raw(`Deployed Compute ${aqua(name, process.stdout)} to project ${projectRef}\n`);
    yield* output.raw(
      renderComputeDetails([
        ["State", settled.buildState],
        ["Runtime", runtime],
        ["Size", formatApiSize(settled.spec.size)],
        ["Image", imageVersion ?? ""],
        ["Access", settled.spec.exposure],
        ...(input.waitForServing
          ? [
              [
                "Instances",
                settled.instances === undefined
                  ? `${settled.spec.instances} declared`
                  : `${settled.instances.ready}/${settled.instances.declared} serving${
                      settled.instances.stale > 0 ? `, ${settled.instances.stale} stale` : ""
                    }`,
              ] as const,
              [
                "Waited",
                waited === undefined
                  ? ""
                  : waited.build < 1000
                    ? formatWaited(waited.total)
                    : `${formatWaited(waited.total)} (${formatWaited(waited.build)} building)`,
              ] as const,
            ]
          : []),
        ["Secrets Scope", formatSecretsScope(settledSecretsScope ?? "")],
        ["URL", url ?? ""],
      ]),
    );
    if (settled.buildState === "building") {
      yield* emitSuccessTrailer(
        `\nYour build was submitted successfully.\n` +
          `Run ${aqua(input.statusCommand ?? `supabase compute status ${name}${input.refSuffix}`)} to check on it.\n`,
      );
    }
  }

  return {
    compute_name: name,
    runtime,
    size: settled.spec.size,
    exposure: settled.spec.exposure,
    secrets_scope: settledSecretsScope,
    instances: settled.spec.instances,
    ...(imageVersion === undefined ? {} : { image_version: imageVersion }),
    build_state: settled.buildState,
    ...(url === undefined ? {} : { url }),
    ...(input.waitForServing && settled.instances !== undefined
      ? { instances_ready: settled.instances.ready, instances_stale: settled.instances.stale }
      : {}),
    ...(input.waitForServing && waited !== undefined
      ? { waited_ms: waited.total, waited_build_ms: waited.build }
      : {}),
  };
});
