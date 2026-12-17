import * as Platform from "../../../../shared/runtime/platform.ts";
import { expect, it } from "@effect/vitest";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
  Sink,
  Stdio,
  Stream,
} from "effect";
import {
  type Observation,
  type ServiceCreation,
  type StackCredentials,
} from "@supabase/stack/effect";

import { cliConfigValuesTestLayer } from "../../../../../tests/helpers/config-values-layer.ts";
import {
  mockCommandSettings,
  mockTelemetryStateTracked,
} from "../../../../../tests/helpers/command-mocks.ts";
import { mockOutput, mockProcessControl } from "../../../../../tests/helpers/mocks.ts";
import { selection } from "../../../../../tests/helpers/pins.ts";
import { unusedGateway } from "../../../../../tests/helpers/unused-stack.ts";
import { StackApi, StackTargetResolver } from "../../../../command-internal/stack-target.ts";
import { OutputFlag } from "../../../../command-internal/global-flags.ts";
import { writeProjectLink } from "../../../../shared/config/project-link.ts";
import { projectStateModeLayer } from "../../../../shared/config/project-state-mode.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { machineErrorContextLayer } from "../../../../shared/output/machine-error-context.layer.ts";
import { jsonOutputLayer, streamJsonOutputLayer } from "../../../../shared/output/output.layer.ts";
import { runtimeInfoLayer } from "../../../../shared/runtime/runtime-info.layer.ts";
import type { StackStatusFlags } from "./status.command.ts";
import { StackCommandStatusError } from "./status.errors.ts";
import { stackStatus } from "./status.handler.ts";
import { stackModeStatus } from "./stack-mode-status.handler.ts";

const stackId = "a".repeat(64);
const jwtSecret = "status-test-jwt-secret-with-at-least-32-chars";
const linkedRef = "plainprojectrefzzzzz";
const credentials: StackCredentials = {
  jwtSecret,
  postgresRootKey: "status-test-postgres-root-key",
  databasePassword: "postgres",
  publishableKey: "saved-publishable-key",
  secretKey: "saved-secret-key",
  anonKey: "saved-anon-token",
  serviceRoleKey: "saved-service-token",
  jwks: '{"keys":[]}',
  gotrueJwtKeys: "[]",
  remoteJwks: "[]",
  anonKeyIsOverride: false,
  serviceRoleKeyIsOverride: false,
};
const database: ServiceCreation = {
  service: "database",
  pin: selection.database,
  config: {
    databasePassword: Redacted.make("postgres"),
    jwtSecret: Redacted.make(jwtSecret),
    jwtExpiry: 3600,
  },
  endpoints: { sql: { port: 54322 } },
};
const observation: Observation = {
  id: "database-id",
  endpoints: [{ name: "sql", protocol: "tcp", host: "127.0.0.1", port: 54322 }],
  config: database,
  lifecycle: "running",
  health: "healthy",
  error: undefined,
  exit: undefined,
  currentOperation: undefined,
  wakeEnabled: false,
};

type OpenedStack = Effect.Success<ReturnType<(typeof StackApi.Service)["open"]>>;

const databaseInstance: Effect.Success<OpenedStack["services"]["list"]>[number] = {
  id: "database-id",
  service: "database",
  start: Effect.die("unused"),
  ready: Effect.die("unused"),
  stop: Effect.die("unused"),
  restart: () => Effect.die("unused"),
  destroy: Effect.die("unused"),
  prepare: Effect.die("unused"),
  status: Effect.succeed(observation),
  followStatus: Stream.empty,
  readLogs: () => Stream.empty,
  credentials: () => Effect.succeed({}),
  saveSnapshot: () => Effect.die("unused"),
  restoreSnapshot: () => Effect.die("unused"),
  resetData: Effect.die("unused"),
};

