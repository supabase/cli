import { cliConfigFormatForPath } from "@supabase/config/internal";
import { Effect, FileSystem, Option, Path, type Schedule } from "effect";
import { Output } from "../../../../shared/output/output.service.ts";
import { escapeControlCharacters } from "../../../../shared/output/escape-control-characters.ts";
import { emitSuccessTrailer } from "../../../../shared/cli/success-trailer.ts";
import { renderComputeDetails } from "../compute.format.ts";
import {
  emitComputeMachineOutput,
  rejectComputeEnvOutput,
  computeMachineOutputRequested,
  computeRemoteSuffix,
} from "../compute.output.ts";
import { aqua } from "../../../../command-internal/colors.ts";
import { type ConfigFileRef, configSetting } from "../../../../command-internal/config-advice.ts";
import { CommandPlatformApi } from "../../../../auth/command-platform-api.service.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { classifyComputeDir } from "../../../../shared/compute/compute-classify.ts";
import {
  formatBytes,
  packageComputeDirectory,
} from "../../../../shared/compute/compute-package.ts";
import { collectLegacySourceTree } from "../../../../shared/functions/deploy.ts";
import { toSlash } from "../../../../shared/functions/functions-docker.ts";
import {
  compileComputeExclude,
  type ComputeExcludeMatcher,
} from "../../../../shared/compute/compute-exclude.ts";
import { displayPath } from "../../../../shared/compute/compute-paths.ts";
import type { ComputeEntry } from "../../../../shared/compute/compute-config.ts";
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
} from "../../../../shared/compute/compute-runtimes.ts";
import { computeUrl } from "../../../../shared/compute/compute-url.ts";
import {
  awaitComputeBuild,
  createComputeUpload,
  deployCompute,
  parseComputeSecretsScopeToAPIFormat,
  uploadBuildContext,
  type ComputeDeploySpec,
} from "../../../../shared/compute/compute-api.ts";
import {
  NoComputeToDeployError,
  UnknownComputeExposureError,
  UnknownComputeRuntimeError,
  UnknownComputeSizeError,
  ComputeBuildFailedError,
  ComputeSourceMissingError,
  MissingComputeExposureError,
  UnknownComputeSecretsScopeError,
  InvalidComputeLegacyBundlingError,
  ComputeJwtNotEnforcedError,
  InvalidComputeMainError,
} from "../../../../shared/compute/compute.errors.ts";
import { requireHostedMutationConsent } from "../../../../command-internal/hosted-consent/hosted-consent.ts";
import { resolveProjectTarget } from "../../../../command-internal/target/resolve-project-target.ts";
import { LinkedProjectCache } from "../../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import {
  describeCompute,
  discoverComputeNames,
  loadComputeProject,
  validateComputeName,
  type ComputeProject,
} from "../compute.shared.ts";
import type { ComputePushFlags } from "./push.command.ts";

/**
 * `supabase compute push [name...]` — deploys the named compute
 * (or every compute, if none are named), reading runtime, size, exposure, and
 * source from `[compute.<name>]`; an unrecorded runtime is guessed and
 * reported. Builds run server-side from an uploaded context and are waited on
 * by default; `--no-wait` returns once the deploy is accepted.
 */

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
  // A guess the user should pin down: stderr, so it never lands inside a
  // payload stdout is carrying.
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

/**
 * `--instances` for one deploy, then the recorded count, then
 * {@link DEFAULT_COMPUTE_INSTANCES}. Never left unset, since every deploy sends
 * a complete spec and an omitted count would rescale the compute.
 */
function resolveInstances(options: {
  readonly recorded: number | undefined;
  readonly override: Option.Option<number>;
}): number {
  return Option.getOrElse(options.override, () => options.recorded ?? DEFAULT_COMPUTE_INSTANCES);
}

/**
 * `--exposure` for one deploy, then the recorded exposure, then
 * {@link DEFAULT_COMPUTE_EXPOSURE}. Never left unset, since an omitted exposure
 * would re-expose a compute made private. An unrecognized recorded value is
 * refused rather than coerced, and a diverging override is reported on
 * stderr, since it applies to this deploy only and the next bare `push` would
 * otherwise revert it.
 */
