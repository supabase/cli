import { Effect, Option, Path, type Schedule } from "effect";
import { Output } from "../../../../shared/output/output.service.ts";
import {
  emitComputeMachineOutput,
  rejectComputeEnvOutput,
  computeMachineOutputRequested,
  computeRemoteSuffix,
} from "../../../../shared/compute/compute-output.ts";
import { aqua } from "../../../../command-internal/colors.ts";
import { displayPath } from "../../../../shared/compute/compute-paths.ts";
import {
  NoComputeToDeployError,
  MissingComputeExposureError,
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
} from "../../../../shared/compute/compute-project.ts";
import { deployOneCompute } from "../../../../shared/compute/compute-deploy.ts";
import type { ComputePushFlags } from "./push.command.ts";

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
