import { generateKeyPairSync } from "node:crypto";

import type { V1ListAllBranchesOutput } from "@supabase/api/effect";
import * as Platform from "../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Schema,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequestModule from "effect/http/HttpClientRequest";

import { cliConfigValuesTestLayer } from "../../../tests/helpers/config-values-layer.ts";
import { mockOutput, mockProcessControl } from "../../../tests/helpers/mocks.ts";
import {
  legacyStateAccesses,
  recordingFileSystem,
  seedLegacyStateDecoys,
} from "../../../tests/helpers/legacy-state-guard.ts";
import {
  statusCodeFailure,
  transportFailure,
  mockCommandSettings,
  mockCommandPlatformApi,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEnvVar,
} from "../../../tests/helpers/command-mocks.ts";
import {
  EXEC_FAILED_STATE,
  PROBE_TIMEOUT_OUTPUT,
  inspectedState,
} from "../../../tests/helpers/docker-health.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import type { CommandPlatformApiFactoryError } from "../../auth/command-platform-api-factory.service.ts";
import { CommandPlatformApiFactory } from "../../auth/command-platform-api-factory.service.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { runtimeInfoLayer } from "../../shared/runtime/runtime-info.layer.ts";
import { AccessTokenRequiredError } from "../../auth/errors.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { writeProjectLink } from "../../shared/config/project-link.ts";
import {
  projectStateModeLayer,
  type ProjectStateMode,
} from "../../shared/config/project-state-mode.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { jsonOutputLayer, streamJsonOutputLayer } from "../../shared/output/output.layer.ts";
import { serviceContainerIds, localDbContainerId } from "../../command-internal/docker-ids.ts";
import type { StatusFlags } from "./status.command.ts";
import { status } from "./status.handler.ts";

type LinkedStateBranches = typeof V1ListAllBranchesOutput.Type;
type LinkedStateBranch = LinkedStateBranches[number];

interface BranchesStub {
  readonly ok?: LinkedStateBranches;
  readonly fail?: HttpClientError.HttpClientError;
}

const listAllBranchesStub = ({ ok, fail }: BranchesStub) =>
  fail === undefined ? () => Effect.succeed(ok ?? []) : () => Effect.fail(fail);

const tempRoot = useTempWorkdir("supabase-status-int-");

const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const jsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const outputFields = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const machineEnvelope = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function flags(overrides: Partial<StatusFlags> = {}): StatusFlags {
  return {
    overrideName: [],
    exclude: [],
    ignoreHealthCheck: false,
    ...overrides,
  };
}

const writeFileIn = (dir: string, fileName: string, contents: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, fileName), contents);
  });

const writeSupabaseFile = (workdir: string, fileName: string, contents: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* writeFileIn(path.join(workdir, "supabase"), fileName, contents);
  });

const writeConfig = (contents = 'project_id = "demo"\n') =>
  writeSupabaseFile(tempRoot.current, "config.toml", contents);

// Linked-state fixtures: distinct 20-lowercase-letter refs so it's unambiguous which candidate
// (branch vs. parent) a given assertion targets.

const LINKED_PARENT_REF = "parentprojectrefxxxx";
const LINKED_BRANCH_REF = "branchprojectrefyyyy";
const LINKED_PLAIN_REF = "plainprojectrefzzzzz";

const LINKED_BRANCH: LinkedStateBranch = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "feature-x",
  project_ref: LINKED_BRANCH_REF,
  parent_project_ref: LINKED_PARENT_REF,
  region: "us-east-1",
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  with_data: false,
};

const writeTempContent = (workdir: string, name: string, content: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* writeFileIn(path.join(workdir, "supabase", ".temp"), name, content);
  });

const writeProjectRefFile = (workdir: string, ref: string) =>
  writeTempContent(workdir, "project-ref", ref);

/**
 * Writes `linked-project.json`. `orgSlug`/`orgId` default to distinct values
 * (`"acme"`/`"org_1"`) matching the common real-world case — pass `null`
 * explicitly to omit a field entirely (the "neither known" org variant).
 */
const writeLinkedProjectCacheFile = (
  workdir: string,
  ref: string,
  opts: {
    readonly name?: string;
    readonly orgSlug?: string | null;
    readonly orgId?: string | null;
  } = {},
) =>
  Effect.gen(function* () {
    const orgSlug = opts.orgSlug === undefined ? "acme" : opts.orgSlug;
    const orgId = opts.orgId === undefined ? "org_1" : opts.orgId;
    const contents = yield* jsonText({
      ref,
      ...(opts.name === undefined ? {} : { name: opts.name }),
      ...(orgSlug === null ? {} : { organization_slug: orgSlug }),
      ...(orgId === null ? {} : { organization_id: orgId }),
    });
    yield* writeTempContent(workdir, "linked-project.json", contents);
  });

function transportFailureForMock() {
  return transportFailure(HttpClientRequestModule.get("https://api.supabase.com/mock"));
}

/**
 * Wires `CommandPlatformApiFactory` directly (`make` resolves immediately to a stubbed client),
 * not `CommandPlatformApi`. Matches the runtime shape `status` actually provides
 * (`commandPlatformApiFactoryLayer` in `status.command.ts`), as opposed to a direct-service
 * `branches` mock, which a real `status` invocation never has.
 */
function mockCommandPlatformApiFactoryDirect(opts: {
  readonly ok?: LinkedStateBranches;
  readonly fail?: unknown;
  /** When set, `factory.make` itself fails (e.g. no/invalid token) before any
   * `v1` call is ever attempted — distinct from `fail`, which lets `make`
   * succeed and fails the `listAllBranches` call instead. */
  readonly makeFails?: CommandPlatformApiFactoryError;
}) {
  const api = mockCommandPlatformApiService({
    v1: {
      listAllBranches: () =>
        opts.fail !== undefined ? Effect.fail(opts.fail) : Effect.succeed(opts.ok ?? []),
    },
  });
  const make =
    opts.makeFails !== undefined
      ? Effect.fail(opts.makeFails)
      : CommandPlatformApi.pipe(Effect.provide(api.layer));
  const layer = Layer.succeed(CommandPlatformApiFactory, { make });
  return { layer, requests: api.requests };
}

interface SpawnRecord {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

type RouteResult = {
  readonly exitCode?: number;
  readonly stdout?: ReadonlyArray<string>;
  readonly stderr?: ReadonlyArray<string>;
};

/** Same routing-by-argv mock spawner shape as `stop.integration.test.ts`. */
function mockRoutedContainerCliSpawner(
  route: (args: ReadonlyArray<string>) => RouteResult,
  opts: {
    readonly dockerMissing?: boolean;
    readonly failSpawnFor?: (args: ReadonlyArray<string>) => boolean;
  } = {},
) {
  const spawned: Array<SpawnRecord> = [];

  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const standard = ChildProcess.isStandardCommand(command);
        const cmd = standard ? command.command : "";
        const args = standard ? command.args.map(String) : [];
        spawned.push({ command: cmd, args });

        if (opts.dockerMissing === true && cmd === "docker") {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "docker not found",
          });
        }

        if (opts.failSpawnFor?.(args) === true) {
          return yield* PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "spawn failed",
          });
        }

        const encoder = new TextEncoder();
        const result = route(args);
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        yield* Effect.forkDetach(
          Effect.yieldNow.pipe(
            Effect.andThen(
              Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(result.exitCode ?? 0)),
            ),
          ),
        );
        const stdoutBytes = (result.stdout ?? []).map((line) => encoder.encode(`${line}\n`));
        const stderrBytes = (result.stderr ?? []).map((line) => encoder.encode(`${line}\n`));

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(5000 + spawned.length),
          stdout: Stream.fromIterable(stdoutBytes),
          stderr: Stream.fromIterable(stderrBytes),
          all: Stream.empty,
          exitCode: Deferred.await(exitDeferred),
          exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
            _tag: "Exited" as const,
            code,
          })),
          isRunning: Effect.succeed(false),
          stdin: Sink.drain,
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );

  return {
    layer,
    get spawned() {
      return spawned;
    },
  };
}

const ALL_RUNNING_NAMES = serviceContainerIds("demo");
const HEALTHY_DB_STATE = '{"Status":"running","Running":true,"Health":{"Status":"healthy"}}';

/**
 * Default happy-path router: db container inspect reports healthy+running, `ps`
 * (names format) lists every one of the 13 expected services as running.
 */