const resolveExposure = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | undefined;
  readonly configured: boolean;
  readonly override: Option.Option<ComputeExposure>;
}) {
  if (Option.isSome(options.override)) {
    const chosen = options.override.value;
    // What a later bare `push` would resolve to, so a diverging override can be flagged.
    const withoutTheFlag =
      options.recorded === undefined
        ? DEFAULT_COMPUTE_EXPOSURE
        : parseComputeExposure(options.recorded);
    if (!options.configured || withoutTheFlag !== chosen) {
      const output = yield* Output;
      // stderr, so it never lands inside a payload stdout is carrying — and
      // unguarded by format, like the runtime nudge: a CI run is exactly where
      // a one-deploy exposure quietly reverting matters most.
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
      // A blank value gets its own sentence: `an unknown exposure ""` reads
      // like a parser quirk, when what actually happened is that the key is
      // there and says nothing.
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

/**
 * The recorded `main` as the forward-slash path the deploy spec carries, relative to the
 * source directory that becomes the upload root. The platform checks it again against the
 * upload; refusing here names the config setting and costs no upload.
 */
const resolveMain = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly recorded: string | undefined;
  readonly runtime: string;
  readonly sourceDir: string;
  readonly sourceDisplay: string;
}) {
  if (options.recorded === undefined) {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const setting = settingRef(options.config, options.name, "main");

  if (options.runtime === "dockerfile") {
    return yield* new InvalidComputeMainError({
      detail: `${options.config.path} records main for "${options.name}", which is built from its own Dockerfile.`,
      suggestion: `Remove ${setting}; the Dockerfile's ENTRYPOINT or CMD decides how the compute starts.`,
    });
  }

  const main = options.recorded.replace(/^(\.\/)+/u, "");
  const segments = main.split("/");
  if (
    main === "" ||
    main.includes("\\") ||
    main.includes("\0") ||
    main.startsWith("/") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return yield* new InvalidComputeMainError({
      detail: `${options.config.path} records main = ${JSON.stringify(options.recorded)} for "${options.name}", which is not a path inside ${options.sourceDisplay}.`,
      suggestion: `Set ${setting} to a path relative to ${options.sourceDisplay}, written with forward slashes, such as "hello/index.ts".`,
    });
  }

  const display = `${options.sourceDisplay}/${main}`;
  const info = yield* fs.stat(path.join(options.sourceDir, ...segments)).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.fail(
        new InvalidComputeMainError({
          detail: `${setting} names ${display}, which does not exist.`,
          suggestion: `Create ${display}, or correct ${setting} in ${options.config.path}.`,
        }),
      ),
    ),
  );
  if (info.type !== "File") {
    return yield* new InvalidComputeMainError({
      detail: `${setting} names ${display}, which is not a file.`,
      suggestion: `Set ${setting} to the file the runtime starts from.`,
    });
  }
  return main;
});

/** Whether this push adds the files the entry's imports reach outside `source` to the upload. */
const resolveLegacyBundling = Effect.fnUntraced(function* (options: {
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly entry: ComputeEntry | undefined;
  readonly flag: boolean;
  readonly runtime: string;
}) {
  const { config, name } = options;
  const fromConfig = options.entry?.legacy_source_tree_bundling === true;
  const legacy = options.flag || fromConfig;
  if (legacy && options.runtime !== "functions") {
    const requestedBy = [
      ...(fromConfig ? [settingRef(config, name, "legacy_source_tree_bundling")] : []),
      ...(options.flag ? ["--legacy-source-tree-bundling"] : []),
    ].join(" and ");
    return yield* new InvalidComputeLegacyBundlingError({
      detail: `Legacy source-tree bundling was requested for "${name}", which uses the ${options.runtime} runtime.`,
      suggestion: `Only the functions runtime supports it. Remove ${requestedBy}, or set ${settingRef(config, name, "runtime")} to "functions".`,
    });
  }
  return legacy;
});

