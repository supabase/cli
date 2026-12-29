import { Effect, Schedule } from "effect";
import type * as HttpClientError from "effect/http/HttpClientError";

import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { DebugFlag } from "../../command-internal/global-flags.ts";
import { sanitizeErrorBody } from "../../command-internal/http-errors.ts";
import { Output } from "../../shared/output/output.service.ts";
import { BootstrapHealthError } from "./bootstrap.errors.ts";
import { bootstrapBackoff, bootstrapRetrySchedule } from "./bootstrap.retry.ts";

export const waitForProjectHealth = Effect.fn("bootstrap.waitHealthy")(function* (
  projectRef: string,
  schedule: Schedule.Schedule<unknown> = bootstrapBackoff,
  requiredServices: readonly ("db" | "storage")[] = ["db"],
) {
  const api = yield* CommandPlatformApi;
  const output = yield* Output;
  const debug = yield* DebugFlag;
  const retry = bootstrapRetrySchedule({ schedule, debug, output });
  yield* Effect.gen(function* () {
    if (output.format === "text") yield* output.raw("Checking project health...\n", "stderr");
    const services = yield* api.v1
      .getServicesHealth({ ref: projectRef, services: [...requiredServices] })
      .pipe(
        Effect.catchTags({
          HttpClientError: mapHealthHttpError,
          SchemaError: (cause) =>
            Effect.fail(
              new BootstrapHealthError({ message: `Error status 0: ${cause}`, decode: true }),
            ),
          HttpBodyError: healthTransportError,
          SupabaseApiInputError: healthTransportError,
        }),
      );
    if (requiredServices.some((name) => !services.some((service) => service.name === name)))
      return yield* new BootstrapHealthError({
        message: "Required project services are still starting.",
      });
    for (const service of services) {
      if (!service.healthy)
        return yield* new BootstrapHealthError({
          message: `Service not healthy: ${service.name} (${service.status})`,
        });
    }
  }).pipe(Effect.withTracerEnabled(false), Effect.retry(retry));
});

const healthTransportError = (cause: unknown) =>
  Effect.fail(new BootstrapHealthError({ message: `Error status 0: ${cause}`, transport: true }));

const mapHealthHttpError = (
  cause: HttpClientError.HttpClientError,
): Effect.Effect<never, BootstrapHealthError> => {
  if (cause.response === undefined) return healthTransportError(cause);
  const status = cause.response.status;
  return cause.response.text.pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map(sanitizeErrorBody),
    Effect.flatMap((body) =>
      Effect.fail(new BootstrapHealthError({ message: `Error status ${status}: ${body}`, status })),
    ),
  );
};
