import { describe, expect, it } from "@effect/vitest";
import * as Platform from "../shared/runtime/platform.ts";
import { Cause, Effect, Exit, Layer, Option, Schema, Stdio } from "effect";
import { Flag } from "effect/cli";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import {
  AgentFlag,
  CreateTicketFlag,
  DebugFlag,
  DnsResolverFlag,
  OutputFlag,
  WorkdirFlag,
} from "../command-internal/global-flags.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { RelayLoginArm } from "../shared/telemetry/relay-login-arm.service.ts";
import { CurrentAnalyticsContext } from "../shared/telemetry/analytics-context.ts";
import { AccessTokenRequiredError } from "../auth/errors.ts";
import {
  PropConfigKey,
  PropErrorCategory,
  PropErrorFingerprint,
  PropErrorKind,
  PropHasSuggestion,
  PropOrioleDb,
  PropStackBackend,
  PropSuggestedCommand,
  PropSuggestionType,
  PropWorkflow,
} from "../shared/telemetry/event-catalog.ts";
import { classifyCliErrorActionability } from "../shared/telemetry/error-actionability.ts";
import { ConfigValidateProblemsError } from "../commands/config/validate/validate.errors.ts";
import { ProcessControl } from "../shared/runtime/process-control.service.ts";
import { BranchesCreateUnexpectedStatusError } from "../commands/branches/branches.errors.ts";
import { ConfigDiffLoadConfigError } from "../commands/config/diff/diff.errors.ts";
import { CliConfigValueError } from "../config/cli-config.errors.ts";
import { DbDumpRunError } from "../commands/db/dump/dump.errors.ts";
import { DbConfigLoginRoleMissingPrivilegedRoleError } from "../command-internal/db-config.errors.ts";
import { StdoutClosedError } from "../shared/output/errors.ts";
import { IdentityStitch } from "../command-internal/identity-stitch.ts";
import { OutputFlagPolicy } from "../command-internal/output-flag-policy.ts";
import { RemovedSurfaceError } from "../command-internal/removed-command.ts";
import { TargetPolicy, type TargetGroup } from "../command-internal/target/target-policy.ts";
import {
  RecordTelemetryValue,
  recordFailureBeforeHandler,
  withCommandTelemetry,
} from "./command-telemetry.ts";
import { recordCommandTelemetry, type TargetGroups } from "./command-telemetry-attributes.ts";
import { stackBackendLayer } from "../command-internal/stack-backend.ts";
import {
  QUERY_OUTPUT_FORMATS,
  InvalidOutputFormatError,
} from "../command-internal/output-formats.ts";
import { mockTelemetryStateTracked } from "../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockTelemetryRuntime,
} from "../../tests/helpers/mocks.ts";

const FAILURE_PROPERTY_NAMES = [
  PropErrorKind,
  PropErrorCategory,
  PropErrorFingerprint,
  PropHasSuggestion,
  PropSuggestionType,
  PropSuggestedCommand,
  PropWorkflow,
] as const;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function mockIdentityStitch(opts: { stitchedDistinctId?: string }) {
  return {
    layer: Layer.succeed(
      IdentityStitch,
      IdentityStitch.of({
        stitch: () => Effect.void,
        stitchedDistinctId: () => opts.stitchedDistinctId,
      }),
    ),
  };
}

function failingAnalytics(defect: unknown) {
  return Layer.succeed(
    Analytics,
    Analytics.of({
      capture: () => Effect.die(defect),
      identify: () => Effect.void,
      alias: () => Effect.void,
      groupIdentify: () => Effect.void,
    }),
  );
}

function interruptingAnalytics() {
  return Layer.succeed(
    Analytics,
    Analytics.of({
      capture: () => Effect.interrupt,
      identify: () => Effect.void,
      alias: () => Effect.void,
      groupIdentify: () => Effect.void,
    }),
  );
}

