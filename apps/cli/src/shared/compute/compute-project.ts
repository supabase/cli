import { Effect, FileSystem, Option, Path } from "effect";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { CliConfigValues } from "../../config/cli-config-values.service.ts";
import { readComputeSection, type ComputeEntry, type ComputeSection } from "./compute-config.ts";
import { computeDir, computeRootDir, computeSourceDir } from "./compute-paths.ts";
import { validateComputeNameMessage } from "./compute-runtimes.ts";
import { InvalidComputeNameError } from "./compute.errors.ts";

export interface ComputeProject {
  readonly projectRoot: string;
  readonly supabaseDir: string;
  readonly configPath: string;
  readonly section: ComputeSection;

  readonly computeDir: string;
}

export const loadComputeProject = Effect.gen(function* () {
  const settings = yield* CommandSettings;
  const path = yield* Path.Path;
  const configValues = yield* CliConfigValues;

  const projectRoot = settings.workdir;
  const supabaseDir = path.join(projectRoot, "supabase");

  const resolvedConfig = yield* configValues.load({
    workdir: projectRoot,
    projectRef: Option.none(),
  });

  return {
    projectRoot,
    supabaseDir,
    configPath: resolvedConfig.hasConfigFile
      ? resolvedConfig.loaded.path
      : path.join(supabaseDir, "config.toml"),
    section: readComputeSection(resolvedConfig.materialized.config.compute),
    computeDir: computeRootDir(path, projectRoot),
  } satisfies ComputeProject;
});

export const loadComputeProjectForReporting = Effect.fnUntraced(function* () {
  const loaded = yield* loadComputeProject.pipe(Effect.option);
  if (Option.isSome(loaded)) {
    return loaded.value;
  }

  const settings = yield* CommandSettings;
  const path = yield* Path.Path;
  const projectRoot = settings.workdir;
  const supabaseDir = path.join(projectRoot, "supabase");
  return {
    projectRoot,
    supabaseDir,
    configPath: path.join(supabaseDir, "config.toml"),
    section: readComputeSection(undefined),
    computeDir: computeRootDir(path, projectRoot),
  } satisfies ComputeProject;
});

interface ResolvedCompute {
  readonly name: string;
  readonly entry: ComputeEntry | undefined;

  readonly defaultDir: string;

  readonly sourceDir: string;

  readonly sourceExists: boolean;

  readonly sourceResolved: boolean;
}

export const describeComputeForReporting = Effect.fnUntraced(function* (
  project: ComputeProject,
  name: string,
) {
  const path = yield* Path.Path;
  const described = yield* describeCompute(project, name).pipe(Effect.option);
  if (Option.isSome(described)) {
    return described.value;
  }
  return {
    name,
    entry: project.section.compute[name],
    defaultDir: computeDir(path, project.projectRoot, name),
    sourceDir: computeDir(path, project.projectRoot, name),
    sourceExists: false,
    sourceResolved: false,
  } satisfies ResolvedCompute;
});

export const describeCompute = Effect.fnUntraced(function* (project: ComputeProject, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = project.section.compute[name];
  const defaultDir = computeDir(path, project.projectRoot, name);
  const sourceDir = yield* computeSourceDir({
    projectRoot: project.projectRoot,
    defaultDir,
    name,
    configuredSource: entry?.source,
  });
  const info = yield* fs.stat(sourceDir).pipe(Effect.option);

  return {
    name,
    entry,
    defaultDir,
    sourceDir,
    sourceExists: Option.isSome(info) && info.value.type === "Directory",
    sourceResolved: true,
  } satisfies ResolvedCompute;
});

export const validateComputeName = Effect.fnUntraced(function* (name: string) {
  const invalid = validateComputeNameMessage(name);
  if (invalid !== undefined) {
    return yield* new InvalidComputeNameError({
      detail: `"${name}" is not a valid compute name. ${invalid}`,
      suggestion: "Compute names become hostnames, so they must be DNS labels.",
    });
  }
  return name;
});

export const discoverComputeNames = Effect.fn("Compute.discoverNames")(function* (
  project: ComputeProject,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(project.computeDir)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );

  const scaffolded: Array<string> = [];
  for (const entry of entries) {
    const info = yield* fs.stat(path.join(project.computeDir, entry)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
    if (Option.isSome(info) && info.value.type === "Directory") {
      scaffolded.push(entry);
    }
  }

  const names = [...new Set([...scaffolded, ...Object.keys(project.section.compute)])]
    .filter((name) => validateComputeNameMessage(name) === undefined)
    .sort();
  yield* Effect.annotateCurrentSpan({ "compute.count": names.length });
  return names;
});
