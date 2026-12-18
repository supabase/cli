import { Effect, Redacted, Schema } from "effect";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { canPrompt } from "../../command-internal/hosted-consent/hosted-consent.prompt.ts";
import { Output } from "../../shared/output/output.service.ts";
import { BootstrapInvalidTemplateError } from "./bootstrap.errors.ts";

interface HostedInput {
  readonly name: string;
  readonly value: Redacted.Redacted<string>;
}

const SecretName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/));
const SecretValue = Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(24576));
const invalid = (message: string) => new BootstrapInvalidTemplateError({ message });

const existingSecretNames = Effect.fn("bootstrap.inputs.existingSecretNames")(function* (
  projectRef: string,
) {
  const api = yield* CommandPlatformApi;
  const secrets = yield* api.v1
    .listAllSecrets({ ref: projectRef })
    .pipe(
      Effect.mapError(() =>
        invalid(
          `Could not check project secrets. Verify secrets read access with \`supabase secrets list --remote=${projectRef}\` and retry.`,
        ),
      ),
    );
  return new Set(secrets.map(({ name }) => name));
});

export const collectHostedInputs = Effect.fn("bootstrap.inputs.collect")(function* (options: {
  readonly projectRef: string | undefined;
  readonly templateShaSuffix?: string;
  readonly secretsScope: string | ReadonlyArray<string> | undefined;
}) {
  const pending: HostedInput[] = [];
  if (typeof options.secretsScope === "string" || options.secretsScope === undefined)
    return pending;
  const names = [...new Set(options.secretsScope)];
  for (const name of names) {
    yield* Schema.decodeEffect(SecretName)(name).pipe(
      Effect.mapError(() =>
        invalid(
          "Hosted secret names must be valid environment variable names of at most 256 characters.",
        ),
      ),
    );
  }
  const customNames = names.filter((name) => !name.startsWith("SUPABASE_"));
  if (customNames.length === 0) return pending;
  const output = yield* Output;
  yield* output.raw(`Required hosted secrets: ${customNames.join(", ")}.\n`, "stderr");
  const existing =
    options.projectRef === undefined
      ? new Set<string>()
      : yield* existingSecretNames(options.projectRef);
  const missing = customNames.filter((name) => !existing.has(name));
  if (missing.length === 0) return pending;
  const target = options.projectRef === undefined ? "<project-ref>" : options.projectRef;
  if (!(yield* canPrompt))
    return yield* invalid(
      `Missing hosted secrets: ${missing.join(", ")}. Preprovision these project secrets with \`supabase secrets set --env-file <private-env-file> --remote=${target} --yes\` after reviewing the target and secret names, then retry bootstrap with --remote=${target} --yes${options.templateShaSuffix ?? ""} after reviewing the template. For a new project, create it first with \`supabase projects create\`.`,
    );
  yield* output.raw(
    `After confirmation, ${missing.join(", ")} will be saved as project-wide Supabase secrets. This Compute receives its explicit secrets_scope names; other project services may also access these secrets. Existing values are reused.\n`,
    "stderr",
  );
  for (const name of missing) {
    const value = yield* output.promptPassword(`Value for ${name}:`, { preserveWhitespace: true });
    yield* Schema.decodeEffect(SecretValue)(value).pipe(
      Effect.mapError(() =>
        invalid(`The value for ${name} must contain 1 to 24576 characters. No secrets were saved.`),
      ),
    );
    pending.push({ name, value: Redacted.make(value) });
  }
  return pending;
});

export const applyHostedInputs = Effect.fn("bootstrap.inputs.apply")(function* (
  projectRef: string,
  pending: ReadonlyArray<HostedInput>,
  templateShaSuffix = "",
) {
  if (pending.length === 0) return;
  const api = yield* CommandPlatformApi;
  const existing = yield* existingSecretNames(projectRef);
  const missing = pending.filter(({ name }) => !existing.has(name));
  for (let offset = 0; offset < missing.length; offset += 100) {
    yield* api.v1
      .bulkCreateSecrets({
        ref: projectRef,
        body: missing.slice(offset, offset + 100).map(({ name, value }) => ({
          name,
          value: Redacted.value(value),
        })),
      })
      .pipe(
        Effect.mapError(() =>
          invalid(
            `Could not save required project secrets. The request may have been applied. Check names with \`supabase secrets list --remote=${projectRef}\`, preprovision any missing secrets with \`supabase secrets set --env-file <private-env-file> --remote=${projectRef} --yes\` after reviewing the target and secret names, and retry bootstrap with --remote=${projectRef} --yes${templateShaSuffix} after reviewing the template. Existing secrets will be reused.`,
          ),
        ),
      );
  }
});