function defaultRoute(
  opts: {
    readonly runningNames?: ReadonlyArray<string>;
    readonly dbInspectStdout?: string;
    readonly dbInspectExitCode?: number;
    readonly dbInspectStderr?: ReadonlyArray<string>;
  } = {},
) {
  const runningNames = opts.runningNames ?? ALL_RUNNING_NAMES;
  return (args: ReadonlyArray<string>): RouteResult => {
    if (args[0] === "container" && args[1] === "inspect") {
      return {
        exitCode: opts.dbInspectExitCode ?? 0,
        stdout: [opts.dbInspectStdout ?? HEALTHY_DB_STATE],
        stderr: opts.dbInspectStderr,
      };
    }
    if (args[0] === "ps") return { stdout: runningNames };
    return { exitCode: 0 };
  };
}

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: Option.Option<"env" | "pretty" | "json" | "toml" | "yaml">;
  readonly route?: (args: ReadonlyArray<string>) => RouteResult;
  readonly dockerMissing?: boolean;
  readonly failSpawnFor?: (args: ReadonlyArray<string>) => boolean;
  /** Defaults to `tempRoot.current` — override for `--workdir`-resolution tests. */
  readonly workdir?: string;
  /**
   * When set, wires a `CommandPlatformApi` layer stubbing `listAllBranches` for
   * `resolveLinkedState`'s branch lookup. Omitted by default, matching `status`'s real runtime
   * (no Management API layer), so `Effect.serviceOption(CommandPlatformApi)` resolves to `None`.
   */
  readonly branches?: BranchesStub;
  /**
   * When set instead of `branches`, wires only `CommandPlatformApiFactory` — the shape
   * `status`'s real runtime actually provides. Pins `acquireBranchLookupApi`'s factory-fallback path.
   */
  readonly apiFactory?: {
    readonly ok?: LinkedStateBranches;
    readonly fail?: unknown;
    readonly makeFails?: CommandPlatformApiFactoryError;
  };
  /** A ready-made `CommandPlatformApiFactory` layer, e.g. one that records HTTP requests. */
  readonly apiFactoryLayer?: Layer.Layer<CommandPlatformApiFactory>;
  /** `SUPABASE_PROJECT_ID` for the linked-state chain — defaults to unset. */
  readonly projectId?: Option.Option<string>;
  /** Where the link state lives; defaults to the legacy `supabase/.temp` files. */
  readonly projectStateMode?: ProjectStateMode;
}

function setup(opts: SetupOpts = {}) {
  const workdir = opts.workdir ?? tempRoot.current;
  const out = mockOutput({
    format: opts.format ?? "text",
    interactive: (opts.format ?? "text") === "text",
  });
  const telemetry = mockTelemetryStateTracked();
  const cliSettings = mockCommandSettings({
    workdir,
    projectId: opts.projectId ?? Option.none(),
  });
  const child = mockRoutedContainerCliSpawner(opts.route ?? defaultRoute(), {
    dockerMissing: opts.dockerMissing,
    failSpawnFor: opts.failSpawnFor,
  });
  const apiMock =
    opts.branches === undefined
      ? undefined
      : mockCommandPlatformApiService({
          v1: { listAllBranches: listAllBranchesStub(opts.branches) },
        });
  const apiFactoryMock =
    opts.apiFactory === undefined
      ? undefined
      : mockCommandPlatformApiFactoryDirect(opts.apiFactory);

  const recorder = recordingFileSystem();
  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    Platform.layer,
    Platform.cryptoLayer,
    recorder.layer,
    runtimeInfoLayer,
    out.layer,
    cliSettings,
    telemetry.layer,
    child.layer,
    projectStateModeLayer(opts.projectStateMode ?? "legacy"),
    Layer.succeed(OutputFlag, opts.outputFlag ?? Option.none()),
    ...(apiMock === undefined ? [] : [apiMock.layer]),
    ...(apiFactoryMock === undefined ? [] : [apiFactoryMock.layer]),
    ...(opts.apiFactoryLayer === undefined ? [] : [opts.apiFactoryLayer]),
  );

  return {
    workdir,
    out,
    telemetry,
    child,
    layer,
    apiMock,
    apiFactoryMock,
    accessed: recorder.accessed,
  };
}

/**
 * A real captured `Stdio` layer (mirrors `output.layer.unit.test.ts`'s local `mockStdio()`) —
 * needed only by the failure-envelope tests below, since the `MachineErrorContext` merge they
 * pin lives inside the real `jsonOutputLayer`/`streamJsonOutputLayer` `fail` implementations,
 * which `setup()`'s `mockOutput()` fake never replicates.
 */
function mockCapturingStdio() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const layer = Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stdout: () =>
        Sink.forEach((item: string | Uint8Array) =>
          Effect.sync(() => {
            stdout.push(typeof item === "string" ? item : new TextDecoder().decode(item));
          }),
        ),
      stderr: () =>
        Sink.forEach((item: string | Uint8Array) =>
          Effect.sync(() => {
            stderr.push(typeof item === "string" ? item : new TextDecoder().decode(item));
          }),
        ),
    }),
  );
  return { layer, stdout, stderr };
}

interface FailureEnvelopeOpts {
  readonly format: "json" | "stream-json";
  /** Defaults to `true` — pass `false` to reproduce a runtime that never wires
   * the cell at all (the inertness guard). */
  readonly withMachineErrorContext?: boolean;
  readonly branches?: BranchesStub;
}

/**
 * Dedicated setup for the json/stream-json failure-envelope tests: wires the real
 * `jsonOutputLayer`/`streamJsonOutputLayer` over a captured `Stdio`, a real
 * `mockProcessControl()` (failure in these formats signals via exit code, not `Effect.fail`),
 * and `machineErrorContextLayer` merged alongside the output layer (matching
 * `status.command.ts`'s composition) so the handler and the output layer's `fail` share the same
 * live cell. Every scenario forces a daemon-connection failure (`failSpawnFor: () => true`) so
 * the command fails with `StatusDbInspectError` after the linked-state block has already resolved.
 */
function setupFailureEnvelope(opts: FailureEnvelopeOpts) {
  const workdir = tempRoot.current;
  const stdio = mockCapturingStdio();
  const telemetry = mockTelemetryStateTracked();
  const cliSettings = mockCommandSettings({ workdir, projectId: Option.none() });
  const child = mockRoutedContainerCliSpawner(defaultRoute(), { failSpawnFor: () => true });
  const processControl = mockProcessControl();
  const apiMock =
    opts.branches === undefined
      ? undefined
      : mockCommandPlatformApiService({
          v1: { listAllBranches: listAllBranchesStub(opts.branches) },
        });
  const outputLayer = opts.format === "json" ? jsonOutputLayer : streamJsonOutputLayer;

  const layer = Layer.mergeAll(
    cliConfigValuesTestLayer,
    Platform.layer,
    Platform.cryptoLayer,
    runtimeInfoLayer,
    outputLayer.pipe(Layer.provide(stdio.layer)),
    cliSettings,
    telemetry.layer,
    child.layer,
    processControl.layer,
    Layer.succeed(OutputFlag, Option.none()),
    ...(opts.withMachineErrorContext === false ? [] : [machineErrorContextLayer]),
    ...(apiMock === undefined ? [] : [apiMock.layer]),
  );

  return { workdir, layer, stdio, processControl };
}

