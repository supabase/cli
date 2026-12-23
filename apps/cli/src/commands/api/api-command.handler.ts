import { Cause, Effect, Exit, Option } from "effect";

import { CommandPlatformApiFactory } from "../../auth/command-platform-api-factory.service.ts";
import { ApiCommandUsageError } from "../../command-internal/command-errors/api-command.errors.ts";
import { parseDuration } from "../../command-internal/duration.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { requireHostedMutationConsent } from "../../command-internal/hosted-consent/hosted-consent.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { resolveProjectTarget } from "../../command-internal/target/resolve-project-target.ts";
import { Output } from "../../shared/output/output.service.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import {
  acceptanceOf,
  linkedReadInput,
  refOnlyStatusCommand,
  sendApiRequest,
  summaryText,
  waitForOperation,
  writeApiResponse,
  writeDryRun,
} from "./api-command-execute.ts";
import { escapeControlCharacters } from "../../shared/output/escape-control-characters.ts";
import {
  assembleInput,
  consentDetails,
  decodeInput,
  previewRequest,
  readBodyOverride,
} from "./api-command-request.ts";
import {
  DEFAULT_WAIT_TIMEOUT,
  type ApiCommandEntry,
  type ResolvedWait,
} from "./api-command.model.ts";

const NANOSECONDS_PER_MILLISECOND = 1_000_000;
const MILLIS_PER_MINUTE = 60_000;

const parseTimeoutMillis = (value: string) =>
  Effect.try({
    try: () => parseDuration(value) / NANOSECONDS_PER_MILLISECOND,
    catch: () =>
      new ApiCommandUsageError({
        message: `--timeout ${value} is not a valid duration.`,
        suggestion: "Use a duration such as 90s or 10m.",
      }),
  }).pipe(
    Effect.filterOrFail(
      (millis) => millis > 0,
      () =>
        new ApiCommandUsageError({
          message: `--timeout ${value} must be greater than zero.`,
          suggestion: "Use a duration such as 90s or 10m.",
        }),
    ),
  );

/**
 * Runs `use` under an output task, handing it the task's message updater; the task is cleared on
 * success and marked failed or cancelled otherwise. Only an interactive text run shows progress,
 * so machine formats and piped output carry only the result.
 */
const withTask = <A, E, R>(
  message: string,
  use: (update: (message: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const output = yield* Output;
    if (output.format !== "text" || !output.interactive) return yield* use(() => Effect.void);
    const task = yield* output.task(message);
    return yield* use(task.message).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? task.clear
          : Cause.hasInterruptsOnly(exit.cause)
            ? task.cancel()
            : task.fail(),
      ),
    );
  });

/** Whole minutes once a minute has passed, seconds before; the task only refreshes on a minute boundary. */
const formatElapsed = (millis: number): string =>
  millis < MILLIS_PER_MINUTE
    ? `${Math.floor(millis / 1000)}s`
    : `${Math.floor(millis / MILLIS_PER_MINUTE)}m`;

/** The parsed flags of a generated command. */
interface ApiCommandFlags {
  readonly remote: Parameters<typeof resolveProjectTarget>[0]["remote"];
  readonly projectRef: Parameters<typeof resolveProjectTarget>[0]["projectRef"];
  readonly argument?: string;
  readonly body?: Option.Option<string>;
  readonly file?: Option.Option<string>;
  readonly dryRun: boolean;
  readonly wait?: boolean;
  readonly timeout?: Option.Option<string>;
  readonly api: Parameters<typeof assembleInput>[2];
}

/** Runs one generated command: assemble and validate the request, consent, send, optionally wait, print. */
export const handle = Effect.fn("api-command.run")(function* (
  entry: ApiCommandEntry,
  resolved: ResolvedWait | undefined,
  flags: ApiCommandFlags,
) {
  yield* Effect.annotateCurrentSpan("operation.id", entry.operationId);
  const telemetryState = yield* TelemetryState;
  const cache = yield* LinkedProjectCache;
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const format = output.format;
  yield* Effect.annotateCurrentSpan("output.presentation", format);
  yield* Effect.gen(function* () {
    if (Option.isSome(outputFlag)) {
      return yield* new ApiCommandUsageError({
        message: unsupportedOutputFlagMessage(entry.command.join(" ")),
      });
    }
    const waiting = resolved !== undefined && flags.wait === true;
    const timeout = flags.timeout ?? Option.none();
    if (!waiting && Option.isSome(timeout)) {
      return yield* new ApiCommandUsageError({
        message: "--timeout only applies with --wait.",
        suggestion: "Add --wait, or drop --timeout.",
      });
    }
    const timeoutMillis = waiting
      ? yield* parseTimeoutMillis(Option.getOrElse(timeout, () => DEFAULT_WAIT_TIMEOUT))
      : 0;
    const ref = yield* resolveProjectTarget(flags);
    yield* Effect.gen(function* () {
      const override = yield* readBodyOverride({
        body: flags.body ?? Option.none(),
        file: flags.file ?? Option.none(),
      });
      const input = yield* assembleInput(entry, ref, flags.api, override, flags.argument);
      const decoded = yield* decodeInput(entry, input);

      if (flags.dryRun) {
        yield* Effect.annotateCurrentSpan("run.outcome", "dry_run");
        return yield* writeDryRun(previewRequest(entry, decoded), format);
      }
      if (!entry.readOnly) {
        yield* requireHostedMutationConsent({
          action: summaryText(entry),
          details: [
            ...(entry.confirmDescription && entry.description ? [entry.description] : []),
            ...consentDetails(entry, decoded),
          ],
        });
      }
      const api = yield* (yield* CommandPlatformApiFactory).make;
      const acceptance = acceptanceOf(
        entry,
        resolved === undefined ? undefined : refOnlyStatusCommand(resolved.statusEntry, ref),
      );

      if (waiting) {
        // A read that polls itself needs no change request; any other wait sends the change first.
        const selfPolling = resolved.readEntry.operationId === entry.operationId;
        const accepted = selfPolling
          ? undefined
          : yield* withTask(summaryText(entry), () =>
              sendApiRequest(api, entry, decoded, { acceptance }),
            );
        const readInput =
          accepted === undefined
            ? input
            : yield* linkedReadInput({
                wait: resolved.wait,
                ref,
                changed: accepted,
                accepted: acceptance ?? { action: summaryText(entry) },
              });
        const polling = summaryText(resolved.readEntry);
        const settled = yield* withTask(polling, (update) =>
          waitForOperation({
            api,
            wait: resolved.wait,
            readEntry: resolved.readEntry,
            statusEntry: resolved.statusEntry,
            readInput,
            ref,
            timeoutMillis,
            accepted: acceptance,
            onPoll: ({ status, elapsedMillis }) =>
              update(
                `${polling} (status: ${escapeControlCharacters(status)}, ${formatElapsed(elapsedMillis)})`,
              ),
          }),
        );
        yield* Effect.annotateCurrentSpan("run.outcome", "waited");
        return yield* writeApiResponse(settled, format, acceptance);
      }
      const response = yield* withTask(summaryText(entry), () =>
        sendApiRequest(api, entry, decoded, { acceptance }),
      );
      yield* Effect.annotateCurrentSpan("run.outcome", "sent");
      return yield* writeApiResponse(response, format, acceptance);
    }).pipe(Effect.ensuring(flags.dryRun ? Effect.void : cache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
