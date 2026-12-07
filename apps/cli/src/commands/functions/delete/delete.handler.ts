import { Effect } from "effect";
import { deleteFunction, validateDeleteSlug } from "../../../shared/functions/delete.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import type { ProjectResolutionLifecycle } from "../../../command-internal/command-executor.ts";
import type { FunctionsDeleteFlags } from "./delete.command.ts";

export const resolveFunctionsDeleteProject = (
  flags: FunctionsDeleteFlags,
  lifecycle: ProjectResolutionLifecycle,
) =>
  lifecycle.armTelemetryFlush.pipe(
    Effect.andThen(validateDeleteSlug(flags.functionName)),
    Effect.andThen(resolveProjectTarget(flags)),
  );

export const functionsDelete = Effect.fn("functions.delete")(function* (
  flags: FunctionsDeleteFlags,
  ref: string,
) {
  yield* Effect.annotateCurrentSpan("project.ref", ref);
  const api = yield* CommandPlatformApi;
  return { output: yield* deleteFunction({ slug: flags.functionName }, ref, api) };
});