const stack: OpenedStack = {
  id: stackId,
  services: {
    create: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    list: Effect.succeed([databaseInstance]),
  },
  listenAddress: { get: Effect.succeed("127.0.0.1" as const) },
  apiTls: { get: Effect.undefined },
  credentials: { get: Effect.succeed(credentials) },
  composition: {
    plan: () => Effect.succeed([]),
    supabase: () => Effect.die("unused"),
    configure: () => Effect.die("unused"),
    describe: Effect.succeed({
      members: [{ id: "database-id", activation: "eager" as const }],
      dependencies: [],
    }),
    start: Effect.die("unused"),
    stop: Effect.die("unused"),
    restart: Effect.die("unused"),
  },
  startupEndpointChanges: Effect.die("unused"),
  stop: Effect.die("unused"),
  destroy: Effect.die("unused"),
  gateway: unusedGateway,
  commands: { run: () => Effect.die("unused") },
};

const flags = (input?: Partial<StackStatusFlags>): StackStatusFlags => ({
  stack: Option.none(),
  env: false,
  overrideName: [],
  ...input,
});

const LinkedProjectPayload = Schema.Struct({
  linked_project: Schema.NullOr(Schema.Struct({ project_ref: Schema.String })),
  identity: Schema.Struct({ name: Schema.String }),
});

const capturingStdio = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sinkInto = (chunks: string[]) =>
    Sink.forEach((item: string | Uint8Array) =>
      Effect.sync(() => {
        chunks.push(typeof item === "string" ? item : new TextDecoder().decode(item));
      }),
    );
  const layer = Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stdout: () => sinkInto(stdout),
      stderr: () => sinkInto(stderr),
    }),
  );
  return { layer, stdout, stderr };
};

const MachineEnvelope = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const setup = (options: {
  readonly format?: "text" | "json" | "stream-json";
  readonly linked?: boolean;
  readonly missingStack?: boolean;
  readonly machineOutput?: boolean;
  readonly legacyOutputFlag?: boolean;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "status-stack-" });
    if (options.linked) {
      yield* writeProjectLink(root, {
        project: {
          ref: linkedRef,
          name: "My Project",
          organization_id: "org_1",
          organization_slug: "acme",
        },
        active_branch: { ref: linkedRef },
        fetchedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    const format = options.format ?? "text";
    const out = mockOutput({ format });
    const stdio = capturingStdio();
    const processControl = mockProcessControl();
    const outputLayers =
      options.machineOutput && format !== "text"
        ? [
            (format === "json" ? jsonOutputLayer : streamJsonOutputLayer).pipe(
              Layer.provide(stdio.layer),
            ),
            machineErrorContextLayer,
            processControl.layer,
          ]
        : [out.layer];
    const layer = Layer.mergeAll(
      Layer.succeed(StackApi, {
        create: () => Effect.die("create must not run"),
        open: () => Effect.succeed(stack),
        discover: () => Effect.succeed([]),
        find: () => Effect.die("find must not run"),
        findDeleted: () => Effect.die("findDeleted must not run"),
      }),
      Layer.succeed(StackTargetResolver, {
        resolve: (target) =>
          Effect.succeed(
            options.missingStack
              ? {
                  projectRoot: target.projectRoot,
                  name: "status-stack",
                  runtime: "native" as const,
                  hostRunning: false,
                }
              : {
                  projectRoot: target.projectRoot,
                  id: stackId,
                  runtime: "native" as const,
                  definition: {
                    id: stackId,
                    identity: {
                      projectRoot: root,
                      branchContext: "main",
                      stackName: "status-stack",
                    },
                    runtime: "native" as const,
                    instances: [{ id: "database-id", creation: database }],
                    composition: { members: [], dependencies: [] },
                    lifetime: "detached" as const,
                  },
                  hostRunning: true,
                },
          ),
      }),
      ...outputLayers,
      Layer.succeed(
        OutputFlag,
        options.legacyOutputFlag ? Option.some("env" as const) : Option.none(),
      ),
      mockTelemetryStateTracked().layer,
      mockCommandSettings({ workdir: root, supabaseHome: root, projectId: Option.none() }),
      projectStateModeLayer("stack"),
      cliConfigValuesTestLayer,
      Platform.layer,
      Platform.cryptoLayer,
      runtimeInfoLayer,
    );
    return { out, layer, stdio, processControl };
  }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));

