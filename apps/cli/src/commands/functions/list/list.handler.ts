import { operationDefinitions } from "@supabase/api/effect";
import { Effect, Option, Result } from "effect";

import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { mapHttpError, sanitizeErrorBody } from "../../../command-internal/http-errors.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { decodeFunctionsResponse, hasJsonContentType } from "./list.encoders.ts";
import {
  FunctionsEnvNotSupportedError,
  FunctionsListNetworkError,
  FunctionsListUnexpectedStatusError,
} from "./list.errors.ts";
import type { FunctionsListFlags } from "./list.command.ts";

const mapListError = mapHttpError({
  networkError: FunctionsListNetworkError,
  statusError: FunctionsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list functions: ${cause}`,
  statusMessage: (status, body) => `unexpected list functions status ${status}: ${body}`,
});

export const functionsList = Effect.fn("functions.list")(function* (flags: FunctionsListFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;
  // Resolve after the executor starts the handler so resolution failure still flushes telemetry.
  const project = yield* CommandProject;
  const ref = yield* resolveProjectTarget(flags).pipe(Effect.tap(project.register));
  yield* Effect.annotateCurrentSpan("project.ref", ref);

  const fetching =
    output.format === "text" ? yield* output.task("Fetching functions...") : undefined;
  const response = yield* api.executeRaw(operationDefinitions.v1ListAllFunctions, { ref }).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapListError),
  );
  if (response.status !== 200) {
    const body = sanitizeErrorBody(yield* response.text.pipe(Effect.orElseSucceed(() => "")));
    yield* fetching?.fail() ?? Effect.void;
    return yield* new FunctionsListUnexpectedStatusError({
      status: response.status,
      body,
      message: `unexpected list functions status ${response.status}: ${body}`,
    });
  }
  const rawBody = yield* response.text.pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.mapError(
      (cause) => new FunctionsListNetworkError({ message: `failed to list functions: ${cause}` }),
    ),
  );
  if (!hasJsonContentType(response)) {
    const body = sanitizeErrorBody(rawBody);
    yield* fetching?.fail() ?? Effect.void;
    return yield* new FunctionsListUnexpectedStatusError({
      status: response.status,
      body,
      message: `unexpected list functions status ${response.status}: ${body}`,
    });
  }
  const decodedFunctions = decodeFunctionsResponse(rawBody);
  if (Result.isFailure(decodedFunctions)) {
    yield* fetching?.fail() ?? Effect.void;
    return yield* new FunctionsListNetworkError({
      message: decodedFunctions.failure,
      decode: true,
    });
  }
  yield* fetching?.clear ?? Effect.void;
  const { functions, isNil } = decodedFunctions.success;
  yield* Effect.annotateCurrentSpan("function.count", functions.length);

  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  if (outputFlagFormat === "env") {
    return yield* new FunctionsEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  return { output: { functions, message: "" as const }, hookData: { isNil } };
});
