import { Effect, FileSystem, Path } from "effect";
import {
  decodeFunctionsManifest,
  FUNCTIONS_MANIFEST_FILE,
} from "../../../../shared/compute/functions-manifest.ts";
import { ComputeFunctionsNotGatewayError } from "../../../../shared/compute/compute.errors.ts";
import { describeCompute, loadComputeProject, validateComputeName } from "../compute.shared.ts";

/**
 * A compute that `compute functions new` created: configured, on disk, and carrying a readable
 * `functions.json`.
 */
export const loadGatewayCompute = Effect.fn("compute.functions.loadGateway")(function* (
  rawName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* loadComputeProject;
  const name = yield* validateComputeName(rawName);
  const compute = yield* describeCompute(project, name);

  if (compute.entry === undefined) {
    return yield* new ComputeFunctionsNotGatewayError({
      detail: `"${name}" is not configured in ${project.configPath}.`,
      suggestion: "Create it with `supabase compute functions new`.",
    });
  }
  if (!compute.sourceExists) {
    return yield* new ComputeFunctionsNotGatewayError({
      detail: `The directory of "${name}" does not exist.`,
      suggestion: "Restore it, or create a new compute with `supabase compute functions new`.",
    });
  }

  const manifestPath = path.join(compute.sourceDir, FUNCTIONS_MANIFEST_FILE);
  const text = yield* fs.readFileString(manifestPath).pipe(Effect.option);
  const manifest = text._tag === "Some" ? decodeFunctionsManifest(text.value) : undefined;
  if (manifest === undefined) {
    return yield* new ComputeFunctionsNotGatewayError({
      detail: `"${name}" has no readable ${FUNCTIONS_MANIFEST_FILE}, so it is not a functions compute.`,
      suggestion: "Create one with `supabase compute functions new`.",
    });
  }

  return { project, name, dir: compute.sourceDir, manifest };
});
