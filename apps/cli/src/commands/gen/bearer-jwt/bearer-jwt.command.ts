import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { commandSettingsLayer } from "../../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { genBearerJwt } from "./bearer-jwt.handler.ts";
import { parseBearerJwtExp, parseBearerJwtValidFor } from "./bearer-jwt.flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  // `--role` stays optional at parse time so a missing value is enforced in
  // the handler instead, after telemetry is wired up — see
  // `GenBearerJwtRoleRequiredError`.
  role: Flag.String("role").pipe(
    Flag.withDescription("Postgres role to use."),
    Flag.annotate(FlagDocumentation, { required: true }),
    Flag.optional,
  ),
  // The website retains its compatibility label; an omitted --sub adds no claim.
  sub: Flag.String("sub").pipe(
    Flag.withDescription("User ID to impersonate."),
    Flag.annotate(FlagDocumentation, { defaultValue: "anonymous", helpDefault: false }),
    Flag.optional,
  ),
  exp: Flag.String("exp").pipe(
    Flag.withDescription("Expiry timestamp for this token."),
    Flag.mapTryCatch(
      (value) => parseBearerJwtExp(value),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
    Flag.optional,
  ),
  validFor: Flag.String("valid-for").pipe(
    Flag.withDescription("Validity duration for this token."),
    Flag.withDefault("30m"),
    Flag.annotate(FlagDocumentation, { defaultValue: "30m0s" }),
    Flag.mapTryCatch(
      (value) => parseBearerJwtValidFor(value),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  payload: Flag.String("payload").pipe(
    Flag.withDescription("Custom claims in JSON format."),
    Flag.withDefault("{}"),
  ),
} as const;

export type GenBearerJwtFlags = CliCommand.Command.Config.Infer<typeof config>;

const genBearerJwtRuntimeLayer = Layer.mergeAll(
  debugLoggerLayer,
  commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer)),
  telemetryStateLayer,
  commandRuntimeLayer(["gen", "bearer-jwt"]),
  // The stdin JWK/kid prompts (`getSigningKey`) read piped stdin even on a
  // non-TTY, same as `gen signing-key`'s overwrite confirmation.
  stdinLayer,
);

export const genBearerJwtCommand = Command.make("bearer-jwt", config).pipe(
  withSearchHints({
    intents: [
      "make a token for calling the data api as a user or role",
      "get a jwt to test requests with curl",
      "create a JWT for a specific role or user id",
    ],
    keywords: ["jwt", "bearer", "token"],
  }),
  Command.withDescription("Generate a Bearer Auth JWT for accessing Data API"),
  Command.withShortDescription("Generate a Bearer Auth JWT for accessing Data API"),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["role", "sub", "exp", "valid-for", "payload"],
  }),
  Command.withHandler((flags) =>
    genBearerJwt(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(genBearerJwtRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
