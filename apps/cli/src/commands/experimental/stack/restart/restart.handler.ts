import { Cause, Effect, Exit, Option, Path } from "effect";
import type { StackError } from "@supabase/stack/effect";
import { Output } from "../../../../shared/output/output.service.ts";
import { OutputFlag } from "../../../../command-internal/global-flags.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import {
  failedOutcomesDetail,
  mapTargetError,
  missingStackAdvice,
  rejectStackOutput,
  sharedMemorySuggestion,
  StackApi,
  StackTargetResolver,
} from "../../../../command-internal/stack-target.ts";
import { wideListenAddressWarning } from "../../../../command-internal/stack-listen-address.ts";
import { StackCommandRestartError } from "./restart.errors.ts";
import type { StackRestartFlags } from "./restart.command.ts";

const runtimeError = (cause: StackError) => {
  const detail = failedOutcomesDetail(cause);
  const suggestion = sharedMemorySuggestion(`${cause.message}\n${detail ?? ""}`);
  return new StackCommandRestartError({
    reason: "stack",
    message: cause.message,
    ...(detail === undefined ? {} : { detail }),
    ...(suggestion === undefined ? {} : { suggestion }),
    cause,
  });
};

export const stackRestart = Effect.fn("experimental.stack.restart")(function* (
  flags: StackRestartFlags,
) {
  const telemetry = yield* TelemetryState;
  return yield* Effect.gen(function* () {
    const output = yield* Output;
    const settings = yield* CommandSettings;
    const path = yield* Path.Path;
    const api = yield* StackApi;
    const resolver = yield* StackTargetResolver;
    const targetError = mapTargetError((props) => new StackCommandRestartError(props));
    yield* rejectStackOutput(yield* Effect.serviceOption(OutputFlag)).pipe(
      Effect.mapError(targetError),
    );
    const target = yield* resolver
      .resolve({
        projectRoot: settings.workdir,
        runtime: "auto",
        ...(Option.isSome(flags.stack) ? { stack: flags.stack.value } : {}),
      })
      .pipe(Effect.mapError(targetError));
    if (target.id === undefined)
      return yield* new StackCommandRestartError({
        reason: "not-found",
        ...missingStackAdvice(target.name),
      });
    const stack = yield* api
      .open({
        id: target.id,
        stateRoot: path.join(settings.supabaseHome, "stacks"),
        cacheRoot: path.join(settings.supabaseHome, "cache", "stack"),
      })
      .pipe(Effect.mapError(runtimeError));
    const composition = yield* stack.composition.describe.pipe(Effect.mapError(runtimeError));
    if (composition.members.length === 0)
      return yield* new StackCommandRestartError({
        reason: "lifecycle",
        message: "The selected stack has not been configured yet.",
        suggestion: "Run supabase stack start first.",
      });
    const task = yield* output.task("Restarting the saved stack composition...");
    const observations = yield* stack.composition.restart.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? task.clear
          : Cause.hasInterruptsOnly(exit.cause)
            ? task.cancel()
            : task.fail(Option.getOrUndefined(Exit.findErrorOption(exit))?.message),
      ),
      Effect.mapError(runtimeError),
    );
    const services = observations.map(({ id, config, lifecycle, health, wakeEnabled }) => ({
      id,
      service: config.service,
      lifecycle,
      health,
      wake_enabled: wakeEnabled,
    }));
    yield* Effect.annotateCurrentSpan({ "stack.service_count": services.length });
    // `target.id` is set, so the target carries the saved runtime.
    const warning =
      target.runtime === undefined
        ? undefined
        : yield* wideListenAddressWarning(stack, target.runtime).pipe(
            Effect.mapError(runtimeError),
          );
    if (output.format === "text") {
      yield* output.raw(`Stack ${stack.id} restarted using its saved configuration.\n`);
      for (const service of services)
        yield* output.raw(
          `  ${service.service}: ${service.lifecycle}, health ${service.health ?? "unavailable"}\n`,
        );
    } else yield* output.success("", { id: stack.id, services });
    if (warning !== undefined) yield* output.warn(warning);
    return services;
  }).pipe(Effect.ensuring(telemetry.flush));
});