/** The deepest directory, as forward-slash segments, that holds every directory given. */
function commonParent(directories: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> {
  const [first, ...rest] = directories;
  if (first === undefined) {
    return [];
  }
  let length = first.length;
  for (const segments of rest) {
    let shared = 0;
    while (shared < Math.min(length, segments.length) && segments[shared] === first[shared]) {
      shared++;
    }
    length = shared;
  }
  return first.slice(0, length);
}

/**
 * Packages the source directory, minus `exclude`, with the files `functions deploy`'s import
 * walk reaches outside it, rooted at their common parent. The returned `main` is the entry
 * relative to that root, or `undefined` when it is the root `index.ts` the runtime finds itself.
 */
const packageLegacySourceTree = Effect.fnUntraced(function* (options: {
  readonly projectRoot: string;
  readonly config: ConfigFileRef;
  readonly name: string;
  readonly sourceDir: string;
  readonly sourceDisplay: string;
  readonly main: string | undefined;
  readonly exclude: ComputeExcludeMatcher;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const { config, name, sourceDir } = options;

  const entrypoint = path.join(sourceDir, ...(options.main ?? "index.ts").split("/"));
  if (options.main === undefined && !(yield* fs.exists(entrypoint))) {
    return yield* new InvalidComputeLegacyBundlingError({
      detail: `Legacy source-tree bundling starts from ${options.sourceDisplay}/index.ts, which does not exist.`,
      suggestion: `Create it, or set ${settingRef(config, name, "main")} to the function's entry file.`,
    });
  }

  const sourcePath = toSlash(path.relative(options.projectRoot, sourceDir));
  const outside = yield* collectLegacySourceTree({
    name,
    projectRoot: options.projectRoot,
    entrypoint,
    skipUnder: sourcePath,
    onWarning: (text) => output.raw(text, "stderr"),
  });

  const sourceSegments = sourcePath.split("/");
  const root = commonParent([
    sourceSegments,
    ...outside.map((file) => file.path.split("/").slice(0, -1)),
  ]);
  const strip = (pathname: string) => pathname.split("/").slice(root.length).join("/");
  const packaged = yield* packageComputeDirectory(sourceDir, options.exclude, {
    prefix: sourceSegments.slice(root.length).join("/"),
    extraFiles: outside.map((file) => ({ path: strip(file.path), contents: file.contents })),
  });
  const entry = strip(toSlash(path.relative(options.projectRoot, entrypoint)));
  return {
    packaged,
    entry,
    main: entry === "index.ts" ? undefined : entry,
    rootDisplay: root.length === 0 ? "." : root.join("/"),
  };
});

/**
 * What to do about a compute whose source directory is not there at all.
 *
 * `compute new` refuses any name already configured, so it isn't an answer
 * here — the compute's directory is missing, not its config entry. When the
 * entry pins an explicit `source`, the path itself may be the mistake.
 */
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

/**
 * What to do about a source directory that exists but holds nothing to deploy.
 *
 * Doesn't point at `compute new`: it refuses any configured name and any
 * non-empty directory, so both callers here would get a second error instead
 * of a fix. The directory is already wired up; only the code is missing.
 */
function addYourCode(sourceDisplay: string): string {
  return `Add your compute's code to ${sourceDisplay}, then run this command again.`;
}

const deployOneCompute = Effect.fn("compute.push.deployOne")(function* (input: {
  readonly project: ComputeProject;
  readonly name: string;
  readonly projectRef: string;
  /**
   * ` --remote=<ref>` when a flag selected the project, `""` when the link
   * did — the follow-up hint below is copy-pasted verbatim, so it has to carry
   * whatever the user typed to reach this project.
   */
  readonly refSuffix: string;
  readonly instances: Option.Option<number>;
  readonly exposure: Option.Option<ComputeExposure>;
  readonly secretsScope: Option.Option<ComputeSecretsScope>;
  /** `--no-wait`: return once the deploy is accepted instead of blocking on the build. */
  readonly noWait: boolean;
  readonly legacySourceTreeBundling: boolean;
  readonly pollSchedule?: Schedule.Schedule<unknown>;
  readonly pollRetrySchedule?: Schedule.Schedule<unknown>;
  /** Suppresses this step's human output when `-o` owns stdout. */
  readonly machineOutput: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* Output;
  const api = yield* CommandPlatformApi;
  const settings = yield* CommandSettings;

  const { project, name, projectRef } = input;
  const compute = yield* describeCompute(project, name);

  const sourceDisplay = displayPath(path, project.projectRoot, compute.sourceDir);
  const config: ConfigFileRef = {
    format: cliConfigFormatForPath(project.configPath),
    path: displayPath(path, project.projectRoot, project.configPath),
  };

  // Checked before the runtime is resolved: without this, an unrecorded runtime
  // would be classified and announced for a path that doesn't exist.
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
    // Only "no such path" means the compute was never scaffolded; every other
    // reason (permission, I/O) propagates as itself rather than misdiagnosing it.
    const info = yield* fs
      .stat(compute.sourceDir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.fail(sourceMissing)));
    // Something is there, it's just not a directory — reporting "no compute
    // source" would be false, and the path is occupied besides.
    if (info.type !== "Directory") {
      return yield* new ComputeSourceMissingError({
        detail: `${sourceDisplay} is not a directory.`,
        suggestion: `Replace it with a directory holding your compute's code, then run this command again.`,
      });
    }
    // An empty directory packages and deploys perfectly happily, producing an
    // image with nothing in it — a success message for a compute that cannot
    // serve anything. Refuse before uploading rather than after.
    //
    // Read errors propagate rather than reading as empty: a directory the CLI
    // cannot open is not a directory with nothing in it, and the two want
    // opposite things from the user.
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

  // Size: whatever `new --size` recorded, else the alpha envelope's own
  // default. Never left unset, because a compute that is actually running always
  // has some concrete size — and never silently coerced, because a size the CLI
  // does not recognize is a config mistake worth naming.
  const size = yield* resolveSize({ config, name, recorded: compute.entry?.size });

  const instances = resolveInstances({
    recorded: compute.entry?.instances,
    override: input.instances,
  });

  // Resolved before anything is packaged or uploaded, so an unrecognized
  // exposure is refused while the refusal is still free.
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

  // Same reason, and the same place: a pattern the CLI cannot read is a config mistake, and
  // finding it out mid-walk would mean reporting it after the packaging step announced itself.
  const exclude = yield* compileComputeExclude({ name, patterns: compute.entry?.exclude });

  const legacy = yield* resolveLegacyBundling({
    config,
    name,
    entry: compute.entry,
    flag: input.legacySourceTreeBundling,
    runtime,
  });

  if (compute.entry?.verify_jwt === true && exposure === "public") {
    return yield* new ComputeJwtNotEnforcedError({
      detail: `${settingRef(config, name, "verify_jwt")} is true, but compute does not verify JWTs yet, so a public ${name} would accept requests without one.`,
      suggestion: `Set ${settingRef(config, name, "exposure")} to "private", or set verify_jwt = false to accept requests without a JWT.`,
    });
  }

  const recordedMain = yield* resolveMain({
    config,
    name,
    recorded: compute.entry?.main,
    runtime,
    sourceDir: compute.sourceDir,
    sourceDisplay,
  });

  yield* Effect.annotateCurrentSpan({
    "compute.runtime": runtime,
    "compute.size": size,
    "compute.exposure": exposure,
    "compute.instances": instances,
    "compute.secrets_scope": secretsScope,
    "compute.legacy_source_tree_bundling": legacy,
  });

  let contextUploadId: string;
  let main = recordedMain;
  {
    const packaging = yield* output.task("Packaging compute...");
    let packagedDisplay = sourceDisplay;
    let packaged: Effect.Success<ReturnType<typeof packageComputeDirectory>>;
    // The file the build starts from, relative to the archive root, when the CLI knows it.
    let entry = recordedMain;
    let entryDisplay = `${sourceDisplay}/${recordedMain}`;
    if (legacy) {
      const tree = yield* packageLegacySourceTree({
        projectRoot: project.projectRoot,
        config,
        name,
        sourceDir: compute.sourceDir,
        sourceDisplay,
        main: recordedMain,
        exclude,
      }).pipe(Effect.tapError(() => packaging.fail()));
      packaged = tree.packaged;
      main = tree.main;
      entry = tree.entry;
      entryDisplay = `${sourceDisplay}/${recordedMain ?? "index.ts"}`;
      packagedDisplay = `${tree.rootDisplay} with legacy source-tree bundling`;
    } else {
      packaged = yield* packageComputeDirectory(compute.sourceDir, exclude).pipe(
        Effect.tapError(() => packaging.fail()),
      );
    }
    yield* packaging.clear;
    yield* Effect.annotateCurrentSpan({
      "compute.main_set": main !== undefined,
      "compute.file_count": packaged.fileCount,
      "compute.excluded_count": packaged.excludedCount,
      "compute.bundle_bytes": packaged.archive.length,
    });
    // The excluded count rides along on the same line, and only when patterns are configured:
    // an over-broad pattern is otherwise visible only as a file count nobody had a number to
    // compare against, and by then the archive is already uploaded.
    const mainNote = main === undefined ? "" : `, main ${escapeControlCharacters(main)}`;
    const excludedNote = exclude.active
      ? `, excluded ${packaged.excludedCount} ${packaged.excludedCount === 1 ? "path" : "paths"}`
      : "";
    yield* output.raw(
      `Packaged ${packagedDisplay} (${packaged.fileCount} files, ${formatBytes(
        packaged.archive.length,
      )}${excludedNote}${mainNote}).\n`,
      "stderr",
    );

    // The guard above only counts directory entries, so a tree of nothing but
    // empty subdirectories still reaches here and packages to zero files — as
    // does a directory whose every file the exclude patterns matched, which is
    // the same outcome for a different reason and needs its own recovery.
    if (packaged.fileCount === 0) {
      // Keyed on what the patterns removed, not on whether any are configured.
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

    // Checked against the archive rather than the disk: `exclude` can drop the file or a link's
    // target, and a case-insensitive checkout accepts a spelling the archive doesn't carry.
    if (entry !== undefined && !packaged.containsFile(entry)) {
      const setting = settingRef(config, name, "main");
      const excludeSetting = settingRef(config, name, "exclude");
      return yield* new InvalidComputeMainError({
        detail: `${recordedMain === undefined ? "Legacy source-tree bundling starts from" : `${setting} names`} ${entryDisplay}, which is not a file in the packaged upload.`,
        suggestion:
          recordedMain === undefined
            ? `Narrow ${excludeSetting} so ${entryDisplay} is packaged.`
            : `Check the spelling of ${setting}, and narrow ${excludeSetting} if it leaves the file or a link's target out.`,
      });
    }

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
    // A plain Dockerfile build has no catalog runtime to name; the uploaded
    // context carries its own Dockerfile and is built as-is.
    ...(runtime === "dockerfile" ? {} : { runtime }),
    ...(main === undefined ? {} : { main }),
    size: apiSizeFor(size),
    exposure,
    secrets_scope: parseComputeSecretsScopeToAPIFormat(secretsScope),
    instances,
  };

  const deploying = yield* output.task("Deploying compute...");
  // The response to the deploy itself is the last thing this command can learn
  // without waiting: the platform answers it only after accepting the spec and
  // the uploaded context, and it carries the accepted spec back. Everything
  // after this point is the server-side container build.
  const accepted = yield* deployCompute(api, projectRef, name, { spec, contextUploadId }).pipe(
    Effect.tapError(() => deploying.fail()),
  );

  // Polled only when the deploy response left the build unresolved.
  // `V2DeployAWorkerOutput` permits a terminal `active` or `failed` on the
  // deploy itself, and that verdict is this deploy's — a fresh `GET` can only
  // contradict it: `awaitComputeBuild` reads a post-deploy 404 as "still
  // building", so an already-`failed` deploy could burn the whole poll budget
  // and surface as a timeout, and a concurrent deployment could answer with a
  // state that belongs to someone else's build.
  const settled =
    input.noWait || accepted.buildState !== "building"
      ? accepted
      : yield* awaitComputeBuild(api, projectRef, name, {
          schedule: input.pollSchedule,
          retrySchedule: input.pollRetrySchedule,
          refSuffix: input.refSuffix,
          onPoll: (polled) =>
            polled.buildState === "building"
              ? deploying.message("Building compute...")
              : Effect.void,
        }).pipe(Effect.tapError(() => deploying.fail()));

  yield* Effect.annotateCurrentSpan({
    "compute.waited": !input.noWait && accepted.buildState === "building",
    "compute.build_state": settled.buildState,
  });

  // Checked regardless of whether the build was waited on: the verdict can
  // arrive on the deploy response as readily as on a poll.
  if (settled.buildState === "failed") {
    yield* deploying.clear;
    return yield* new ComputeBuildFailedError({
      detail: `The build for "${name}" failed${
        settled.stateReason === undefined ? "" : `: ${settled.stateReason}`
      }.`,
      suggestion: `Fix the issue, then re-run \`supabase compute push ${name}${input.refSuffix}\`.`,
    });
  }

  yield* deploying.clear;

  const url =
    settled.spec.exposure === "public"
      ? computeUrl(projectRef, settings.projectHost, name)
      : undefined;

  // Dropped while still building: `image_version` on the deploy response can
  // echo a compute's previously serving image, not this deploy's, and a script
  // reading it beside `build_state: "building"` would mistake it for the new
  // one. Only reachable under `--no-wait` — the default polls until it settles.
  const imageVersion = settled.buildState === "building" ? undefined : settled.imageVersion;

  const settledSecretsScope =
    typeof settled.spec.secrets_scope === "string"
      ? (settled.spec.secrets_scope as string)
      : settled.spec.secrets_scope?.map(({ secret_name }) => secret_name);

  // Suppressed when `-o` is in play: the payload owns stdout, and these lines
  // would land in the middle of it.
  if (output.format === "text" && !input.machineOutput) {
    // Declarative line first, then the details. `renderComputeDetails` drops
    // empty-valued rows, so optional fields need no conditional spreads.
    yield* output.raw(`Deployed Compute ${aqua(name, process.stdout)} to project ${projectRef}\n`);
    yield* output.raw(
      renderComputeDetails([
        // Labelled `State`, and placed first, the way `compute status` renders
        // the same field: under `--no-wait` it is the one row that says the
        // compute is not serving yet, so it should not be hunted for at the
        // bottom of the block.
        ["State", settled.buildState],
        ["Runtime", runtime],
        ["Main", settled.spec.main ?? ""],
        ["Size", formatApiSize(settled.spec.size)],
        // Empty under `--no-wait`: this deploy's image does not exist until the
        // build produces one, and `renderComputeDetails` drops an
        // empty-valued row.
        ["Image", imageVersion ?? ""],
        ["Access", settled.spec.exposure],
        ["Secrets Scope", formatSecretsScope(settledSecretsScope ?? "")],
        ["URL", url ?? ""],
      ]),
    );
    if (settled.buildState === "building") {
      // A success trailer, not an inline stderr line, so pushing several compute
      // doesn't bury each hint under the next compute's output. One short
      // sentence per line, since a single wrapped paragraph re-flowed
      // unpredictably and buried the command mid-sentence.
      yield* emitSuccessTrailer(
        `\nYour build was submitted successfully.\n` +
          `Run ${aqua(`supabase compute status ${name}${input.refSuffix}`)} to check on it.\n`,
      );
    }
  }

  return {
    compute_name: name,
    runtime,
    ...(settled.spec.main === undefined ? {} : { main: settled.spec.main }),
    size: settled.spec.size,
    exposure: settled.spec.exposure,
    secrets_scope: settledSecretsScope,
    instances: settled.spec.instances,
    // Omitted rather than present-and-undefined: `-o toml` hands this to
    // smol-toml, which can't represent undefined and would throw after the
    // deploy completed. Same reason `url` is spread below.
    ...(imageVersion === undefined ? {} : { image_version: imageVersion }),
    build_state: settled.buildState,
    ...(url === undefined ? {} : { url }),
  };
});

/**
 * Names the compute a failed run never got to. The loop stops on the first
 * failure, and the error itself only names the compute that broke, so this is
 * how the remaining names get reported. Written on stderr in every format,
 * since a machine-format run is a CI run where nobody is watching the loop.
 */
const reportUnattempted = Effect.fnUntraced(function* (skipped: ReadonlyArray<string>) {
  if (skipped.length === 0) {
    return;
  }
  const output = yield* Output;
  // A label rather than a sentence, so it reads the same for one name or six
  // and carries no verb to agree with the count.
  yield* output.raw(`Not attempted: ${skipped.join(", ")}\n`, "stderr");
});

/**
 * Names the compute whose builds the run left running. Under `--no-wait` a
 * compute's follow-up hint goes out as a success trailer, but trailers only
 * drain on exit code 0 — so a later failure would otherwise discard the hint
 * for a build still running on the platform. Reported here instead, on the
 * path that actually runs, using the same stderr-in-every-format rule as
 * {@link reportUnattempted}.
 */
const reportStillBuilding = Effect.fnUntraced(function* (building: ReadonlyArray<string>) {
  if (building.length === 0) {
    return;
  }
  const output = yield* Output;
  yield* output.raw(`Still building: ${building.join(", ")}\n`, "stderr");
});

/**
 * `supabase compute push [name...]` — deploys the named compute,
 * or every compute when none are named.
 *
 * Deploys run one at a time: each is a server-side container build, and several
 * at once would hammer the alpha's per-project capacity. The first failure
 * stops the run; under `--no-wait`, only the package/upload/deploy legs are
 * serialized — the builds themselves run concurrently.
 */
export const computePush = Effect.fn("compute.push")(function* (
  flags: ComputePushFlags,
  options: {
    readonly pollSchedule?: Schedule.Schedule<unknown>;
    readonly pollRetrySchedule?: Schedule.Schedule<unknown>;
  } = {},
) {
  const output = yield* Output;
  const path = yield* Path.Path;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  // Resolved here, outside the block below, since caching it is one of that
  // block's own finalizers — everything else that can fail belongs inside so
  // those failures still flush telemetry.
  const projectRef = yield* resolveProjectTarget(flags);

  yield* Effect.gen(function* () {
    const project = yield* loadComputeProject;

    const requested =
      flags.names.length > 0
        ? yield* Effect.forEach(flags.names, validateComputeName)
        : yield* discoverComputeNames(project);

    if (requested.length === 0) {
      return yield* new NoComputeToDeployError({
        detail: `No Compute services were named, and none were found in ${displayPath(
          path,
          project.projectRoot,
          project.computeDir,
        )}.`,
        suggestion: "Scaffold one with `supabase compute new <name>`.",
      });
    }

    const names = [...new Set(requested)];
    const refSuffix = computeRemoteSuffix(flags, projectRef);

    if (Option.isNone(flags.exposure)) {
      for (const name of names) {
        if (project.section.compute[name] !== undefined) continue;
        const compute = yield* describeCompute(project, name);
        if (compute.entry === undefined && compute.sourceExists) {
          return yield* new MissingComputeExposureError({
            detail: `No exposure is configured for the unconfigured compute "${name}".`,
            suggestion: `Run \`supabase compute push ${name} --exposure public${refSuffix}\` or \`supabase compute push ${name} --exposure private${refSuffix}\`.`,
          });
        }
      }
    }

    // Before the first deploy, not after the last one: this payload always
    // carries a `compute` array, so `-o env` can never encode it, and finding
    // that out at the end means failing with the remote project already changed.
    yield* rejectComputeEnvOutput();

    yield* requireHostedMutationConsent({
      action: `Deploy compute ${names.join(", ")}`,
    });

    const machineOutput = yield* computeMachineOutputRequested();
    const deployed: Array<Record<string, unknown>> = [];
    // Accepted, but not finished: their builds outlive a failure further down
    // the loop, so the failure path has to name them. See `reportStillBuilding`.
    const stillBuilding: Array<string> = [];
    for (const [index, name] of names.entries()) {
      if (names.length > 1 && !machineOutput && output.format === "text") {
        // Progress, not an outcome, so this is text-only on both axes:
        // `machineOutput` tracks `-o` (which leaves `output.format` as `text`),
        // and `--output-format json` asked for a stream of events instead.
        yield* output.raw(
          `Deploying Compute ${index + 1}/${names.length}: ${aqua(name)}\n`,
          "stderr",
        );
      }

      const compute = yield* deployOneCompute({
        project,
        name,
        projectRef,
        refSuffix,
        instances: flags.instances,
        exposure: flags.exposure,
        secretsScope: flags.secretsScope.pipe(Option.orElse(() => flags.secretsScopeCustom)),
        noWait: flags.noWait,
        legacySourceTreeBundling: flags.legacySourceTreeBundling,
        machineOutput,
        ...(options.pollSchedule === undefined ? {} : { pollSchedule: options.pollSchedule }),
        ...(options.pollRetrySchedule === undefined
          ? {}
          : { pollRetrySchedule: options.pollRetrySchedule }),
      }).pipe(
        Effect.tapError(() =>
          reportStillBuilding(stillBuilding).pipe(
            Effect.andThen(reportUnattempted(names.slice(index + 1))),
          ),
        ),
      );
      deployed.push(compute);
      if (compute.build_state === "building") {
        stillBuilding.push(name);
      }
    }

    // Only for a run that deployed several: one compute already said so itself,
    // and repeating it as a summary reads like a second deploy.
    if (names.length > 1 && !machineOutput && output.format === "text") {
      yield* output.raw(
        `Deployed ${names.length} Compute to project ${projectRef}: ${names
          .map((name) => aqua(name, process.stdout))
          .join(", ")}\n`,
      );
    }

    const payload = { project_ref: projectRef, compute: deployed };

    // `-o` asks for a machine-readable stdout, so nothing human may be written
    // to it — `output.success` logs to stdout in text mode.
    if (yield* emitComputeMachineOutput(payload)) {
      return;
    }

    if (output.format !== "text") {
      yield* output.success("", payload);
    }
  }).pipe(
    Effect.ensuring(linkedProjectCache.cache(projectRef)),
    Effect.ensuring(telemetryState.flush),
  );
});