describe("withCommandTelemetry", () => {
  const commandSpanAttributes = (consent: "granted" | "denied") =>
    Effect.currentSpan.pipe(
      Effect.map((span) => Object.fromEntries(span.attributes)),
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          mockContextualAnalytics().layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          mockTelemetryRuntime({ consent, deviceId: "device-1", sessionId: "session-1" }),
        ),
      ),
    );

  it.live("records persistent identifiers on the command span when consent is granted", () =>
    Effect.gen(function* () {
      const attributes = yield* commandSpanAttributes("granted");

      expect(attributes).toMatchObject({
        device_id: "device-1",
        session_id: "session-1",
        is_first_run: false,
      });
      expect(typeof attributes["command_run_id"]).toBe("string");
    }),
  );

  it.live("keeps persistent identifiers off the command span without consent", () =>
    Effect.gen(function* () {
      const attributes = yield* commandSpanAttributes("denied");

      expect(attributes).not.toHaveProperty("device_id");
      expect(attributes).not.toHaveProperty("session_id");
      expect(attributes).not.toHaveProperty("is_first_run");
      expect(typeof attributes["command_run_id"]).toBe("string");
    }),
  );

  it.live("annotates the command span and emits cli_command_executed", () => {
    const analytics = mockContextualAnalytics();

    return Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      expect(span.name).toBe("command.backups.list");
      expect(span.attributes.get("command")).toBe("backups list");
      expect(typeof span.attributes.get("command_run_id")).toBe("string");
    }).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["backups", "list"]),
          }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          const event = analytics.captured[0];
          expect(event?.event).toBe("cli_command_executed");
          expect(event?.properties.command).toBe("backups list");
          expect(event?.properties.exit_code).toBe(0);
          expect(typeof event?.properties.duration_ms).toBe("number");
          expect(event?.properties.output_format).toBe("text");
          for (const property of FAILURE_PROPERTY_NAMES) {
            expect(event?.properties).not.toHaveProperty(property);
          }
          expect(event?.properties).not.toHaveProperty(PropStackBackend);
          expect(event?.properties).not.toHaveProperty(PropOrioleDb);
        }),
      ),
    );
  });

  it.live("keeps attributes recorded by a failing command on its event", () => {
    const analytics = mockContextualAnalytics();

    return recordCommandTelemetry({ [PropOrioleDb]: true }).pipe(
      Effect.andThen(Effect.fail(new DbDumpRunError({ message: "dump failed" }))),
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          stackBackendLayer("legacy"),
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump", "--local"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(Exit.isFailure(exit)).toBe(true);
          const properties = analytics.captured[0]?.properties;
          expect(properties?.exit_code).toBe(1);
          expect(properties?.[PropStackBackend]).toBe("legacy");
          expect(properties?.[PropOrioleDb]).toBe(true);
        }),
      ),
    );
  });

  describe("command attributes", () => {
    const capturedEvent = (body: Effect.Effect<unknown, CliConfigValueError | DbDumpRunError>) => {
      const analytics = mockContextualAnalytics();

      return body.pipe(
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["db", "dump", "--local"]) }),
            commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.exit,
        Effect.map((exit) => ({ exit, properties: analytics.captured[0]?.properties })),
      );
    };

    for (const [outcome, finish, success] of [
      ["success", Effect.void, true],
      ["failure", Effect.fail(new DbDumpRunError({ message: "dump failed" })), false],
      ["defect", Effect.die("write failed"), false],
      ["closed stdout", Effect.die(new StdoutClosedError()), false],
      ["interruption", Effect.interrupt, false],
    ] as const) {
      it.effect(`merges success-only attributes on Effect success: ${outcome}`, () =>
        Effect.gen(function* () {
          const { properties } = yield* capturedEvent(
            recordCommandTelemetry({ [PropOrioleDb]: true }, { when: "success" }).pipe(
              Effect.andThen(recordCommandTelemetry({ [PropOrioleDb]: false })),
              Effect.andThen(finish),
            ),
          );
          expect(properties?.[PropOrioleDb]).toBe(success);
          if (outcome === "closed stdout") expect(properties?.exit_code).toBe(0);
        }),
      );
    }

    it.live("emits the recorded config key on an invalid_config failure", () =>
      Effect.gen(function* () {
        const { exit, properties } = yield* capturedEvent(
          recordCommandTelemetry({ [PropConfigKey]: "db.port" }).pipe(
            Effect.andThen(
              Effect.fail(
                new CliConfigValueError({ path: "db.port", tier: "config", message: "invalid" }),
              ),
            ),
          ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        expect(properties).toMatchObject({
          exit_code: 1,
          error_category: "invalid_config",
          [PropConfigKey]: "db.port",
        });
      }),
    );

    it.live("omits a config key that a later config outcome cleared", () =>
      Effect.gen(function* () {
        const { properties } = yield* capturedEvent(
          recordCommandTelemetry({ [PropConfigKey]: "db.port" }).pipe(
            Effect.andThen(recordCommandTelemetry({ [PropConfigKey]: undefined })),
            Effect.andThen(
              Effect.fail(
                new CliConfigValueError({ path: "db.port", tier: "config", message: "invalid" }),
              ),
            ),
          ),
        );

        expect(properties).toMatchObject({ exit_code: 1, error_category: "invalid_config" });
        expect(properties).not.toHaveProperty(PropConfigKey);
      }),
    );

    it.live("omits the recorded config key from a failure in another category", () =>
      Effect.gen(function* () {
        const { properties } = yield* capturedEvent(
          recordCommandTelemetry({ [PropConfigKey]: "db.port", [PropOrioleDb]: true }).pipe(
            Effect.andThen(Effect.fail(new DbDumpRunError({ message: "dump failed" }))),
          ),
        );

        expect(properties).toMatchObject({
          exit_code: 1,
          error_category: "db_connection",
          [PropOrioleDb]: true,
        });
        expect(properties).not.toHaveProperty(PropConfigKey);
      }),
    );

    it.live("omits the recorded config key from a successful run", () =>
      Effect.gen(function* () {
        const { exit, properties } = yield* capturedEvent(
          recordCommandTelemetry({ [PropConfigKey]: "db.port", [PropOrioleDb]: true }),
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(properties).toMatchObject({ exit_code: 0, [PropOrioleDb]: true });
        expect(properties).not.toHaveProperty(PropConfigKey);
      }),
    );
  });

  it.live("reports machine output formats emitted through the text layer", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["backups", "list", "--output", "yaml"]),
          }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties.output_format).toBe("yaml");
        }),
      ),
    );
  });

  it.live("keeps the TS output format when --output pretty defers to it", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "backups",
              "list",
              "--output",
              "pretty",
              "--output-format",
              "json",
            ]),
          }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties.output_format).toBe("json");
        }),
      ),
    );
  });

  it.live("emits a single `flags` map (no `flags_used`/`flag_values`)", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { projectRef: Option.some("abcdefghijklmnopqrst") },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["secrets", "list", "--project-ref", "abcdefghijklmnopqrst"]),
          }),
          commandRuntimeLayer(["secrets", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ "project-ref": "<redacted>" });
          expect(event?.properties).not.toHaveProperty("flags_used");
          expect(event?.properties).not.toHaveProperty("flag_values");
        }),
      ),
    );
  });

  it.live("redacts unsafe string flag values", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { envFile: Option.some("/path/to/.env") },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["secrets", "set", "--env-file=/path/to/.env"]),
          }),
          commandRuntimeLayer(["secrets", "set"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ "env-file": "<redacted>" });
        }),
      ),
    );
  });

  it.live("redacts the --password credential (never safe-listed)", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { password: Option.some("super-secret") },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump", "--password", "super-secret"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ password: "<redacted>" });
        }),
      ),
    );
  });

  it.live("records a flag set via its shorthand under the canonical name", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: Option.some(["public"]) },
        config: { schema: Flag.String("schema").pipe(Flag.withAlias("s")) },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "lint", "-s", "public"]),
          }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ schema: "<redacted>" });
        }),
      ),
    );
  });

  it.live(
    "does not consume the next flag after a boolean alias that collides with a value alias",
    () => {
      const analytics = mockContextualAnalytics();
      const config = {
        follow: Flag.Boolean("follow").pipe(Flag.withAlias("f")),
        service: Flag.Literals("service", ["database"] as const),
      };

      return Effect.void.pipe(
        withCommandTelemetry({
          flags: { follow: true, service: "database" },
          config,
        }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({
              args: Effect.succeed(["fixture", "watch", "-f", "--service", "database"]),
            }),
            commandRuntimeLayer(["fixture", "watch"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            const event = analytics.captured[0];
            expect(event?.properties.flags).toEqual({ follow: true, service: "database" });
          }),
        ),
      );
    },
  );

  it.live("records shorthand names while redacting strings and preserving declared choices", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { dbPassword: Option.some("secret"), file: Option.some("out.sql"), mode: "local" },
        config: {
          mode: Flag.Literals("mode", ["local", "remote"] as const).pipe(Flag.withAlias("m")),
          dbPassword: Flag.String("password").pipe(Flag.withAlias("p"), Flag.optional),
          file: Flag.String("file").pipe(Flag.withAlias("f"), Flag.optional),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "dump", "-p", "secret", "-f", "out.sql", "-m", "local"]),
          }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({
            password: "<redacted>",
            file: "<redacted>",
            mode: "local",
          });
        }),
      ),
    );
  });

  it.live("records db query shorthand -f under its canonical name file", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { file: Option.some("query.sql") },
        config: { file: Flag.String("file").pipe(Flag.withAlias("f")) },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "query", "-f", "query.sql"]),
          }),
          commandRuntimeLayer(["db", "query"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ file: "<redacted>" });
        }),
      ),
    );
  });

  it.live("records declarative generate shorthands -s/-p under canonical names", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: ["public"], password: Option.some("secret") },
        config: {
          schema: Flag.String("schema").pipe(Flag.withAlias("s")),
          password: Flag.String("password").pipe(Flag.withAlias("p")),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "db",
              "schema",
              "declarative",
              "generate",
              "-s",
              "public",
              "-p",
              "secret",
            ]),
          }),
          commandRuntimeLayer(["db", "schema", "declarative", "generate"]).pipe(
            Layer.provide(Platform.cryptoLayer),
          ),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ schema: "<redacted>", password: "<redacted>" });
        }),
      ),
    );
  });

  it.live("records declarative sync shorthands -s/-f under canonical names", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: ["public"], file: Option.some("out.sql") },
        config: {
          schema: Flag.String("schema").pipe(Flag.withAlias("s")),
          file: Flag.String("file").pipe(Flag.withAlias("f")),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "db",
              "schema",
              "declarative",
              "sync",
              "-s",
              "public",
              "-f",
              "out.sql",
            ]),
          }),
          commandRuntimeLayer(["db", "schema", "declarative", "sync"]).pipe(
            Layer.provide(Platform.cryptoLayer),
          ),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ schema: "<redacted>", file: "<redacted>" });
        }),
      ),
    );
  });

  it.live("passes boolean flag values through verbatim", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: {
          enableDbSslEnforcement: true,
          disableDbSslEnforcement: false,
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "ssl-enforcement",
              "update",
              "--enable-db-ssl-enforcement",
              "--disable-db-ssl-enforcement",
            ]),
          }),
          commandRuntimeLayer(["ssl-enforcement", "update"]).pipe(
            Layer.provide(Platform.cryptoLayer),
          ),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({
            "disable-db-ssl-enforcement": false,
            "enable-db-ssl-enforcement": true,
          });
        }),
      ),
    );
  });

  describe("target flags", () => {
    const REF = "abcdefghijklmnopqrst";
    const DB_URL = "postgresql://postgres:secret@db.example.com:5432/postgres";

    const recordedFlags = (
      group: TargetGroup,
      args: ReadonlyArray<string>,
      options?: {
        readonly flags: Record<string, unknown>;
        readonly config?: Parameters<typeof withCommandTelemetry>[0]["config"];
      },
    ) => {
      const analytics = mockContextualAnalytics();
      return Effect.void.pipe(
        options === undefined ? withCommandTelemetry() : withCommandTelemetry(options),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Layer.succeed(TargetPolicy, { group, consent: "none" }),
            Stdio.layerTest({ args: Effect.succeed(["functions", "list", ...args]) }),
            commandRuntimeLayer(["functions", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.map(() => analytics.captured[0]?.properties.flags),
      );
    };

    describe.each(["hosted", "selectable"] as const)("on a %s command", (group) => {
      it.live.each([
        { name: "a bare --remote as true", args: ["--remote"], expected: { remote: true } },
        { name: "--remote=true as true", args: ["--remote=true"], expected: { remote: true } },
        {
          name: "a project ref in --remote verbatim",
          args: [`--remote=${REF}`],
          expected: { remote: REF },
        },
        {
          name: "a branch name in --remote as redacted",
          args: ["--remote=customer-acme"],
          expected: { remote: "<redacted>" },
        },
        {
          name: "a database URL in --remote as redacted",
          args: [`--remote=${DB_URL}`],
          expected: { remote: "<redacted>" },
        },
        {
          name: "--linked and --local as booleans",
          args: ["--linked", "--local=false"],
          expected: { linked: true, local: false },
        },
        {
          name: "a space-separated boolean literal after --linked",
          args: ["--linked", "false", "--local"],
          expected: { linked: false, local: true },
        },
        {
          name: "a ref-shaped --project-ref verbatim",
          args: ["--project-ref", REF],
          expected: { "project-ref": REF },
        },
        {
          name: "a ref-shaped --project-ref=<ref> verbatim",
          args: [`--project-ref=${REF}`],
          expected: { "project-ref": REF },
        },
        {
          name: "a branch-shaped --project-ref as redacted",
          args: ["--project-ref", "customer-acme"],
          expected: { "project-ref": "<redacted>" },
        },
        {
          name: "a ref-shaped --project-id verbatim",
          args: ["--project-id", REF],
          expected: { "project-id": REF },
        },
        {
          name: "--db-url as redacted",
          args: ["--db-url", DB_URL],
          expected: { "db-url": "<redacted>" },
        },
        {
          name: "--db-url=<url> as redacted",
          args: [`--db-url=${DB_URL}`],
          expected: { "db-url": "<redacted>" },
        },
      ] as const)("records $name from a leaf that lists no target flags", ({ args, expected }) =>
        Effect.gen(function* () {
          const recorded = yield* recordedFlags(group, args);
          expect(recorded).toEqual(expected);
          const recordedJson = yield* encodeJson(recorded);
          expect(recordedJson).not.toContain(DB_URL);
          expect(recordedJson).not.toContain("customer-acme");
        }),
      );

      it.live("records the target flags next to the command's own flags", () =>
        Effect.gen(function* () {
          const recorded = yield* recordedFlags(
            group,
            ["--remote", "--password", "s3cret", "--version", "20240101000000"],
            {
              flags: { password: Option.some("s3cret"), version: "20240101000000" },
              config: {
                password: Flag.String("password"),
                version: Flag.String("version").pipe(Flag.annotate(RecordTelemetryValue, true)),
              },
            },
          );
          expect(recorded).toEqual({
            remote: true,
            password: "<redacted>",
            version: "20240101000000",
          });
        }),
      );

      it.live("records a repeated target flag from its first occurrence", () =>
        Effect.gen(function* () {
          const recorded = yield* recordedFlags(group, [
            "--linked=false",
            "--linked",
            "--project-ref",
            "customer-acme",
            "--project-ref",
            REF,
          ]);
          expect(recorded).toEqual({ linked: false, "project-ref": "<redacted>" });
        }),
      );

      it.live("does not read an operand after -- as a target flag", () =>
        Effect.gen(function* () {
          const recorded = yield* recordedFlags(group, ["--", "--linked", `--remote=${REF}`]);
          expect(recorded).toBeUndefined();
        }),
      );
    });

    it.live.each(["account", "local-only"] as const)(
      "redacts a ref-shaped --project-ref on a %s command, where it is not a target",
      (group) =>
        Effect.gen(function* () {
          const recorded = yield* recordedFlags(group, ["--project-ref", REF], {
            flags: { projectRef: Option.some(REF) },
          });
          expect(recorded).toEqual({ "project-ref": "<redacted>" });
        }),
    );
  });

  it.live("passes Flag.Literals values through verbatim", () => {
    const analytics = mockContextualAnalytics();
    const config = {
      lang: Flag.Literals("lang", ["typescript", "go", "python"] as const),
    };

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { lang: "python" },
        config,
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["gen", "types", "--lang", "python"]) }),
          commandRuntimeLayer(["gen", "types"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ lang: "python" });
        }),
      ),
    );
  });

  it.live(
    "passes a Flag.withDefault-wrapped Flag.Literals value through verbatim (Map(Optional(Single)))",
    () => {
      const analytics = mockContextualAnalytics();
      // `.pipe(Flag.withDefault(...))` composes as `Map(Optional(Single))`.
      const config = {
        algorithm: Flag.Literals("algorithm", ["RS256", "ES256"] as const).pipe(
          Flag.withDefault("ES256" as const),
        ),
      };

      return Effect.void.pipe(
        withCommandTelemetry({
          flags: { algorithm: "RS256" },
          config,
        }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({
              args: Effect.succeed(["gen", "signing-key", "--algorithm", "RS256"]),
            }),
            commandRuntimeLayer(["gen", "signing-key"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            const event = analytics.captured[0];
            expect(event?.properties.flags).toEqual({ algorithm: "RS256" });
          }),
        ),
      );
    },
  );

  it.live("discloses a choice under its declared name when the handler key differs", () => {
    const analytics = mockContextualAnalytics();
    const config = {
      providerType: Flag.Literals("type", ["saml"] as const).pipe(Flag.withAlias("t")),
    };

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { providerType: "saml" },
        config,
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["sso", "add", "-t", "saml"]) }),
          commandRuntimeLayer(["sso", "add"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ type: "saml" });
        }),
      ),
    );
  });

  it.live("passes an Optional-wrapped Flag.Literals value through verbatim", () => {
    const analytics = mockContextualAnalytics();
    const config = {
      algorithm: Flag.Literals("algorithm", ["RS256", "ES256"] as const).pipe(Flag.optional),
    };

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { algorithm: Option.some("ES256") },
        config,
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["gen", "signing-key", "--algorithm", "ES256"]) }),
          commandRuntimeLayer(["gen", "signing-key"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ algorithm: "ES256" });
        }),
      ),
    );
  });

  it.live("still redacts non-choice string flags even when config is provided", () => {
    const analytics = mockContextualAnalytics();
    const config = {
      lang: Flag.Literals("lang", ["typescript", "go"] as const),
      schema: Flag.String("schema"),
    };

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { lang: "go", schema: "public" },
        config,
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["gen", "types", "--lang", "go", "--schema", "public"]),
          }),
          commandRuntimeLayer(["gen", "types"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ lang: "go", schema: "<redacted>" });
        }),
      ),
    );
  });

  it.live("omits the `flags` property when no flags changed", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toBeUndefined();
        }),
      ),
    );
  });

  it.live("records exit 0 when a closed stdout alone ended the command", () => {
    const analytics = mockContextualAnalytics();

    return withCommandTelemetry()(Effect.die(new StdoutClosedError())).pipe(
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties.exit_code).toBe(0);
          expect(analytics.captured[0]?.properties).not.toHaveProperty("error_kind");
        }),
      ),
      Effect.asVoid,
    );
  });

  it.live("adds sanitized metadata from the original typed failure", () => {
    const analytics = mockContextualAnalytics();
    const secret = "dump failed for postgres://customer.internal/private";

    return withCommandTelemetry()(Effect.fail(new DbDumpRunError({ message: secret }))).pipe(
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap(() =>
        Effect.gen(function* () {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "db_connection",
            error_fingerprint: "tag:DbDumpRunError",
            has_suggestion: true,
            suggestion_type: "update_config",
          });
          expect(analytics.captured[0]?.properties).not.toHaveProperty(PropSuggestedCommand);
          expect(analytics.captured[0]?.properties).not.toHaveProperty(PropWorkflow);
          expect(yield* encodeJson(analytics.captured[0])).not.toContain(secret);
        }),
      ),
      Effect.asVoid,
    );
  });

  describe("relay login arm", () => {
    const runAsAgent = (options: {
      readonly program: Effect.Effect<void, AccessTokenRequiredError | DbDumpRunError>;
      readonly agent: "yes" | "no";
      readonly armRead?: Effect.Effect<"relay">;
    }) => {
      const analytics = mockContextualAnalytics();
      const arm = Layer.succeed(RelayLoginArm, {
        read: ({ entryPoint }) =>
          options.armRead ??
          Effect.gen(function* () {
            const context = yield* CurrentAnalyticsContext;
            analytics.captured.push({
              event: "$feature_flag_called",
              properties: { ...context, entry_point: entryPoint },
            });
            return "relay" as const;
          }),
        reportSession: () => Effect.void,
      });
      return withCommandTelemetry()(options.program).pipe(
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            arm,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["projects", "list"]) }),
            commandRuntimeLayer(["projects", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
            Layer.succeed(AgentFlag, options.agent),
          ),
        ),
        Effect.exit,
        Effect.as(analytics.captured),
      );
    };
    const notLoggedIn = Effect.failSync(
      () => new AccessTokenRequiredError({ message: "no token" }),
    );

    it.live("reads the arm at an agent's not-logged-in error, before the command event", () =>
      Effect.gen(function* () {
        const captured = yield* runAsAgent({ program: notLoggedIn, agent: "yes" });
        expect(captured.map(({ event }) => event)).toEqual([
          "$feature_flag_called",
          "cli_command_executed",
        ]);
        expect(captured[0]?.properties).toMatchObject({
          entry_point: "hint",
          command: "projects list",
          command_run_id: captured[1]?.properties["command_run_id"],
        });
      }),
    );

    it.live("still sends the command event when the arm read dies", () =>
      Effect.gen(function* () {
        const captured = yield* runAsAgent({
          program: notLoggedIn,
          agent: "yes",
          armRead: Effect.die(new Error("flags exploded")),
        });
        expect(captured.map(({ event }) => event)).toEqual(["cli_command_executed"]);
        expect(captured[0]?.properties.exit_code).toBe(1);
      }),
    );

    it.live.each([
      { name: "a person's not-logged-in error", program: notLoggedIn, agent: "no" as const },
      {
        name: "an agent's other failure",
        program: Effect.fail(new DbDumpRunError({ message: "boom" })),
        agent: "yes" as const,
      },
      { name: "an agent's successful command", program: Effect.void, agent: "yes" as const },
    ])("does not read the arm on $name", ({ program, agent }) =>
      Effect.gen(function* () {
        const captured = yield* runAsAgent({ program, agent });
        expect(captured.map(({ event }) => event)).toEqual(["cli_command_executed"]);
      }),
    );
  });

  it.live("attributes a failure that names its project to that project group", () => {
    const analytics = mockContextualAnalytics();
    const failure = new DbConfigLoginRoleMissingPrivilegedRoleError({
      message: "missing role",
      suggestion: "use a password",
      projectRef: "abcdefghijklmnopqrst",
    });

    return Effect.fail(failure).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["migration", "list"]) }),
          commandRuntimeLayer(["migration", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            groups: { project: "abcdefghijklmnopqrst" },
            [PropErrorFingerprint]: "tag:DbConfigLoginRoleMissingPrivilegedRoleError",
          });
        }),
      ),
      Effect.asVoid,
    );
  });

  describe("a recorded target", () => {
    const target = { project: "abcdefghijklmnopqrst", organization: "orgidorgidorgidorgid" };
    const missingRole = (projectRef: string) =>
      Effect.fail(
        new DbConfigLoginRoleMissingPrivilegedRoleError({
          message: "missing role",
          suggestion: "use a password",
          projectRef,
        }),
      );

    it.live.each([
      { name: "becomes the groups of a success", program: Effect.void, groups: target },
      {
        name: "keeps its organization when the failure names the same project",
        program: missingRole(target.project),
        groups: target,
      },
      {
        name: "yields to a failure that names another project",
        program: missingRole("otherotherotherother"),
        groups: { project: "otherotherotherother" },
      },
    ])("$name", ({ program, groups }) => {
      const analytics = mockContextualAnalytics();
      return recordCommandTelemetry({ targetGroups: target }).pipe(
        Effect.andThen(program),
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["migration", "list"]) }),
            commandRuntimeLayer(["migration", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.exit,
        Effect.tap(() =>
          Effect.sync(() => {
            const properties = analytics.captured[0]?.properties;
            expect(properties?.["groups"]).toEqual(groups);
            expect(properties).not.toHaveProperty("targetGroups");
          }),
        ),
        Effect.asVoid,
      );
    });
  });

  it.live("preserves the command failure when telemetry capture defects", () => {
    const failure = new DbDumpRunError({ message: "command failure" });

    return Effect.fail(failure).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          failingAnalytics(new Error("telemetry defect")),
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBe(failure);
            expect(Cause.hasDies(exit.cause)).toBe(false);
          }
        }),
      ),
      Effect.asVoid,
    );
  });

  it.live("propagates fiber interruption from telemetry capture", () => {
    // A capture failure or defect is swallowed (best-effort telemetry), but an interruption
    // landing during the trailing capture must not be.
    return Effect.void.pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          interruptingAnalytics(),
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          }
        }),
      ),
      Effect.asVoid,
    );
  });

  it.live("classifies db lint machine-mode fail-on like its typed text-mode error", () => {
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();

    return Effect.gen(function* () {
      const pc = yield* ProcessControl;
      yield* pc.setExitCode(1);
    }).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "lint"]) }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "invalid_config",
            error_fingerprint: "tag:DbLintFailOnError",
            has_suggestion: false,
            suggestion_type: "none",
          });
        }),
      ),
    );
  });

  it.live("classifies a config validate run that reports problems as a config error", () => {
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();

    return Effect.gen(function* () {
      const pc = yield* ProcessControl;
      yield* pc.setExitCode(1);
    }).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["config", "validate"]) }),
          commandRuntimeLayer(["config", "validate"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "invalid_config",
            error_fingerprint: "tag:ConfigValidateProblemsError",
          });
        }),
      ),
    );
  });

  it.live("classifies db advisors machine-mode fail-on like its typed text-mode error", () => {
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();

    return Effect.gen(function* () {
      const pc = yield* ProcessControl;
      yield* pc.setExitCode(1);
    }).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "advisors"]) }),
          commandRuntimeLayer(["db", "advisors"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "invalid_config",
            error_fingerprint: "tag:DbAdvisorsFailOnError",
            has_suggestion: false,
            suggestion_type: "none",
          });
        }),
      ),
    );
  });

  it.live("classifies a command that sets its exit code outside the instrumentation", () => {
    // Instrumentation is the innermost wrapper here, so it still sees `db dump`'s typed failure
    // and must classify it rather than falling back to the process-controlled `unknown` bucket.
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();
    const failure = new DbDumpRunError({ message: "container exited 1" });

    return Effect.fail(failure).pipe(
      withCommandTelemetry(),
      Effect.catchTag("DbDumpRunError", () =>
        Effect.gen(function* () {
          const pc = yield* ProcessControl;
          yield* pc.setExitCode(1);
        }),
      ),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "db_connection",
            error_fingerprint: "tag:DbDumpRunError",
          });
        }),
      ),
      Effect.asVoid,
    );
  });

  it.effect("prefers an Effect failure to a recorded process-controlled failure", () => {
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();
    return Effect.gen(function* () {
      yield* recordCommandTelemetry({
        processControlledFailure: classifyCliErrorActionability(
          new ConfigValidateProblemsError({ message: "config problems" }),
        ),
      });
      yield* (yield* ProcessControl).setExitCode(1);
      return yield* new DbDumpRunError({ message: "container exited 1" });
    }).pipe(
      withCommandTelemetry(),
      Effect.exit,
      Effect.tap((exit) =>
        Effect.sync(() => {
          expect(Exit.isFailure(exit)).toBe(true);
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_fingerprint: "tag:DbDumpRunError",
            error_category: "db_connection",
          });
          expect(analytics.captured[0]?.properties).not.toHaveProperty("processControlledFailure");
        }),
      ),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "json" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "dump"]) }),
          commandRuntimeLayer(["db", "dump"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
    );
  });

  it.live("uses a static unknown fallback for other process-controlled failures", () => {
    const analytics = mockContextualAnalytics();
    const processControl = mockProcessControl();

    return Effect.gen(function* () {
      const pc = yield* ProcessControl;
      yield* pc.setExitCode(2);
    }).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          processControl.layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["unknown", "command"]) }),
          commandRuntimeLayer(["unknown", "command"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "unknown",
            error_category: "unknown",
            error_fingerprint: "error:ProcessControlledFailure",
            has_suggestion: false,
            suggestion_type: "none",
          });
        }),
      ),
    );
  });

  it.live(
    "records an opted-in --exit-code drift (exit 2) truthfully, without failure metadata",
    () => {
      const analytics = mockContextualAnalytics();
      const processControl = mockProcessControl();

      return Effect.gen(function* () {
        const pc = yield* ProcessControl;
        yield* pc.setExitCode(2);
      }).pipe(
        withCommandTelemetry({ exitCodeTwoIsResult: true }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            processControl.layer,
            mockOutput({ format: "json" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["backups", "list", "--exit-code"]) }),
            commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            expect(analytics.captured).toHaveLength(1);
            const event = analytics.captured[0];
            expect(event?.properties.exit_code).toBe(2);
            for (const property of FAILURE_PROPERTY_NAMES) {
              expect(event?.properties).not.toHaveProperty(property);
            }
          }),
        ),
      );
    },
  );

  it.live(
    "still collapses another command's process-controlled exit 2 to 1 (unknown classification)",
    () => {
      // Only commands that opt in with `exitCodeTwoIsResult` get the drift-signal exception —
      // any other command setting exit code 2 without failing the Effect keeps today's
      // behavior: collapse to 1 and fall back to the unknown classification.
      const analytics = mockContextualAnalytics();
      const processControl = mockProcessControl();

      return Effect.gen(function* () {
        const pc = yield* ProcessControl;
        yield* pc.setExitCode(2);
      }).pipe(
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            processControl.layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
            commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            expect(analytics.captured[0]?.properties).toMatchObject({
              exit_code: 1,
              error_kind: "unknown",
              error_category: "unknown",
              error_fingerprint: "error:ProcessControlledFailure",
              has_suggestion: false,
              suggestion_type: "none",
            });
          }),
        ),
      );
    },
  );

  it.live("classifies a config diff load failure normally (exit 1, cause-derived metadata)", () => {
    // Must not be swept into the drift-signal exception above — this still fails the Effect.
    const analytics = mockContextualAnalytics();
    const failure = new ConfigDiffLoadConfigError({ message: "invalid config" });

    return Effect.fail(failure).pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["config", "diff"]) }),
          commandRuntimeLayer(["config", "diff"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.exit,
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties).toMatchObject({
            exit_code: 1,
            error_kind: "user_actionable",
            error_category: "invalid_config",
            error_fingerprint: "tag:ConfigDiffLoadConfigError",
            has_suggestion: true,
            suggestion_type: "update_config",
          });
        }),
      ),
      Effect.asVoid,
    );
  });

  describe("plan-gated denials", () => {
    const gatedFailure = new BranchesCreateUnexpectedStatusError({
      status: 402,
      body: "{}",
      message: "unexpected create branch status 402",
      entitlement: {
        feature: "branching_limit",
        upgrade_url: "https://supabase.com/dashboard/org/env-org/billing",
      },
    });
    const runGated = (failure = gatedFailure, targetGroups?: TargetGroups) => {
      const analytics = mockContextualAnalytics();
      return recordCommandTelemetry(targetGroups === undefined ? {} : { targetGroups }).pipe(
        Effect.andThen(Effect.fail(failure)),
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "json" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["branches", "create"]) }),
            commandRuntimeLayer(["branches", "create"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.exit,
        Effect.map(() => analytics.captured),
      );
    };

    it.live("fires cli_upgrade_suggested once, before cli_command_executed", () =>
      runGated().pipe(
        Effect.tap((captured) =>
          Effect.sync(() => {
            expect(captured.map((event) => event.event)).toEqual([
              "cli_upgrade_suggested",
              "cli_command_executed",
            ]);
            expect(captured[0]?.properties).toMatchObject({
              feature_key: "branching_limit",
              org_slug: "env-org",
              fix_kind: "plan",
            });
            expect(captured[1]?.properties).toMatchObject({
              exit_code: 1,
              error_category: "plan_limit",
            });
          }),
        ),
      ),
    );

    it.live("tags both events with the recorded target when the upgrade URL names no project", () =>
      runGated(gatedFailure, { project: "abcdefghijklmnopqrst" }).pipe(
        Effect.tap((captured) =>
          Effect.sync(() => {
            expect(captured.map((event) => event.properties?.["groups"])).toEqual([
              { project: "abcdefghijklmnopqrst" },
              { project: "abcdefghijklmnopqrst" },
            ]);
          }),
        ),
      ),
    );

    it.live("records an add-on denial as an add-on fix on the project its upgrade URL names", () =>
      runGated(
        new BranchesCreateUnexpectedStatusError({
          status: 400,
          body: "{}",
          message: "unexpected create branch status 400",
          entitlement: {
            feature: "custom_domain",
            upgrade_url:
              "https://supabase.com/dashboard/project/abcdefghijklmnopqrst/settings/addons?panel=customDomain",
          },
        }),
      ).pipe(
        Effect.tap((captured) =>
          Effect.sync(() => {
            expect(captured[0]?.properties).toMatchObject({
              feature_key: "custom_domain",
              org_slug: "",
              fix_kind: "addon",
              groups: { project: "abcdefghijklmnopqrst" },
            });
            expect(
              captured.find((event) => event.event === "cli_command_executed")?.properties,
            ).toMatchObject({ groups: { project: "abcdefghijklmnopqrst" } });
          }),
        ),
      ),
    );

    it.live("reads the org slug from the first org route in the upgrade URL's path", () =>
      runGated(
        new BranchesCreateUnexpectedStatusError({
          status: 402,
          body: "{}",
          message: "unexpected create branch status 402",
          entitlement: {
            feature: "branching_limit",
            upgrade_url: "https://supabase.com/dashboard/org/org/billing",
          },
        }),
      ).pipe(
        Effect.tap((captured) =>
          Effect.sync(() => {
            expect(captured[0]?.properties).toMatchObject({
              org_slug: "org",
              fix_kind: "plan",
            });
          }),
        ),
      ),
    );

    it.live("reads no org slug from an org route in the upgrade URL's query", () =>
      runGated(
        new BranchesCreateUnexpectedStatusError({
          status: 400,
          body: "{}",
          message: "unexpected create branch status 400",
          entitlement: {
            feature: "custom_domain",
            upgrade_url:
              "https://supabase.com/dashboard/project/abcdefghijklmnopqrst/settings/addons?returnTo=/dashboard/org/env-org/billing",
          },
        }),
      ).pipe(
        Effect.tap((captured) =>
          Effect.sync(() => {
            expect(captured[0]?.properties).toMatchObject({
              org_slug: "",
              fix_kind: "addon",
            });
          }),
        ),
      ),
    );
  });

  it.live("skips analytics capture when analytics are disabled", () => {
    const analytics = mockContextualAnalytics();

    return Effect.succeed("ok").pipe(
      withCommandTelemetry({ analytics: false }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["telemetry", "enable"]) }),
          commandRuntimeLayer(["telemetry", "enable"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toEqual([]);
        }),
      ),
    );
  });

  it.live.each([
    { analytics: false, expected: 0 },
    { analytics: undefined, expected: 1 },
  ])(
    "records a failure before the handler only when analytics are on ($analytics)",
    ({ analytics: enabled, expected }) => {
      const analytics = mockContextualAnalytics();

      return recordFailureBeforeHandler(Cause.fail(new Error("layer failed")), {
        analytics: enabled,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["projects", "list"]) }),
            commandRuntimeLayer(["projects", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            expect(analytics.captured).toHaveLength(expected);
          }),
        ),
      );
    },
  );

  it.live("sorts flag names alphabetically", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: {
          projectRef: Option.some("abcdefghijklmnopqrst"),
          timestamp: Option.some(1707407047),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "backups",
              "restore",
              "--timestamp=1707407047",
              "--project-ref",
              "abcdefghijklmnopqrst",
            ]),
          }),
          commandRuntimeLayer(["backups", "restore"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          const flags = event?.properties.flags as Record<string, unknown>;
          expect(Object.keys(flags)).toEqual(["project-ref", "timestamp"]);
        }),
      ),
    );
  });

  it.live("rejects an -o value outside the command's enum, before running it", () => {
    const analytics = mockContextualAnalytics();

    return Effect.succeed("must not run").pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockOutput({ format: "text" }).layer,
          mockProcessControl().layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list", "-o", "table"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          // `table` is valid on the shared global union but not for a resource command.
          Layer.succeed(OutputFlag, Option.some("table" as const)),
        ),
      ),
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => {
          expect(error).toBeInstanceOf(InvalidOutputFormatError);
          expect(error.message).toBe(
            'invalid argument "table" for "-o, --output" flag: must be one of [ env | pretty | json | toml | yaml ]',
          );
          expect(analytics.captured).toEqual([]);
        }),
      ),
    );
  });

  it.live("accepts a command-specific -o value declared via legacy output policy", () => {
    const analytics = mockContextualAnalytics();

    return Effect.succeed("ok").pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provideService(OutputFlagPolicy, { accepts: QUERY_OUTPUT_FORMATS }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockOutput({ format: "text" }).layer,
          mockProcessControl().layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "query", "-o", "csv"]) }),
          commandRuntimeLayer(["db", "query"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(OutputFlag, Option.some("csv" as const)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties.exit_code).toBe(0);
        }),
      ),
    );
  });

  it.live("attributes cli_command_executed to the stitched gotrue id", () => {
    const analytics = mockContextualAnalytics();
    const stitch = mockIdentityStitch({ stitchedDistinctId: "gotrue-user-123" });

    return Effect.void.pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["link"]) }),
          commandRuntimeLayer(["link"]).pipe(Layer.provide(Platform.cryptoLayer)),
          stitch.layer,
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties.distinct_id).toBe("gotrue-user-123");
        }),
      ),
    );
  });

  it.live("rejects a resource-only -o value for db query's narrower enum", () => {
    const analytics = mockContextualAnalytics();

    return Effect.succeed("must not run").pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provideService(OutputFlagPolicy, { accepts: QUERY_OUTPUT_FORMATS }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockOutput({ format: "text" }).layer,
          mockProcessControl().layer,
          Stdio.layerTest({ args: Effect.succeed(["db", "query", "-o", "yaml"]) }),
          commandRuntimeLayer(["db", "query"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(OutputFlag, Option.some("yaml" as const)),
        ),
      ),
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => {
          expect(error.message).toBe(
            'invalid argument "yaml" for "-o, --output" flag: must be one of [ json | table | csv ]',
          );
          expect(analytics.captured).toEqual([]);
        }),
      ),
    );
  });

  it.live("does not set distinct_id when no stitch occurred", () => {
    const analytics = mockContextualAnalytics();
    const stitch = mockIdentityStitch({ stitchedDistinctId: undefined });

    return Effect.void.pipe(
      withCommandTelemetry(),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["link"]) }),
          commandRuntimeLayer(["link"]).pipe(Layer.provide(Platform.cryptoLayer)),
          stitch.layer,
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.properties.distinct_id).toBeUndefined();
        }),
      ),
    );
  });

  it.live(
    "does not require IdentityStitch — capture fires and distinct_id is absent when service is not provided",
    () => {
      const analytics = mockContextualAnalytics();

      return Effect.void.pipe(
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(["backups", "list"]) }),
            commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            expect(analytics.captured).toHaveLength(1);
            expect(analytics.captured[0]?.properties.distinct_id).toBeUndefined();
          }),
        ),
      );
    },
  );

  it.live("does not record a flag token that was consumed as another flag's value", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: Option.some(["--linked"]) },
        config: { schema: Flag.String("schema").pipe(Flag.withAlias("s")) },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "lint", "--schema", "--linked"]),
          }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const flags = analytics.captured[0]?.properties.flags as Record<string, unknown>;
          expect(flags).toEqual({ schema: "<redacted>" });
          expect(Object.keys(flags)).not.toContain("linked");
        }),
      ),
    );
  });

  it.live("records both flags when the value is attached via = (--schema=public --linked)", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: ["public"], linked: true },
        config: {
          schema: Flag.String("schema").pipe(Flag.withAlias("s"), Flag.atLeast(0)),
          linked: Flag.Boolean("linked"),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "lint", "--schema=public", "--linked"]),
          }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties.flags).toEqual({
            linked: true,
            schema: "<redacted>",
          });
        }),
      ),
    );
  });

  it.live("skips value token for bare short value-consuming flag (-s public --linked)", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { schema: ["public"], linked: true },
        config: {
          schema: Flag.String("schema").pipe(Flag.withAlias("s"), Flag.atLeast(0)),
          linked: Flag.Boolean("linked"),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "lint", "-s", "public", "--linked"]),
          }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(analytics.captured[0]?.properties.flags).toEqual({
            linked: true,
            schema: "<redacted>",
          });
        }),
      ),
    );
  });

  it.live("skips value token after bare --db-url and records only db-url", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { dbUrl: Option.some("x"), local: true },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["db", "lint", "--db-url", "x", "--local"]),
          }),
          commandRuntimeLayer(["db", "lint"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const flags = analytics.captured[0]?.properties.flags as Record<string, unknown>;
          expect(Object.keys(flags).sort()).toEqual(["db-url", "local"]);
          expect(Object.keys(flags)).not.toContain("x");
        }),
      ),
    );
  });

  it.live("records a changed global boolean flag's real value (e.g. --debug)", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list", "--debug"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(DebugFlag, true),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ debug: true });
        }),
      ),
    );
  });

  it.live("merges a changed global flag alongside the command's own local flags", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({
        flags: { projectRef: Option.some("abcdefghijklmnopqrst") },
      }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "secrets",
              "list",
              "--project-ref",
              "abcdefghijklmnopqrst",
              "--debug",
            ]),
          }),
          commandRuntimeLayer(["secrets", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(DebugFlag, true),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({
            "project-ref": "<redacted>",
            debug: true,
          });
        }),
      ),
    );
  });

  it.live(
    "still redacts a changed global string flag like --workdir (it is never marked telemetry-safe)",
    () => {
      const analytics = mockContextualAnalytics();

      return Effect.void.pipe(
        withCommandTelemetry({ flags: {} }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({
              args: Effect.succeed(["backups", "list", "--workdir", "/tmp/project"]),
            }),
            commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
            Layer.succeed(WorkdirFlag, Option.some("/tmp/project")),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            const event = analytics.captured[0];
            expect(event?.properties.flags).toEqual({ workdir: "<redacted>" });
          }),
        ),
      );
    },
  );

  it.live("passes a changed global choice flag like --dns-resolver through verbatim", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["backups", "list", "--dns-resolver", "https"]),
          }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(DnsResolverFlag, "https" as const),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ "dns-resolver": "https" });
        }),
      ),
    );
  });

  it.live("passes a changed global choice flag like --agent through verbatim", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["backups", "list", "--agent", "yes"]),
          }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(AgentFlag, "yes" as const),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ agent: "yes" });
        }),
      ),
    );
  });

  it.live(
    "still redacts a global choice flag shadowed by a command's own differently-typed local flag (db diff's local string --output)",
    () => {
      const analytics = mockContextualAnalytics();

      return Effect.void.pipe(
        withCommandTelemetry({
          flags: { outputPath: "diff.sql" },
          config: { outputPath: Flag.String("output").pipe(Flag.withAlias("o")) },
        }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({
              args: Effect.succeed(["db", "diff", "-o", "diff.sql"]),
            }),
            commandRuntimeLayer(["db", "diff"]).pipe(Layer.provide(Platform.cryptoLayer)),
            Layer.succeed(OutputFlag, Option.some("json" as const)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            const event = analytics.captured[0];
            expect(event?.properties.flags).toEqual({ output: "<redacted>" });
          }),
        ),
      );
    },
  );

  it.live("falls back to redacted when a changed global flag's service isn't wired", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list", "--debug"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ debug: "<redacted>" });
        }),
      ),
    );
  });

  it.live("stops recording flags at the -- end-of-options sentinel", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({
            args: Effect.succeed(["test", "db", "--", "--linked"]),
          }),
          commandRuntimeLayer(["test", "db"]).pipe(Layer.provide(Platform.cryptoLayer)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const flags = analytics.captured[0]?.properties.flags;
          expect(flags).toBeUndefined();
        }),
      ),
    );
  });

  it.live("resolves a global flag's shorthand (-o) through the global fallback", () => {
    const analytics = mockContextualAnalytics();

    return Effect.void.pipe(
      withCommandTelemetry({ flags: {} }),
      Effect.provide(
        Layer.mergeAll(
          analytics.layer,
          mockProcessControl().layer,
          mockOutput({ format: "text" }).layer,
          Stdio.layerTest({ args: Effect.succeed(["backups", "list", "-o", "json"]) }),
          commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
          Layer.succeed(OutputFlag, Option.some("json" as const)),
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          const event = analytics.captured[0];
          expect(event?.properties.flags).toEqual({ output: "json" });
        }),
      ),
    );
  });

  it.live(
    "does not fabricate a global flag from a local flag's value token (secrets set --env-file --debug)",
    () => {
      // `--env-file` is a value-consuming local string flag, so in bare space-separated form the
      // next token is its value regardless of shape. Without `env-file` registered in
      // `VALUE_CONSUMING_LONG_FLAGS`, `extractChangedFlagNames` would wrongly treat the trailing
      // `--debug` as a separate flag and the global-flag fallback would fabricate a value for it.
      const analytics = mockContextualAnalytics();

      return Effect.void.pipe(
        withCommandTelemetry({
          flags: { envFile: Option.some("--debug") },
        }),
        Effect.provide(
          Layer.mergeAll(
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({
              args: Effect.succeed(["secrets", "set", "--env-file", "--debug"]),
            }),
            commandRuntimeLayer(["secrets", "set"]).pipe(Layer.provide(Platform.cryptoLayer)),
          ),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            const event = analytics.captured[0];
            expect(event?.properties.flags).toEqual({ "env-file": "<redacted>" });
          }),
        ),
      );
    },
  );

  describe("removed --create-ticket global flag", () => {
    const runWith = (args: ReadonlyArray<string>, telemetryState = mockTelemetryStateTracked()) => {
      const analytics = mockContextualAnalytics();
      let ran = false;
      const run = Effect.sync(() => {
        ran = true;
      }).pipe(
        withCommandTelemetry(),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(CreateTicketFlag, true),
            analytics.layer,
            mockProcessControl().layer,
            mockOutput({ format: "text" }).layer,
            Stdio.layerTest({ args: Effect.succeed(args) }),
            commandRuntimeLayer(["backups", "list"]).pipe(Layer.provide(Platform.cryptoLayer)),
            telemetryState.layer,
          ),
        ),
        Effect.exit,
      );
      return { run, analytics, telemetryState, didRun: () => ran };
    };

    for (const flag of ["--create-ticket", "--create-ticket=false"]) {
      it.live(`fails with the removal error and records the event for ${flag}`, () => {
        const { run, analytics, telemetryState, didRun } = runWith(["backups", "list", flag]);

        return Effect.gen(function* () {
          const exit = yield* run;

          expect(Exit.isFailure(exit)).toBe(true);
          if (!Exit.isFailure(exit)) return;
          const error = Cause.squash(exit.cause);
          expect(error).toBeInstanceOf(RemovedSurfaceError);
          if (!(error instanceof RemovedSurfaceError)) return;
          expect(error.kind).toBe("flag");
          expect(error.message).toBe("--create-ticket was removed.");
          expect(error.suggestion).toBe("Report CLI problems with `supabase issue bug`.");
          expect(didRun()).toBe(false);
          expect(telemetryState.flushCount).toBe(1);
          expect(analytics.captured).toHaveLength(1);
          expect(analytics.captured[0]?.event).toBe("cli_command_executed");
          expect(analytics.captured[0]?.properties).toMatchObject({
            command: "backups list",
            exit_code: 1,
            error_fingerprint: "tag:RemovedSurfaceError:removed_flag",
            flags: { "create-ticket": true },
          });
        });
      });
    }

    it.live("ignores --create-ticket after the -- operand terminator", () => {
      const { run, analytics, didRun } = runWith(["backups", "list", "--", "--create-ticket"]);

      return Effect.gen(function* () {
        const exit = yield* run;

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(didRun()).toBe(true);
        expect(analytics.captured[0]?.properties.exit_code).toBe(0);
      });
    });
  });
});