it.effect("text mode prints the linked block before the stack output", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ linked: true });
    yield* stackModeStatus(flags()).pipe(Effect.provide(layer));
    expect(out.stdoutText).toMatch(
      new RegExp(
        `^Linked Project:\\n {2}Org: acme \\(org_1\\)\\n {2}Project: My Project \\(${linkedRef}\\)\\nStack status-stack`,
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("text mode prints Not linked. before the stack output when unlinked", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({});
    yield* stackModeStatus(flags()).pipe(Effect.provide(layer));
    expect(out.stdoutText).toMatch(/^Not linked\.\nStack status-stack/);
  }).pipe(Effect.scoped),
);

it.effect("json mode adds linked_project to the stack status payload", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ format: "json", linked: true });
    yield* stackModeStatus(flags()).pipe(Effect.provide(layer));
    const payload = yield* Schema.decodeUnknownEffect(LinkedProjectPayload)(
      out.messages.find((message) => message.type === "success")?.data,
    );
    expect(payload.linked_project).toEqual({ project_ref: linkedRef });
    expect(payload.identity.name).toBe("status-stack");
  }).pipe(Effect.scoped),
);

it.effect("json mode reports linked_project as null when unlinked", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ format: "json" });
    yield* stackModeStatus(flags()).pipe(Effect.provide(layer));
    const payload = yield* Schema.decodeUnknownEffect(LinkedProjectPayload)(
      out.messages.find((message) => message.type === "success")?.data,
    );
    expect(payload.linked_project).toBeNull();
  }).pipe(Effect.scoped),
);

it.effect("--env output matches stack status --env and carries no linked state", () =>
  Effect.gen(function* () {
    const linked = yield* setup({ linked: true });
    yield* stackModeStatus(flags({ env: true })).pipe(Effect.provide(linked.layer));
    const baseline = yield* setup({ linked: true });
    yield* stackStatus(flags({ env: true })).pipe(Effect.provide(baseline.layer));
    expect(linked.out.stdoutText).toContain("DB_URL=");
    expect(linked.out.stdoutText).toBe(baseline.out.stdoutText);
  }).pipe(Effect.scoped),
);

it.effect("text mode prints the linked block even when no stack exists", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ linked: true, missingStack: true });
    const exit = yield* Effect.exit(stackModeStatus(flags()).pipe(Effect.provide(layer)));
    expect(out.stdoutText).toMatch(/^Linked Project:\n/);
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(StackCommandStatusError);
    expect(error).toMatchObject({ reason: "not-found" });
  }).pipe(Effect.scoped),
);

it.effect.each(["json", "stream-json"] as const)(
  "%s failure output carries linked_project when no stack exists",
  (format) =>
    Effect.gen(function* () {
      const { layer, stdio } = yield* setup({
        format,
        linked: true,
        missingStack: true,
        machineOutput: true,
      });
      yield* stackModeStatus(flags()).pipe(withJsonErrorHandling, Effect.provide(layer));
      expect(stdio.stdout).toHaveLength(1);
      const envelope = yield* Schema.decodeEffect(MachineEnvelope)(stdio.stdout[0] ?? "");
      expect(envelope.error).toMatchObject({ code: "ExperimentalStackStatusError" });
      expect(envelope.linked_project).toEqual({
        project_ref: linkedRef,
        project_name: "My Project",
        org_slug: "acme",
        org_id: "org_1",
      });
    }).pipe(Effect.scoped),
);

it.effect("rejects the legacy -o flag before printing anything", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ linked: true, legacyOutputFlag: true });
    const exit = yield* Effect.exit(stackModeStatus(flags()).pipe(Effect.provide(layer)));
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      reason: "flags",
    });
    expect(out.stdoutText).toBe("");
  }).pipe(Effect.scoped),
);

it.effect("rejects --override-name without --env before printing anything", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ linked: true });
    const exit = yield* Effect.exit(
      stackModeStatus(flags({ overrideName: ["API_URL=X"] })).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
      reason: "flags",
    });
    expect(out.stdoutText).toBe("");
  }).pipe(Effect.scoped),
);

it.effect("stack status json omits linked_project", () =>
  Effect.gen(function* () {
    const { out, layer } = yield* setup({ format: "json", linked: true });
    yield* stackStatus(flags()).pipe(Effect.provide(layer));
    expect(out.messages.find((message) => message.type === "success")?.data).not.toHaveProperty(
      "linked_project",
    );
  }).pipe(Effect.scoped),
);