describe("status integration", () => {
  it.effect("shows the running stack as a pretty table", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stderrText).toContain("local development setup is running.");
      expect(out.stdoutText).toContain("🔧 Development Tools");
      expect(out.stdoutText).toContain("🌐 APIs");
      expect(out.stdoutText).toContain("⛁ Database");
      expect(out.stdoutText).toContain("🔑 Authentication Keys");
      expect(out.stdoutText).toContain("📦 Storage (S3)");
      expect(out.stdoutText).toContain("postgresql://postgres:postgres@");
      expect(out.stderrText).not.toContain("Stopped services:");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "sanitizes a dirty config.toml project_id before filtering, matching start's label",
    () => {
      const { layer, child } = setup();
      return Effect.gen(function* () {
        yield* writeConfig('project_id = "My App!!"\n');
        yield* status(flags());
        const inspectCall = child.spawned.find(
          (s) => s.args[0] === "container" && s.args[1] === "inspect",
        );
        expect(inspectCall?.args[2]).toBe(localDbContainerId("My_App_"));
        const psCall = child.spawned.find((s) => s.args[0] === "ps");
        expect(psCall?.args).toContain("label=com.supabase.cli.project=My_App_");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("skips the db health check with --ignore-health-check", () => {
    const { layer, child } = setup({
      route: (args) => {
        // db inspect would fail if called; ps still needs to succeed.
        if (args[0] === "container" && args[1] === "inspect") return { exitCode: 1 };
        if (args[0] === "ps") return { stdout: ALL_RUNNING_NAMES };
        return { exitCode: 0 };
      },
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags({ ignoreHealthCheck: true }));
      expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "inspect")).toBe(
        false,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("succeeds against an unhealthy db when --ignore-health-check is set", () => {
    // Pairs with "fails when the db container is unhealthy" below to cover both sides of
    // the ignore-health-check gate.
    const { layer, child } = setup({
      route: defaultRoute({
        dbInspectStdout: JSON.stringify({
          Status: "running",
          Running: true,
          Health: { Status: "starting" },
        }),
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags({ ignoreHealthCheck: true }));
      expect(child.spawned.some((s) => s.args[0] === "container" && s.args[1] === "inspect")).toBe(
        false,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports stopped services on stderr", () => {
    const { layer, out } = setup({
      route: defaultRoute({ runningNames: ALL_RUNNING_NAMES.slice(1) }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      const missing = ALL_RUNNING_NAMES[0];
      expect(out.stderrText).toContain(`Stopped services: [${missing}]`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not report services the config disables as stopped", () => {
    const notRunning = ["kong", "imgproxy", "pg_meta", "studio", "pooler"].map(
      (service) => `supabase_${service}_demo`,
    );
    const { layer, out } = setup({
      route: defaultRoute({
        runningNames: ALL_RUNNING_NAMES.filter((name) => !notRunning.includes(name)),
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig('project_id = "demo"\n[studio]\nenabled = false\n');
      yield* status(flags());
      expect(out.stderrText).toContain("Stopped services: [supabase_kong_demo]\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports status despite a bucket's invalid file_size_limit", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* writeConfig('project_id = "demo"\n[storage.buckets.a]\nfile_size_limit = "5XB"\n');
      yield* status(flags());
      expect(out.stderrText).toContain("local development setup is running.");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when config.toml is malformed", () => {
    const { layer, child } = setup();
    return Effect.gen(function* () {
      yield* writeConfig("not valid toml =====");
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusConfigLoadError");
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails naming the source when a config value is invalid", () => {
    const { layer, child } = setup();
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* writeSupabaseFile(tempRoot.current, ".env", "SUPABASE_API_PORT=notaport\n");
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("CliConfigValueError");
        expect(causeText).toContain('Invalid SUPABASE_API_PORT="notaport"');
        expect(causeText).not.toContain("StatusConfigLoadError");
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when [remotes.*] has a duplicate project_id, even with no projectRef", () => {
    const { layer, child } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(
        `project_id = "baseref"

[remotes.a]
project_id = "previewrefaaaaaaaaaa"

[remotes.b]
project_id = "previewrefaaaaaaaaaa"
`,
      );
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusConfigLoadError");
        expect(Cause.pretty(exit.cause)).toContain(
          "duplicate project_id for [remotes.b] and [remotes.a]",
        );
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when a [remotes.*] project_id is not a valid 20-letter ref", () => {
    // Config validation checks every [remotes.*].project_id
    // against the ref pattern unconditionally on every config load — not only a
    // remote that ends up selected — so this must fail closed before status
    // reaches Docker, even with no --project-ref requested.
    const { layer, child } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(
        `project_id = "baseref"

[remotes.bad]
project_id = "short"
`,
      );
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusConfigLoadError");
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "decodes a comma-separated string into an array field ([]string) for status to proceed",
    () => {
      const { layer } = setup();
      return Effect.gen(function* () {
        yield* writeConfig(
          'project_id = "demo"\n[auth]\nadditional_redirect_urls = "http://a,http://b"\n',
        );
        yield* status(flags());
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails when --workdir/SUPABASE_WORKDIR points at a missing path", () =>
    Effect.gen(function* () {
      // Must fail before falling through to the workdir-basename default.
      const path = yield* Path.Path;
      const missingWorkdir = path.join(tempRoot.current, "does-not-exist");
      const { layer, child } = setup({ workdir: missingWorkdir });
      const exit = yield* Effect.exit(status(flags()).pipe(Effect.provide(layer)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("StatusWorkdirError");
        expect(causeText).toContain(
          `failed to change workdir: chdir ${missingWorkdir}: no such file or directory`,
        );
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("fails when --workdir/SUPABASE_WORKDIR points at a file, not a directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const filePath = path.join(tempRoot.current, "not-a-directory");
      yield* writeFileIn(tempRoot.current, "not-a-directory", "");
      const { layer, child } = setup({ workdir: filePath });
      const exit = yield* Effect.exit(status(flags()).pipe(Effect.provide(layer)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("StatusWorkdirError");
        expect(causeText).toContain(`failed to change workdir: chdir ${filePath}: not a directory`);
      }
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("fails when auth.jwt_secret is configured but shorter than 16 characters", () => {
    const { layer, child } = setup();
    return withEnvVar(
      "SUPABASE_AUTH_JWT_SECRET",
      undefined,
      Effect.gen(function* () {
        yield* writeConfig('project_id = "demo"\n[auth]\njwt_secret = "too-short"\n');
        const exit = yield* Effect.exit(status(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("StatusInvalidConfigError");
          expect(causeText).toContain(
            "Invalid config for auth.jwt_secret. Must be at least 16 characters",
          );
        }
        expect(child.spawned).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("resolves auth email content_path keys from the same project-root base", () => {
    const { layer, child, workdir } = setup();
    return Effect.gen(function* () {
      yield* writeConfig(`project_id = "demo"
[auth.email.template.recovery]
content_path = "./supabase/templates/recovery.html"
[auth.email.notification.password_changed]
enabled = true
content_path = "./supabase/templates/password_changed_notification.html"
`);
      const path = yield* Path.Path;
      const templateDir = path.join(workdir, "supabase", "templates");
      yield* writeFileIn(templateDir, "recovery.html", "<p>Recovery</p>");
      yield* writeFileIn(
        templateDir,
        "password_changed_notification.html",
        "<p>Password changed</p>",
      );

      yield* status(flags());
      expect(child.spawned.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("honors SUPABASE_AUTH_JWT_SECRET over a config.toml value with -o env", () => {
    const { layer, out } = setup({ outputFlag: Option.some("env") });
    return withEnvVar(
      "SUPABASE_AUTH_JWT_SECRET",
      "b".repeat(32),
      Effect.gen(function* () {
        yield* writeConfig(`project_id = "demo"\n[auth]\njwt_secret = "${"a".repeat(32)}"\n`);
        yield* status(flags());
        expect(out.stdoutText).toContain(`JWT_SECRET="${"b".repeat(32)}"`);
        expect(out.stdoutText).not.toContain("a".repeat(32));
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("signs anon/service_role keys asymmetrically when signing_keys_path is set", () => {
    // Uses the first key in `auth.signing_keys_path` (RS256/ES256) instead of HMAC.
    const { layer, out, workdir } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig('project_id = "demo"\n[auth]\nsigning_keys_path = "signing_keys.json"\n');
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const jwk = { ...privateKey.export({ format: "jwk" }), alg: "RS256", kid: "test-kid" };
      yield* writeSupabaseFile(workdir, "signing_keys.json", yield* jsonText([jwk]));
      yield* status(flags());
      const parsed = yield* outputFields(out.stdoutText);
      const [headerSegment] = parsed.ANON_KEY?.split(".") ?? [];
      const header = yield* jsonValue(Buffer.from(headerSegment ?? "", "base64url").toString());
      expect(header).toEqual({ alg: "RS256", kid: "test-kid", typ: "JWT" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports status using schema defaults when config.toml is missing entirely", () =>
    Effect.gen(function* () {
      // Without config.toml, the resolved project id falls back to the workdir basename, not the
      // module-level `ALL_RUNNING_NAMES` (fixed to "demo") — route `ps` off that basename instead.
      const path = yield* Path.Path;
      const projectId = path.basename(tempRoot.current);
      const { layer, out } = setup({
        route: defaultRoute({ runningNames: serviceContainerIds(projectId) }),
      });
      yield* status(flags()).pipe(Effect.provide(layer));
      expect(out.stderrText).toContain("local development setup is running.");
      expect(out.stdoutText).toContain("Project URL");
      expect(out.stdoutText).toContain("Database");
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("resolves SUPABASE_PROJECT_ID from supabase/.env over config.toml", () => {
    const { layer, child } = setup({
      route: defaultRoute({ runningNames: serviceContainerIds("env-file-project") }),
    });
    return withEnvVar(
      "SUPABASE_PROJECT_ID",
      undefined,
      Effect.gen(function* () {
        yield* writeConfig('project_id = "toml-project"\n');
        yield* writeSupabaseFile(
          tempRoot.current,
          ".env",
          "SUPABASE_PROJECT_ID=env-file-project\n",
        );
        yield* status(flags());
        const inspectCall = child.spawned.find(
          (s) => s.args[0] === "container" && s.args[1] === "inspect",
        );
        expect(inspectCall?.args).toContain(localDbContainerId("env-file-project"));
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("prefers ambient SUPABASE_PROJECT_ID over supabase/.env", () => {
    const { layer, child } = setup({
      route: defaultRoute({ runningNames: serviceContainerIds("ambient-project") }),
    });
    return withEnvVar(
      "SUPABASE_PROJECT_ID",
      "ambient-project",
      Effect.gen(function* () {
        yield* writeConfig('project_id = "toml-project"\n');
        yield* writeSupabaseFile(
          tempRoot.current,
          ".env",
          "SUPABASE_PROJECT_ID=env-file-project\n",
        );
        yield* status(flags());
        const inspectCall = child.spawned.find(
          (s) => s.args[0] === "container" && s.args[1] === "inspect",
        );
        expect(inspectCall?.args).toContain(localDbContainerId("ambient-project"));
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("resolves SUPABASE_PROJECT_ID from a project-root .env file", () => {
    const { layer, child } = setup({
      route: defaultRoute({ runningNames: serviceContainerIds("root-env-project") }),
    });
    return withEnvVar(
      "SUPABASE_PROJECT_ID",
      undefined,
      Effect.gen(function* () {
        yield* writeConfig('project_id = "toml-project"\n');
        yield* writeFileIn(tempRoot.current, ".env", "SUPABASE_PROJECT_ID=root-env-project\n");
        yield* status(flags());
        const inspectCall = child.spawned.find(
          (s) => s.args[0] === "container" && s.args[1] === "inspect",
        );
        expect(inspectCall?.args).toContain(localDbContainerId("root-env-project"));
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect(
    "does not climb to an ancestor project's config.toml when workdir has none of its own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nestedWorkdir = path.join(tempRoot.current, "nested");
        yield* fs.makeDirectory(nestedWorkdir, { recursive: true });
        yield* writeConfig('project_id = "ancestor-project"\n');
        const projectId = path.basename(nestedWorkdir);
        const { layer, child } = setup({
          workdir: nestedWorkdir,
          route: defaultRoute({ runningNames: serviceContainerIds(projectId) }),
        });
        yield* status(flags()).pipe(Effect.provide(layer));
        const inspectCall = child.spawned.find(
          (s) => s.args[0] === "container" && s.args[1] === "inspect",
        );
        expect(inspectCall?.args).toContain(localDbContainerId(projectId));
        expect(inspectCall?.args).not.toContain(localDbContainerId("ancestor-project"));
      }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect(
    "resolves SUPABASE_PROJECT_ID from supabase/.env even when config.toml is absent",
    () => {
      const { layer, child } = setup({
        route: defaultRoute({ runningNames: serviceContainerIds("no-config-project") }),
      });
      return withEnvVar(
        "SUPABASE_PROJECT_ID",
        undefined,
        Effect.gen(function* () {
          yield* writeSupabaseFile(
            tempRoot.current,
            ".env",
            "SUPABASE_PROJECT_ID=no-config-project\n",
          );
          yield* status(flags());
          const inspectCall = child.spawned.find(
            (s) => s.args[0] === "container" && s.args[1] === "inspect",
          );
          expect(inspectCall?.args).toContain(localDbContainerId("no-config-project"));
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect(
    "honors SUPABASE_AUTH_JWT_SECRET from supabase/.env, not just the ambient shell",
    () => {
      const { layer, out } = setup({ outputFlag: Option.some("env") });
      return withEnvVar(
        "SUPABASE_AUTH_JWT_SECRET",
        undefined,
        Effect.gen(function* () {
          yield* writeConfig(`project_id = "demo"\n[auth]\njwt_secret = "${"a".repeat(32)}"\n`);
          yield* writeSupabaseFile(
            tempRoot.current,
            ".env",
            `SUPABASE_AUTH_JWT_SECRET=${"c".repeat(32)}\n`,
          );
          yield* status(flags());
          expect(out.stdoutText).toContain(`JWT_SECRET="${"c".repeat(32)}"`);
          expect(out.stdoutText).not.toContain("a".repeat(32));
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect("fails when both docker and podman are missing", () => {
    const { layer } = setup({ failSpawnFor: () => true });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusDbInspectError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to podman when docker is absent", () => {
    const { layer, child } = setup({ dockerMissing: true });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      // The failed `docker` attempt is recorded before the `podman` fallback fires, so the last
      // matching record for a given argv is the successful one.
      const psCalls = child.spawned.filter((s) => s.args[0] === "ps");
      expect(psCalls.at(-1)?.command).toBe("podman");
      expect(psCalls.some((s) => s.command === "docker")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when listing running containers errors", () => {
    const { layer } = setup({
      route: (args) => {
        if (args[0] === "container" && args[1] === "inspect") {
          return { exitCode: 0, stdout: [HEALTHY_DB_STATE] };
        }
        if (args[0] === "ps") return { exitCode: 1, stderr: ["daemon down"] };
        return { exitCode: 0 };
      },
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusListError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the db container is not running", () => {
    const { layer } = setup({
      route: defaultRoute({
        dbInspectStdout: '{"Status":"exited","Running":false}',
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("StatusDbNotRunningError");
        expect(causeText).toContain(localDbContainerId("demo"));
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("succeeds against a paused-but-healthy db", () => {
    // Gates on the boolean `Running`, not the status string — `Running: true` can coexist
    // with `Status: "paused"`, and the handler continues past the not-running branch.
    const { layer } = setup({
      route: defaultRoute({
        dbInspectStdout: '{"Status":"paused","Running":true,"Health":{"Status":"healthy"}}',
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the db container is absent, preserving the real Docker stderr text", () => {
    const { layer } = setup({
      route: defaultRoute({
        dbInspectExitCode: 1,
        dbInspectStderr: ["Error response from daemon: No such container: x"],
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("StatusDbInspectError");
        expect(causeText).toContain(
          "failed to inspect container health: Error response from daemon: No such container: x",
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when the db container is unhealthy", () => {
    const { layer } = setup({
      route: defaultRoute({
        dbInspectStdout: '{"Status":"running","Running":true,"Health":{"Status":"starting"}}',
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusDbNotReadyError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports a db whose health check cannot exec as running, with a stderr warning", () => {
    const { layer, out } = setup({ route: defaultRoute({ dbInspectStdout: EXEC_FAILED_STATE }) });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stderrText).toContain("WARNING:");
      expect(out.stderrText).toContain("Readiness of supabase_db_demo was not verified.");
      expect(out.stdoutText).toContain("⛁ Database");
      expect(out.stdoutText).not.toContain("WARNING");
    }).pipe(Effect.provide(layer));
  });

  it.effect("still fails a db whose last health probe timed out, naming the probe", () => {
    const { layer, out } = setup({
      route: defaultRoute({
        dbInspectStdout: inspectedState({
          health: "unhealthy",
          probes: [{ exitCode: -1, output: PROBE_TIMEOUT_OUTPUT }],
        }),
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const error = yield* status(flags()).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "StatusDbNotReadyError",
        message:
          "supabase_db_demo container is not ready: unhealthy (last health check exit code -1: Health check exceeded timeout (2s))",
      });
      expect(out.stderrText).not.toContain("Docker cannot run health checks");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when db inspect errors for a reason other than not-found", () => {
    const { layer } = setup({
      route: defaultRoute({ dbInspectExitCode: 1, dbInspectStderr: ["permission denied"] }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusDbInspectError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("outputs env vars with -o env", () => {
    const { layer, out } = setup({ outputFlag: Option.some("env") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
      expect(out.stdoutText).toContain("DB_URL=");
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints API_URL but no REST_URL with -o env when [api] enabled = false", () => {
    const { layer, out } = setup({
      outputFlag: Option.some("env"),
      route: defaultRoute({
        runningNames: ALL_RUNNING_NAMES.filter((name) => !name.includes("_rest_")),
      }),
    });
    return Effect.gen(function* () {
      yield* writeConfig('project_id = "demo"\n[api]\nenabled = false\n');
      yield* status(flags());
      expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
      expect(out.stdoutText).not.toContain("REST_URL=");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "omits REST_URL with -o env when SUPABASE_API_ENABLED turns the api section off",
    () => {
      const { layer, out } = setup({
        outputFlag: Option.some("env"),
        route: defaultRoute({
          runningNames: ALL_RUNNING_NAMES.filter((name) => !name.includes("_rest_")),
        }),
      });
      return withEnvVar(
        "SUPABASE_API_ENABLED",
        "false",
        Effect.gen(function* () {
          yield* writeConfig('project_id = "demo"\n[api]\nenabled = true\n');
          yield* status(flags());
          expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
          expect(out.stdoutText).not.toContain("REST_URL=");
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect("outputs a json object with -o json", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.API_URL).toBe("http://127.0.0.1:54321");
      expect(parsed.DB_URL).toContain("postgresql://postgres:postgres@");
    }).pipe(Effect.provide(layer));
  });

  it.effect("omits excluded services from -o json", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      const storageId = serviceContainerIds("demo")[5] ?? "";
      yield* status(flags({ exclude: [storageId] }));
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.STORAGE_S3_URL).toBeUndefined();
      expect(parsed.API_URL).toBeDefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("omits every service named across multiple --exclude entries", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      const authId = serviceContainerIds("demo")[1] ?? "";
      const storageId = serviceContainerIds("demo")[5] ?? "";
      yield* status(flags({ exclude: [authId, storageId] }));
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.PUBLISHABLE_KEY).toBeUndefined();
      expect(parsed.STORAGE_S3_URL).toBeUndefined();
      expect(parsed.API_URL).toBeDefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("merges an auto-detected stopped service with a --exclude entry", () => {
    const { layer, out } = setup({
      outputFlag: Option.some("json"),
      // kong (index 0) is absent from the running set, so it's auto-detected as stopped.
      route: defaultRoute({ runningNames: ALL_RUNNING_NAMES.slice(1) }),
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      const authId = serviceContainerIds("demo")[1] ?? "";
      yield* status(flags({ exclude: [authId] }));
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.API_URL).toBeUndefined(); // excluded via the auto-detected stopped kong
      expect(parsed.PUBLISHABLE_KEY).toBeUndefined(); // excluded via --exclude
      expect(parsed.DB_URL).toBeDefined(); // db.url is set unconditionally, before any gating
    }).pipe(Effect.provide(layer));
  });

  it.effect("outputs yaml with -o yaml", () => {
    const { layer, out } = setup({ outputFlag: Option.some("yaml") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stdoutText).toContain("API_URL:");
    }).pipe(Effect.provide(layer));
  });

  it.effect("outputs toml with -o toml", () => {
    const { layer, out } = setup({ outputFlag: Option.some("toml") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stdoutText).toContain("API_URL =");
    }).pipe(Effect.provide(layer));
  });

  it.effect("remaps an output key with --override-name api.url=NEXT_PUBLIC_SUPABASE_URL", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags({ overrideName: ["api.url=NEXT_PUBLIC_SUPABASE_URL"] }));
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.NEXT_PUBLIC_SUPABASE_URL).toBe("http://127.0.0.1:54321");
      expect(parsed.API_URL).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on a malformed --override-name entry", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      yield* writeConfig();
      const exit = yield* Effect.exit(status(flags({ overrideName: ["not-a-kv-pair"] })));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("StatusOverrideParseError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an --override-name entry for the removed inbucket.url key", () => {
    const { layer, out, child } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      const message = yield* status(flags({ overrideName: ["inbucket.url=MAIL_URL"] })).pipe(
        Effect.catchTag("StatusOverrideParseError", (error) => Effect.succeed(error.message)),
      );
      expect(message).toBe(
        '--override-name entry "inbucket.url=MAIL_URL" refers to inbucket.url, which was removed; use mailpit.url instead.',
      );
      expect(out.stdoutText).toBe("");
      expect(child.spawned).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("silently ignores an --override-name entry with an unknown field key", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags({ overrideName: ["not.a.real.field=NAME"] }));
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.NAME).toBeUndefined();
      expect(parsed.API_URL).toBe("http://127.0.0.1:54321");
    }).pipe(Effect.provide(layer));
  });

  it.effect("applies a valid --override-name entry alongside an unknown one", () => {
    const { layer, out } = setup({ outputFlag: Option.some("json") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(
        flags({ overrideName: ["not.a.real.field=NAME", "api.url=NEXT_PUBLIC_SUPABASE_URL"] }),
      );
      const parsed = yield* outputFields(out.stdoutText);
      expect(parsed.NEXT_PUBLIC_SUPABASE_URL).toBe("http://127.0.0.1:54321");
      expect(parsed.NAME).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a machine result with --output-format json when -o is unset", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.data).toMatchObject({ API_URL: "http://127.0.0.1:54321" });
      expect(out.stdoutText).not.toContain("\x1b[?25l");
    }).pipe(Effect.provide(layer));
  });

  it.effect("-o takes priority over --output-format when both are passed", () => {
    const { layer, out } = setup({ format: "json", outputFlag: Option.some("env") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      // -o env wins: raw KEY="VALUE" text on stdout, not a structured success message.
      expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
      expect(out.messages.find((m) => m.type === "success")).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets --output pretty win over --output-format json", () => {
    // `-o pretty` is a complete format choice and must render the table, not defer to
    // --output-format.
    const { layer, out } = setup({ format: "json", outputFlag: Option.some("pretty") });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* status(flags());
      expect(out.stderrText).toContain("local development setup is running.");
      expect(out.stdoutText).toContain("🌐 APIs");
      expect(out.messages.find((m) => m.type === "success")).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry via ensuring even on failure", () => {
    const { layer, telemetry } = setup({
      route: (args) =>
        args[0] === "container" && args[1] === "inspect" ? { exitCode: 1 } : { exitCode: 0 },
    });
    return Effect.gen(function* () {
      yield* writeConfig();
      yield* Effect.exit(status(flags()));
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  describe("linked-state display (CLI-2167 follow-up)", () => {
    it.effect(
      "not linked: prints Not linked. as the first stdout line, then normal status output",
      () => {
        const { layer, out } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* status(flags());
          expect(out.stdoutText.startsWith("Not linked.\n")).toBe(true);
          expect(out.stdoutText).toContain("🌐 APIs");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "linked to a real project: prints the Linked Project block (Org + Project) with zero Management API calls",
      () => {
        // A mock is wired here (unlike the "no layer at all" test below), so the empty
        // `requests` count is a genuine runtime assertion, not just "no layer" avoidance.
        const { layer, out, workdir, apiMock } = setup({ branches: { ok: [] } });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, { name: "My Project" });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n  Org: acme (org_1)\n  Project: My Project (${LINKED_PLAIN_REF})\n`,
            ),
          ).toBe(true);
          expect(apiMock?.requests).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "stack mode: prints the Linked Project block from .link.json with zero Management API calls",
      () => {
        const { layer, out, workdir, apiMock } = setup({
          branches: { ok: [] },
          projectStateMode: "stack",
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectLink(workdir, {
            project: {
              ref: LINKED_PLAIN_REF,
              name: "My Project",
              organization_id: "org_1",
              organization_slug: "acme",
            },
            active_branch: { ref: LINKED_PLAIN_REF },
            fetchedAt: "2026-01-01T00:00:00.000Z",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n  Org: acme (org_1)\n  Project: My Project (${LINKED_PLAIN_REF})\n`,
            ),
          ).toBe(true);
          expect(apiMock?.requests).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "stack mode: never reads or writes supabase/.temp and ignores a legacy link there",
      () => {
        const { layer, out, workdir, accessed } = setup({ projectStateMode: "stack" });
        return Effect.andThen(
          seedLegacyStateDecoys(workdir),
          Effect.gen(function* () {
            yield* writeConfig();
            yield* status(flags());
            expect(out.stdoutText).not.toContain("Linked Project");
            expect(out.stdoutText).not.toContain("decoy");
            expect(accessed.some((entry) => entry.endsWith("config.toml"))).toBe(true);
            expect(legacyStateAccesses(accessed)).toEqual([]);
          }).pipe(Effect.provide(layer)),
        );
      },
    );

    it.effect(
      "branch-linked with an api mock: prints the full block (Org + parent Project + resolved Branch) with a Checking linked branch... spinner",
      () => {
        const { layer, out, workdir } = setup({ branches: { ok: [LINKED_BRANCH] } });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: feature-x (${LINKED_BRANCH_REF})\n`,
            ),
          ).toBe(true);
          expect(out.progressEvents).toContainEqual({
            type: "start",
            message: "Checking linked branch...",
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "branch-linked with the production factory-fallback path (CommandPlatformApiFactory, not CommandPlatformApi directly): resolves the branch",
      () => {
        const { layer, out, workdir, apiFactoryMock } = setup({
          apiFactory: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: feature-x (${LINKED_BRANCH_REF})\n`,
            ),
          ).toBe(true);
          expect(apiFactoryMock?.requests).toEqual([
            { method: "listAllBranches", input: { ref: LINKED_PARENT_REF } },
          ]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "factory present but make() itself fails (e.g. no/invalid token): degrades the same as no API at all",
      () => {
        const { layer, out, workdir, apiFactoryMock } = setup({
          apiFactory: {
            makeFails: new AccessTokenRequiredError({ message: "no token" }),
          },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: ${LINKED_BRANCH_REF}\n`,
            ),
          ).toBe(true);
          expect(apiFactoryMock?.requests).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "branch-linked with no Management API layer/factory at all: RICH degraded block (Org + parent Project + bare Branch ref), still succeeds",
      () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          // The cache confirms a distinct parent, so org/name still show; only the branch's
          // own name is missing, rendered as a bare ref rather than silently collapsing to a
          // plain-project line.
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: ${LINKED_BRANCH_REF}\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "resolves the linked ref from SUPABASE_PROJECT_ID (env) when no project-ref file exists",
      () => {
        const { layer, out, workdir } = setup({ projectId: Option.some(LINKED_PLAIN_REF) });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, { name: "My Project" });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n  Org: acme (org_1)\n  Project: My Project (${LINKED_PLAIN_REF})\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "branch-linked with no cache file at all and no API confirmation: no-false-claim rule renders the bare project line only",
      () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(`Linked Project:\n  Project: ${LINKED_BRANCH_REF}\n`),
          ).toBe(true);
          // `startsWith` alone would still pass a wrongly-appended Branch:/Org: line —
          // assert their absence explicitly.
          expect(out.stdoutText).not.toContain("\n  Branch:");
          expect(out.stdoutText).not.toContain("\n  Org:");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "no-false-claim rule: no cache, an API IS available but finds no matching branch — still the bare project line, no Branch/parent claim",
      () => {
        // Distinct from the "no API at all" test above: here a lookup runs and returns
        // branches, none matching — finding nothing is not positive confirmation either.
        const { layer, out, workdir } = setup({
          branches: { ok: [{ ...LINKED_BRANCH, project_ref: "unrelatedbranchrefaaaa" }] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(`Linked Project:\n  Project: ${LINKED_BRANCH_REF}\n`),
          ).toBe(true);
          // Same over-broad-assertion trap as above: a wrongly-appended
          // Branch:/Org: line would still satisfy a bare `startsWith` check.
          expect(out.stdoutText).not.toContain("\n  Branch:");
          expect(out.stdoutText).not.toContain("\n  Org:");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "no-false-claim rule, -o env: no matching branch found emits only LINKED_PROJECT_REF, no LINKED_BRANCH or LINKED_PARENT_PROJECT_REF",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("env"),
          branches: { ok: [{ ...LINKED_BRANCH, project_ref: "unrelatedbranchrefaaaa" }] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* status(flags());
          expect(out.stdoutText).toContain(`LINKED_PROJECT_REF="${LINKED_BRANCH_REF}"`);
          expect(out.stdoutText).not.toContain("LINKED_BRANCH");
          expect(out.stdoutText).not.toContain("LINKED_PARENT_PROJECT_REF");
          expect(out.stdoutText).not.toContain("LINKED_ORG_");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "linked ref is non-ref-shaped: treated as not linked, the file content never reaches output (PR #6168 review)",
      () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, "not-a-real-ref!!");
          yield* status(flags());
          expect(out.stdoutText.startsWith("Not linked.\n")).toBe(true);
          expect(out.stdoutText).not.toContain("not-a-real-ref!!");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "-o json: a symlink/garbage project-ref file's content never reaches machine output (PR #6168 review, token-exfiltration vector)",
      () => {
        // A malicious worktree can symlink `supabase/.temp/project-ref` at a real token file;
        // the pattern gate must keep non-ref-shaped content (e.g. a token) out of every
        // output channel.
        const { layer, out, workdir } = setup({ outputFlag: Option.some("json") });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, "sbp_0102030405060708090a0b0c0d0e0f10111213");
          yield* status(flags());
          expect(out.stdoutText).not.toContain("sbp_");
          expect(out.stdoutText).not.toContain("LINKED_PROJECT_REF");
          expect(out.stdoutText).not.toContain("linked_project_ref");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "linked to a real project with no cached name: bare Project value, Org line still shown",
      () => {
        const { layer, out, workdir } = setup();
        // No `name` field in the cache — org fields are still known.
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF);
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n  Org: acme (org_1)\n  Project: ${LINKED_PLAIN_REF}\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "--output-format json, linked to a real (non-branch) project with no name: linked_project has project_ref + org fields but no project_name",
      () => {
        const { layer, out, workdir } = setup({ format: "json" });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF);
          yield* status(flags());
          const success = out.messages.find((m) => m.type === "success");
          const linkedProject = success?.data?.["linked_project"];
          expect(linkedProject).toEqual({
            project_ref: LINKED_PLAIN_REF,
            org_slug: "acme",
            org_id: "org_1",
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "branch-linked with no cache at all: plain project block, ZERO API calls (cache alone is never proof of a link, PR #6168 review)",
      () => {
        // A mock is wired here (self-referential branch) so the zero-requests assertion is a
        // genuine runtime count: with no `linked-project.json`, there is no parent to resolve,
        // so `resolveLinkedState` never attempts a lookup at all.
        const { layer, out, workdir, apiMock } = setup({
          branches: {
            ok: [{ ...LINKED_BRANCH, parent_project_ref: LINKED_BRANCH_REF }],
          },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(`Linked Project:\n  Project: ${LINKED_BRANCH_REF}\n`),
          ).toBe(true);
          expect(out.stdoutText).not.toContain("\n  Branch:");
          expect(out.stdoutText).not.toContain("\n  Org:");
          expect(apiMock?.requests).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect.each([
      {
        answer: "200",
        response: { status: 200, body: [LINKED_BRANCH] },
        branchLine: `  Branch: feature-x (${LINKED_BRANCH_REF})\n`,
      },
      {
        answer: "403",
        response: { status: 403, body: { message: "forbidden" } },
        branchLine: `  Branch: ${LINKED_BRANCH_REF}\n`,
      },
    ])("branch-linked: the branch lookup answers $answer over HTTP", ({ response, branchLine }) => {
      const api = mockCommandPlatformApi({ response });
      const { layer, out, workdir } = setup({ apiFactoryLayer: api.factoryLayer });
      return Effect.gen(function* () {
        yield* writeConfig();
        yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
        yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
          name: "Parent Project",
        });
        yield* status(flags());
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          `GET https://api.supabase.com/v1/projects/${LINKED_PARENT_REF}/branches`,
        ]);
        expect(out.stdoutText).toContain(branchLine);
        assertPermissionDrift({ command: "status", requests: api.requests });
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "branch-linked with the branch lookup failing (status error): RICH degraded block, still succeeds",
      () => {
        const { layer, out, workdir } = setup({
          branches: { fail: statusCodeFailure(500) },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: ${LINKED_BRANCH_REF}\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "branch-linked with the branch lookup failing (transport error): RICH degraded block, still succeeds",
      () => {
        const { layer, out, workdir } = setup({
          branches: { fail: transportFailureForMock() },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: ${LINKED_BRANCH_REF}\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "-o env, branch-linked with the branch lookup failing: degraded machine payload still carries parent/name/org, only LINKED_BRANCH absent",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("env"),
          branches: { fail: statusCodeFailure(500) },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain(`LINKED_PROJECT_REF="${LINKED_BRANCH_REF}"`);
          expect(out.stdoutText).toContain(`LINKED_PARENT_PROJECT_REF="${LINKED_PARENT_REF}"`);
          expect(out.stdoutText).toContain('LINKED_PROJECT_NAME="Parent Project"');
          expect(out.stdoutText).toContain('LINKED_ORG_SLUG="acme"');
          expect(out.stdoutText).toContain('LINKED_ORG_ID="org_1"');
          expect(out.stdoutText).not.toContain("LINKED_BRANCH=");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "-o json, branch-linked with the branch lookup failing: degraded machine payload still carries parent/name/org, only linked_branch absent",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("json"),
          branches: { fail: statusCodeFailure(500) },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          const parsed = yield* outputFields(out.stdoutText);
          expect(parsed.linked_project_ref).toBe(LINKED_BRANCH_REF);
          expect(parsed.linked_parent_project_ref).toBe(LINKED_PARENT_REF);
          expect(parsed.linked_project_name).toBe("Parent Project");
          expect(parsed.linked_org_slug).toBe("acme");
          expect(parsed.linked_org_id).toBe("org_1");
          expect(parsed.linked_branch).toBeUndefined();
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "--output-format json, branch-linked with the branch lookup failing: structured linked_project still carries parent/name/org, no branch key",
      () => {
        const { layer, out, workdir } = setup({
          format: "json",
          branches: { fail: statusCodeFailure(500) },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          const success = out.messages.find((m) => m.type === "success");
          const linkedProject = success?.data?.["linked_project"];
          expect(linkedProject).toEqual({
            project_ref: LINKED_BRANCH_REF,
            parent_project_ref: LINKED_PARENT_REF,
            project_name: "Parent Project",
            org_slug: "acme",
            org_id: "org_1",
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "failure preservation: a daemon connection failure still fails with its existing error, with the linked block already on stdout",
      () => {
        const { layer, out, workdir } = setup({
          failSpawnFor: () => true,
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, { name: "My Project" });
          const exit = yield* Effect.exit(status(flags()));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("StatusDbInspectError");
          }
          expect(out.stdoutText).toBe(
            `Linked Project:\n  Org: acme (org_1)\n  Project: My Project (${LINKED_PLAIN_REF})\n`,
          );
        }).pipe(Effect.provide(layer));
      },
    );

    describe("env-override guard (PR #6168 review)", () => {
      // SUPABASE_PROJECT_ID (env) always wins before the project-ref file is ever read, so none
      // of these write a project-ref file — the cache below belongs to the workdir (project A),
      // not necessarily to whatever the env override points at (B).
      it.effect(
        "SUPABASE_PROJECT_ID overriding an unrelated workdir's cache: no positive lookup match degrades to the plain project line, no parent claim on cache presence alone",
        () => {
          const { layer, out, workdir } = setup({
            projectId: Option.some(LINKED_BRANCH_REF),
            branches: { ok: [{ ...LINKED_BRANCH, project_ref: "unrelatedbranchrefaaaa" }] },
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags());
            expect(
              out.stdoutText.startsWith(`Linked Project:\n  Project: ${LINKED_BRANCH_REF}\n`),
            ).toBe(true);
            expect(out.stdoutText).not.toContain("\n  Branch:");
            expect(out.stdoutText).not.toContain("\n  Org:");
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "--output-format json, SUPABASE_PROJECT_ID override with no positive match: linked_project has only project_ref, no parent/org fields leaking from the unrelated cache",
        () => {
          const { layer, out, workdir } = setup({
            format: "json",
            projectId: Option.some(LINKED_BRANCH_REF),
            branches: { ok: [{ ...LINKED_BRANCH, project_ref: "unrelatedbranchrefaaaa" }] },
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags());
            const success = out.messages.find((m) => m.type === "success");
            const linkedProject = success?.data?.["linked_project"];
            expect(linkedProject).toEqual({ project_ref: LINKED_BRANCH_REF });
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "SUPABASE_PROJECT_ID pointing at a real branch of the cached parent: the lookup's POSITIVE confirmation still renders the full branch block (env-override CI workflow)",
        () => {
          const { layer, out, workdir } = setup({
            projectId: Option.some(LINKED_BRANCH_REF),
            branches: { ok: [LINKED_BRANCH] },
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags());
            expect(
              out.stdoutText.startsWith(
                `Linked Project:\n` +
                  `  Org: acme (org_1)\n` +
                  `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                  `  Branch: feature-x (${LINKED_BRANCH_REF})\n`,
              ),
            ).toBe(true);
          }).pipe(Effect.provide(layer));
        },
      );
    });

    it.live(
      "a branch lookup that never resolves times out and degrades to the RICH block (real 5s wait — BRANCH_LOOKUP_TIMEOUT is an exported constant in branch-target.ts, but its VALUE isn't overridable without changing the source; accepted as a real-time test for this one scenario, PR #6168 review)",
      () => {
        const { layer, out, workdir } = setup();
        const neverApi = mockCommandPlatformApiService({
          v1: { listAllBranches: () => Effect.never },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n` +
                `  Org: acme (org_1)\n` +
                `  Project: Parent Project (${LINKED_PARENT_REF})\n` +
                `  Branch: ${LINKED_BRANCH_REF}\n`,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(Layer.mergeAll(layer, neverApi.layer)));
      },
      10_000,
    );

    it.effect(
      "a control-char/ANSI-laden project-ref file is treated as not linked; nothing of it reaches stdout (PR #6168 review)",
      () => {
        // The pattern gate in `resolveSoftLinkedRef` rejects any non-ref-shaped content
        // outright, closing the symlink-to-secret exfiltration vector; sanitization is
        // defense-in-depth behind it.
        const DIRTY_REF = "\x1b[31mmalicious\x1b[0m";
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, DIRTY_REF);
          yield* status(flags());
          expect(out.stdoutText.startsWith("Not linked.\n")).toBe(true);
          expect(out.stdoutText).not.toContain("\x1b");
          expect(out.stdoutText).not.toContain("malicious");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "-o json, --override-name collides with the linked_project_ref field name: the overridden base value wins, the linked field never clobbers it (PR #6168 review)",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("json"),
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags({ overrideName: ["api.url=linked_project_ref"] }));
          const parsed = yield* outputFields(out.stdoutText);
          // `values` spreads last over `linkedStateFields`, so the API URL, not the branch
          // ref, ends up under this key.
          expect(parsed.linked_project_ref).toBe("http://127.0.0.1:54321");
          expect(parsed.API_URL).toBeUndefined();
        }).pipe(Effect.provide(layer));
      },
    );

    describe("org line variants", () => {
      it.effect(
        "slug and id differ: renders `<slug> (<id>)` (Colum's default real-world state)",
        () => {
          const { layer, out, workdir } = setup();
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
              name: "My Project",
              orgSlug: "acme",
              orgId: "org_1",
            });
            yield* status(flags());
            expect(out.stdoutText).toContain("  Org: acme (org_1)\n");
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "slug === id: renders the bare value once (Colum's real staging state), machine formats still carry both keys",
        () => {
          const { layer, out, workdir } = setup({
            outputFlag: Option.some("env"),
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
              name: "My Project",
              orgSlug: "sameorg",
              orgId: "sameorg",
            });
            yield* status(flags());
            expect(out.stdoutText).toContain('LINKED_ORG_SLUG="sameorg"');
            expect(out.stdoutText).toContain('LINKED_ORG_ID="sameorg"');
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect("slug === id, text mode: renders the bare value once, not duplicated", () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
            name: "My Project",
            orgSlug: "sameorg",
            orgId: "sameorg",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain("  Org: sameorg\n");
          expect(out.stdoutText).not.toContain("sameorg (sameorg)");
        }).pipe(Effect.provide(layer));
      });

      it.effect(
        "neither slug nor id known: the Org line is omitted entirely, and no org machine keys appear",
        () => {
          const { layer, out, workdir } = setup({ outputFlag: Option.some("env") });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
              name: "My Project",
              orgSlug: null,
              orgId: null,
            });
            yield* status(flags());
            expect(out.stdoutText).not.toContain("LINKED_ORG_");
            expect(out.stdoutText).toContain(`LINKED_PROJECT_REF="${LINKED_PLAIN_REF}"`);
            expect(out.stdoutText).toContain('LINKED_PROJECT_NAME="My Project"');
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect("neither slug nor id known, text mode: the Org line is omitted entirely", () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
            name: "My Project",
            orgSlug: null,
            orgId: null,
          });
          yield* status(flags());
          expect(
            out.stdoutText.startsWith(
              `Linked Project:\n  Project: My Project (${LINKED_PLAIN_REF})\n`,
            ),
          ).toBe(true);
          expect(out.stdoutText).not.toContain("Org:");
        }).pipe(Effect.provide(layer));
      });

      it.effect("only the org slug is known (no id): renders the bare slug value", () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
            name: "My Project",
            orgSlug: "acme",
            orgId: null,
          });
          yield* status(flags());
          expect(out.stdoutText).toContain("  Org: acme\n");
        }).pipe(Effect.provide(layer));
      });

      it.effect("only the org id is known (no slug): renders the bare id value", () => {
        const { layer, out, workdir } = setup();
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
            name: "My Project",
            orgSlug: null,
            orgId: "org_1",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain("  Org: org_1\n");
        }).pipe(Effect.provide(layer));
      });

      it.effect(
        "--output-format json, neither org field known: linked_project omits org_slug and org_id",
        () => {
          const { layer, out, workdir } = setup({ format: "json" });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_PLAIN_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PLAIN_REF, {
              name: "My Project",
              orgSlug: null,
              orgId: null,
            });
            yield* status(flags());
            const success = out.messages.find((m) => m.type === "success");
            const linkedProject = success?.data?.["linked_project"];
            expect(linkedProject).toEqual({
              project_ref: LINKED_PLAIN_REF,
              project_name: "My Project",
            });
          }).pipe(Effect.provide(layer));
        },
      );
    });

    it.effect(
      "-o env, branch-linked: emits the six LINKED_ keys alongside the existing keys",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("env"),
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain(`LINKED_PROJECT_REF="${LINKED_BRANCH_REF}"`);
          expect(out.stdoutText).toContain('LINKED_BRANCH="feature-x"');
          expect(out.stdoutText).toContain(`LINKED_PARENT_PROJECT_REF="${LINKED_PARENT_REF}"`);
          expect(out.stdoutText).toContain('LINKED_PROJECT_NAME="Parent Project"');
          expect(out.stdoutText).toContain('LINKED_ORG_SLUG="acme"');
          expect(out.stdoutText).toContain('LINKED_ORG_ID="org_1"');
          expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("-o env, not linked: emits no LINKED_ key at all", () => {
      const { layer, out } = setup({ outputFlag: Option.some("env") });
      return Effect.gen(function* () {
        yield* writeConfig();
        yield* status(flags());
        expect(out.stdoutText).not.toContain("LINKED_");
        expect(out.stdoutText).toContain('API_URL="http://127.0.0.1:54321"');
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "-o json, branch-linked: includes the six linked_ keys alongside the existing keys",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("json"),
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          const parsed = yield* outputFields(out.stdoutText);
          expect(parsed.linked_project_ref).toBe(LINKED_BRANCH_REF);
          expect(parsed.linked_branch).toBe("feature-x");
          expect(parsed.linked_parent_project_ref).toBe(LINKED_PARENT_REF);
          expect(parsed.linked_project_name).toBe("Parent Project");
          expect(parsed.linked_org_slug).toBe("acme");
          expect(parsed.linked_org_id).toBe("org_1");
          expect(parsed.API_URL).toBe("http://127.0.0.1:54321");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("-o json, not linked: omits every linked_ key", () => {
      const { layer, out } = setup({ outputFlag: Option.some("json") });
      return Effect.gen(function* () {
        yield* writeConfig();
        yield* status(flags());
        const parsed = yield* outputFields(out.stdoutText);
        expect(parsed.linked_project_ref).toBeUndefined();
        expect(parsed.API_URL).toBe("http://127.0.0.1:54321");
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "-o yaml, branch-linked: includes linked_project_ref and linked_org_slug (smoke)",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("yaml"),
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain(`linked_project_ref: ${LINKED_BRANCH_REF}`);
          expect(out.stdoutText).toContain("linked_org_slug: acme");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "-o toml, branch-linked: includes linked_project_ref and linked_org_slug (smoke)",
      () => {
        const { layer, out, workdir } = setup({
          outputFlag: Option.some("toml"),
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          expect(out.stdoutText).toContain(`linked_project_ref = "${LINKED_BRANCH_REF}"`);
          expect(out.stdoutText).toContain('linked_org_slug = "acme"');
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "--output-format json, branch-linked: nests linked_project (with org) with zero progress events",
      () => {
        const { layer, out, workdir } = setup({
          format: "json",
          branches: { ok: [LINKED_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeConfig();
          yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
          yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
            name: "Parent Project",
          });
          yield* status(flags());
          const success = out.messages.find((m) => m.type === "success");
          expect(success?.data).toMatchObject({
            linked_project: {
              project_ref: LINKED_BRANCH_REF,
              branch: "feature-x",
              parent_project_ref: LINKED_PARENT_REF,
              project_name: "Parent Project",
              org_slug: "acme",
              org_id: "org_1",
            },
          });
          expect(out.progressEvents).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("--output-format json, not linked: linked_project is null", () => {
      const { layer, out } = setup({ format: "json" });
      return Effect.gen(function* () {
        yield* writeConfig();
        yield* status(flags());
        const success = out.messages.find((m) => m.type === "success");
        expect(success?.data).toMatchObject({ linked_project: null });
      }).pipe(Effect.provide(layer));
    });

    it.effect("--output-format stream-json, branch-linked: nests linked_project (smoke)", () => {
      const { layer, out, workdir } = setup({
        format: "stream-json",
        branches: { ok: [LINKED_BRANCH] },
      });
      return Effect.gen(function* () {
        yield* writeConfig();
        yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
        yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, { name: "Parent Project" });
        yield* status(flags());
        const success = out.messages.find((m) => m.type === "success");
        expect(success?.data).toMatchObject({
          linked_project: { project_ref: LINKED_BRANCH_REF },
        });
      }).pipe(Effect.provide(layer));
    });

    describe("json/stream-json FAILURE envelope carries linked_project (CLI-2167 follow-up)", () => {
      it.effect(
        "--output-format json, branch-linked, daemon connection failure: envelope carries the full linked_project at the top level, error untouched",
        () => {
          const { layer, workdir, stdio, processControl } = setupFailureEnvelope({
            format: "json",
            branches: { ok: [LINKED_BRANCH] },
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags()).pipe(withJsonErrorHandling);
            expect(stdio.stdout).toHaveLength(1);
            const envelope = yield* machineEnvelope(stdio.stdout[0] ?? "");
            expect(envelope._tag).toBe("Error");
            expect(envelope.error).toMatchObject({ code: "StatusDbInspectError" });
            expect(envelope.linked_project).toEqual({
              project_ref: LINKED_BRANCH_REF,
              branch: "feature-x",
              parent_project_ref: LINKED_PARENT_REF,
              project_name: "Parent Project",
              org_slug: "acme",
              org_id: "org_1",
            });
            expect(Object.keys(envelope).sort()).toEqual(["_tag", "error", "linked_project"]);
            expect(processControl.exitCode).toBe(1);
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "--output-format json, degraded branch-linked (no Management API layer at all), daemon connection failure: linked_project present without a branch key",
        () => {
          const { layer, workdir, stdio } = setupFailureEnvelope({ format: "json" });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags()).pipe(withJsonErrorHandling);
            const envelope = yield* machineEnvelope(stdio.stdout[0] ?? "");
            expect(envelope.error).toMatchObject({ code: "StatusDbInspectError" });
            expect(envelope.linked_project).toEqual({
              project_ref: LINKED_BRANCH_REF,
              parent_project_ref: LINKED_PARENT_REF,
              project_name: "Parent Project",
              org_slug: "acme",
              org_id: "org_1",
            });
            expect(envelope.linked_project).not.toHaveProperty("branch");
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "--output-format json, not linked, daemon connection failure: linked_project is explicitly null, not absent",
        () => {
          const { layer, stdio } = setupFailureEnvelope({ format: "json" });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* status(flags()).pipe(withJsonErrorHandling);
            const envelope = yield* machineEnvelope(stdio.stdout[0] ?? "");
            expect(envelope.error).toMatchObject({ code: "StatusDbInspectError" });
            expect("linked_project" in envelope).toBe(true);
            expect(envelope.linked_project).toBeNull();
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "--output-format stream-json, branch-linked, daemon connection failure: the terminal error event carries linked_project",
        () => {
          const { layer, workdir, stdio } = setupFailureEnvelope({
            format: "stream-json",
            branches: { ok: [LINKED_BRANCH] },
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags()).pipe(withJsonErrorHandling);
            expect(stdio.stdout).toHaveLength(1);
            const event = yield* machineEnvelope(stdio.stdout[0] ?? "");
            expect(event.type).toBe("error");
            expect(event.error).toMatchObject({ code: "StatusDbInspectError" });
            expect(event.linked_project).toEqual({
              project_ref: LINKED_BRANCH_REF,
              branch: "feature-x",
              parent_project_ref: LINKED_PARENT_REF,
              project_name: "Parent Project",
              org_slug: "acme",
              org_id: "org_1",
            });
            expect(Object.keys(event).sort()).toEqual([
              "error",
              "linked_project",
              "timestamp",
              "type",
            ]);
          }).pipe(Effect.provide(layer));
        },
      );

      it.effect(
        "inertness guard: without machineErrorContextLayer in scope, the envelope has no linked_project key at all, and the command still fails identically",
        () => {
          // Omitting the cell from the layer graph must silently skip both the handler's
          // `Effect.serviceOption(MachineErrorContext)` write and the output layer's read.
          const { layer, workdir, stdio, processControl } = setupFailureEnvelope({
            format: "json",
            branches: { ok: [LINKED_BRANCH] },
            withMachineErrorContext: false,
          });
          return Effect.gen(function* () {
            yield* writeConfig();
            yield* writeProjectRefFile(workdir, LINKED_BRANCH_REF);
            yield* writeLinkedProjectCacheFile(workdir, LINKED_PARENT_REF, {
              name: "Parent Project",
            });
            yield* status(flags()).pipe(withJsonErrorHandling);
            expect(stdio.stdout).toHaveLength(1);
            const envelope = yield* machineEnvelope(stdio.stdout[0] ?? "");
            expect(envelope).toEqual({
              _tag: "Error",
              error: {
                code: "StatusDbInspectError",
                message: expect.stringContaining("command not found"),
              },
            });
            expect("linked_project" in envelope).toBe(false);
            expect(processControl.exitCode).toBe(1);
          }).pipe(Effect.provide(layer));
        },
      );
    });
  });
});
