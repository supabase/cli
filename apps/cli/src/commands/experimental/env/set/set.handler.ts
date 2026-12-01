import { V2SetEnvironmentSecretInput, V2SetEnvironmentVariableInput } from "@supabase/api/effect";
import { Effect, Option, Schema } from "effect";

import { CommandPlatformApi } from "../../../../auth/command-platform-api.service.ts";
import { requireHostedMutationConsent } from "../../../../command-internal/hosted-consent/hosted-consent.ts";
import { mapHttpError, sanitizeInlineName } from "../../../../command-internal/http-errors.ts";
import { resolveProjectTarget } from "../../../../command-internal/target/resolve-project-target.ts";
import { Output } from "../../../../shared/output/output.service.ts";
import { Stdin } from "../../../../shared/runtime/stdin.service.ts";
import { LinkedProjectCache } from "../../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import {
  EnvSetInputError,
  EnvSetNetworkError,
  EnvSetSecretArgumentError,
  EnvSetUnexpectedStatusError,
} from "../env.errors.ts";
import type { EnvSetFlags } from "./set.command.ts";

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_NAME_LENGTH = 256;
const MAX_VALUE_LENGTH = 24576;

const mapSetError = mapHttpError({
  networkError: EnvSetNetworkError,
  statusError: EnvSetUnexpectedStatusError,
  networkMessage: (cause) => `failed to set the environment value: ${cause}`,
  statusMessage: (status, body) =>
    `Unexpected status ${status} setting the environment value: ${body}`,
});

const decodeSecretInput = Schema.decodeEffect(V2SetEnvironmentSecretInput);
const decodeVariableInput = Schema.decodeEffect(V2SetEnvironmentVariableInput);

/** Drops the schema error, whose text can quote the value. */
const invalidInput = () =>
  new EnvSetInputError({
    message: "Invalid input: the name or value does not match the Management API's rules.",
  });

const validateName = (name: string): Option.Option<string> => {
  if (name.startsWith("SUPABASE_")) return Option.some("Names cannot start with SUPABASE_.");
  if ([...name].length > MAX_NAME_LENGTH) {
    return Option.some(`Names can be at most ${MAX_NAME_LENGTH} characters.`);
  }
  if (!NAME_PATTERN.test(name)) {
    return Option.some(
      "Names may contain only letters, digits and underscores, and cannot start with a digit.",
    );
  }
  return Option.none();
};

const validateValue = (value: string): Option.Option<string> => {
  if (value.length === 0) return Option.some("The value is empty.");
  if (/[\r\n]/.test(value)) {
    return Option.some("The value must be a single line. Escape line breaks, for example as \\n.");
  }
  if ([...value].length > MAX_VALUE_LENGTH) {
    return Option.some(`The value can be at most ${MAX_VALUE_LENGTH} characters.`);
  }
  return Option.none();
};

/** Drops the one line break that `echo` or a here-string adds to piped input. */
const stripTrailingLineBreak = (text: string) => text.replace(/\r?\n$/, "");

export const envSet = Effect.fn("env.set")(function* (flags: EnvSetFlags) {
  const output = yield* Output;
  const api = yield* CommandPlatformApi;
  const stdin = yield* Stdin;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;

  const kind = flags.visible ? "variable" : "secret";
  const { name, environment } = flags;
  yield* Effect.annotateCurrentSpan({ "env.environment": environment, "env.kind": kind });

  if (!flags.visible && Option.isSome(flags.value)) {
    return yield* new EnvSetSecretArgumentError({
      message:
        "Secret values cannot be passed as an argument, where they would be saved in shell history.",
      suggestion: `Run \`supabase env set ${sanitizeInlineName(name)} --environment ${environment}\` to enter the value at a prompt, or pipe it on stdin. Pass --visible to store a readable variable instead.`,
    });
  }

  const nameIssue = validateName(name);
  if (Option.isSome(nameIssue)) {
    return yield* new EnvSetInputError({ message: `Invalid name: ${nameIssue.value}` });
  }

  const ref = yield* resolveProjectTarget(flags, { parent: true });

  yield* Effect.gen(function* () {
    const promptMessage = `Enter the value of ${sanitizeInlineName(name)}: `;
    let source: "argument" | "prompt" | "stdin";
    let value: string;
    if (Option.isSome(flags.value)) {
      source = "argument";
      value = flags.value.value;
    } else if (stdin.isTTY) {
      source = "prompt";
      value = flags.visible
        ? yield* output.promptText(promptMessage)
        : yield* output.promptPassword(promptMessage);
    } else {
      source = "stdin";
      value = stripTrailingLineBreak(Option.getOrElse(yield* stdin.readPipedText, () => ""));
    }
    yield* Effect.annotateCurrentSpan("env.value_source", source);

    const valueIssue = validateValue(value);
    if (Option.isSome(valueIssue)) {
      return yield* new EnvSetInputError({ message: `Invalid value: ${valueIssue.value}` });
    }

    const write = flags.visible
      ? api.v2
          .setEnvironmentVariable(
            yield* decodeVariableInput({
              ref,
              environment,
              name,
              data: { type: "environment_variable", attributes: { value } },
            }).pipe(Effect.mapError(invalidInput)),
          )
          .pipe(Effect.asVoid)
      : api.v2
          .setEnvironmentSecret(
            yield* decodeSecretInput({
              ref,
              environment,
              name,
              data: { type: "environment_secret", attributes: { value } },
            }).pipe(Effect.mapError(invalidInput)),
          )
          .pipe(Effect.asVoid);

    yield* requireHostedMutationConsent({
      action: `Set ${kind} ${sanitizeInlineName(name)} on the ${environment} environment`,
    });

    const setting = output.format === "text" ? yield* output.task(`Setting ${kind}...`) : undefined;
    yield* write.pipe(
      Effect.tapError(() => setting?.fail() ?? Effect.void),
      Effect.catch(mapSetError),
    );
    yield* setting?.clear ?? Effect.void;

    if (output.format === "json" || output.format === "stream-json") {
      yield* output.success("Finished supabase env set.", {
        project_ref: ref,
        environment,
        name,
        kind,
      });
      return;
    }

    yield* output.raw(
      `Set ${kind} ${sanitizeInlineName(name)} on the ${environment} environment. Branches that use it receive the value on their next deploy.\n`,
    );
  }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)), Effect.ensuring(telemetryState.flush));
});
