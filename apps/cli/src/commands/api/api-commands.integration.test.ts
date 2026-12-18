import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import type { OperationOutput } from "@supabase/api/effect";
import {
  Cause,
  Console,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stdio,
  Tracer,
} from "effect";
import { CliOutput, Command } from "effect/cli";
import * as TestClock from "effect/testing/TestClock";

import { respondToComplete } from "../../cli/complete.ts";
import { rootCommandForFeatures } from "../../cli/root.ts";
import { ExperimentalFlag, ROOT_GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { HostedMutationConsentRequiredError } from "../../command-internal/hosted-consent/hosted-consent.errors.ts";
import { unsupportedOutputFlagMessage } from "../../command-internal/output-formats.ts";
import { ExperimentalFeatureFlagError } from "../../shared/config/experimental-feature.ts";
import { normalizeCause } from "../../shared/output/normalize-error.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import type { OutputFormat } from "../../shared/output/types.ts";
import { commandTreeFor } from "../../../tests/helpers/command-flags.ts";
import {
  VALID_REF,
  VALID_TOKEN,
  buildTestRuntime,
  mockCommandPlatformApi,
  mockCommandSettings,
  useTempWorkdir,
  withConfigEnv,
} from "../../../tests/helpers/command-mocks.ts";
import { describeHostedConsent } from "../../../tests/helpers/hosted-consent.ts";
import {
  fakeConsole,
  mockAnalytics,
  mockOutput,
  mockRuntimeInfo,
  mockStdin,
  mockTelemetryRuntime,
  mockTty,
} from "../../../tests/helpers/mocks.ts";
import {
  ApiCommandNetworkError,
  ApiCommandOperationFailedError,
  ApiCommandStatusError,
  ApiCommandUsageError,
  ApiCommandUnexpectedResponseError,
  ApiCommandWaitTimeoutError,
} from "../../command-internal/command-errors/api-command.errors.ts";
import type { ApiCommandEntry } from "./api-command.model.ts";
import { assembleInput, decodeInput, previewRequest } from "./api-command-request.ts";
import { apiCommands } from "./generated.ts";
import { readPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withApiCommands } from "./runtime.ts";
import { EventUpgradeSuggested } from "../../shared/telemetry/event-catalog.ts";
import { resolveApiCommandFeatures } from "./api-command-features.ts";

const encodeBytes = (text: string) => new TextEncoder().encode(text);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const entryOf = (path: string): ApiCommandEntry => {
  const entry = apiCommands.find((candidate) => candidate.command.join(" ") === path);
  if (entry === undefined) throw new Error(`no generated command "${path}"`);
  return entry;
};

const enable = entryOf("warehouse enable");

const ENABLE_PATH = `/v2/projects/${VALID_REF}/warehouse/enable`;
const STATUS_PATH = `/v2/projects/${VALID_REF}/warehouse/status`;
const SETUP_PATH = `/v2/projects/${VALID_REF}/warehouse/setups/current`;
const TARGET_LOOKUP_PATH = `/v1/projects/${VALID_REF}`;

const SEL = "ab".repeat(32);

const ACCEPTED = {
  data: {
    type: "warehouse_setup",
    id: SEL,
    attributes: { selection_id: SEL, status: "pending", future_field: { nested: [1, 2] } },
  },
};

const statusBody = (state: string, statusError?: string) => ({
  data: {
    type: "warehouse_setup",
    attributes: {
      selection_id: SEL,
      status: state,
      ...(statusError === undefined ? {} : { status_error: statusError }),
    },
  },
});

/** A spec-valid final read of `warehouse enable --wait`: the Warehouse setup status. */
const SETUP_STATUS = {
  data: {
    type: "warehouse_setup",
    id: SEL,
    attributes: {
      dns: { hostname: "wh.example.test", region: "us-east-1", status: "ready" },
      delete_data: false,
      setup_status: "complete",
      pipeline_id: "pipeline-1",
      steps: [
        { name: "warehouse_pipeline", status: "completed" },
        { name: "warehouse_copy", status: "completed", message: "line one\nline two" },
      ],
      tables: [
        {
          id: 16385,
          schema: "public",
          name: "orders",
          state: "live",
          lag_ms: 120,
          last_synced_at: "2026-01-01T00:00:00Z",
          copy_name: '"public"."orders"',
          replication_state: "streaming",
        },
        {
          id: 16386,
          schema: "public",
          name: "users",
          state: "live",
          copy_name: '"public"."users"',
          warehouse_size_bytes: 2048,
          replication_state: "streaming",
        },
      ],
      status: "succeeded",
      replication_state: "streaming",
    },
  },
} satisfies OperationOutput<"v2GetWarehouseSetup">;

const CONTEXT_ATTRIBUTES = {
  project_ref: VALID_REF,
  enabled: true,
  status: "degraded",
  configured_readiness: "not_ready",
  query_connectivity: "not_checked",
  observed_at: "2026-11-17T10:00:00Z",
  compute: {
    status: "available",
    region: "us-east-1",
    routing_status: "ready",
    unavailable_reason: null,
    observed_at: "2026-11-17T10:00:00Z",
  },
  lifecycle: null,
  pipeline: null,
  tables: {
    status: "available",
    unavailable_reason: null,
    observed_at: "2026-11-17T10:00:00Z",
    items: [],
    progress: null,
  },
  replication: {
    status: "unavailable",
    unavailable_reason: "observation_unavailable",
    observed_at: null,
    apply_lag: null,
  },
  capabilities: {
    context: true,
    query_explain: false,
    replication_add: false,
    replication_remove: true,
    replication_restart: true,
    table_layout_read: true,
    table_layout_update: false,
    table_resync: false,
    workload_metrics: true,
  },
} satisfies OperationOutput<"v2GetWarehouseStatus">["data"]["attributes"];
/** A `warehouse status` response: the consolidated Warehouse context. */
const CONTEXT_STATUS = {
  data: {
    type: "warehouse_context",
    id: VALID_REF,
    attributes: { ...CONTEXT_ATTRIBUTES, future_field: { retained: true } },
  },
};

/** One request the CLI sent to the stubbed Management API. */
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: unknown;
}

/** A canned API answer; a string body is sent as is, anything else as JSON. */
interface Reply {
  readonly status: number;
  readonly body?: unknown;
  /** Fails the body stream mid-read, after the status line was delivered. */
  readonly unreadable?: boolean;
  /** Delivers the status line, then a body stream that never ends. */
  readonly stalled?: boolean;
  /** Sent verbatim in place of `body`, for payloads that are not valid UTF-8. */
  readonly bytes?: Uint8Array;
  /** Rejects the request before any status line, like an unreachable host. */
  readonly unreachable?: boolean;
  /** Extra response headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

type Route = (request: Sent) => Reply;

const ok =
  (body: unknown): Route =>
  () => ({ status: 200, body });
const accepted: Route = () => ({ status: 202, body: ACCEPTED });

/** Answers the enable POST with `ACCEPTED` and each later read with the next of `reads`. */
const enableThenPoll = (reads: ReadonlyArray<Reply>): Route => {
  let read = 0;
  return (request) => {
    if (request.method === "POST") return { status: 202, body: ACCEPTED };
    const next = reads[Math.min(read, reads.length - 1)];
    read += 1;
    return next ?? { status: 200, body: {} };
  };
};

const replyOf = (reply: Reply): Response => {
  if (reply.stalled === true) {
    return new Response(new ReadableStream<Uint8Array>(), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (reply.bytes !== undefined) {
    return new Response(reply.bytes, {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }
  if (reply.unreadable === true) {
    const broken = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error("connection reset")),
    });
    return new Response(broken, {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }
  const text =
    reply.body === undefined
      ? null
      : typeof reply.body === "string"
        ? reply.body
        : encodeJson(reply.body);
  return new Response(text, {
    status: reply.status,
    headers: {
      ...(reply.body === undefined ? {} : { "content-type": "application/json" }),
      ...reply.headers,
    },
  });
};

/** Replaces `globalThis.fetch` while `body` runs: the one in-process seam under the real leaf. */
const withApi = (route: Route, sent: Array<Sent>, seen: Array<string>) => {
  const stub = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    seen.push(`${request.method} ${url.pathname}`);
    if (url.pathname === TARGET_LOOKUP_PATH) {
      return Promise.resolve(replyOf({ status: 200, body: {} }));
    }
    return request.text().then((text) => {
      const entry: Sent = {
        method: request.method,
        path: url.pathname,
        search: url.search.replace(/^\?/, ""),
        body: text === "" ? undefined : decodeJson(text),
      };
      sent.push(entry);
      const reply = route(entry);
      return reply.unreachable === true
        ? Promise.reject(new TypeError("Unable to connect"))
        : replyOf(reply);
    });
  };
  return <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = globalThis.fetch;
        globalThis.fetch = Object.assign(stub, { preconnect: previous.preconnect });
        return previous;
      }),
      () => body,
      (previous) =>
        Effect.sync(() => {
          globalThis.fetch = previous;
        }),
    );
};

const warehouseRoot = Command.make("supabase").pipe(
  Command.withSubcommands(withApiCommands([], ["warehouse"])),
  Command.withGlobalFlags(ROOT_GLOBAL_FLAGS),
);

const tempRoot = useTempWorkdir("supabase-api-commands-int-");

/** What the real root needs around a leaf that is not part of the command tree under test. */
const cliServices = (workdir: string, args: ReadonlyArray<string>) =>
  Layer.mergeAll(
    BunServices.layer,
    CliOutput.layer(textCliOutputFormatter()),
    Layer.succeed(ExperimentalFlag, false),
    mockTelemetryRuntime({ configDir: workdir }),
    mockRuntimeInfo({ cwd: workdir, homeDir: workdir }),
    Stdio.layerTest({ args: Effect.succeed(args) }),
  );

interface CliOpts {
  readonly yes?: boolean;
  readonly route: Route;
  /** Whether an access token is configured; defaults to true. */
  readonly token?: boolean;
  readonly root?: typeof warehouseRoot;
  readonly analytics?: ReturnType<typeof mockAnalytics>;
  /**
   * The Output layer's resolved format; defaults to `text`. A failure under `json` or
   * `stream-json` is reported on the output and the run succeeds, so tests of machine output say
   * so and read `out.failures`.
   */
  readonly outputFormat?: OutputFormat;
  /** Whether stdout is a terminal; defaults to a pipe. */
  readonly stdoutIsTty?: boolean;
  /** Runs on an interactive terminal that answers the consent prompt with these responses. */
  readonly confirmResponses?: ReadonlyArray<boolean>;
}

/**
 * Runs `argv` through the real parser and the real generated leaf; only `globalThis.fetch` is
 * stubbed. `run` still needs the test runtime layers (see {@link setup}).
 */
const execute = (argv: ReadonlyArray<string>, opts: CliOpts) => {
  const args = [...argv, `--remote=${VALID_REF}`, ...(opts.yes === true ? ["--yes"] : [])];
  const sent: Array<Sent> = [];
  const seen: Array<string> = [];
  const run = withConfigEnv(
    opts.token === false
      ? { SUPABASE_ACCESS_TOKEN: "", SUPABASE_NO_KEYRING: "1", SUPABASE_HOME: tempRoot.current }
      : { SUPABASE_ACCESS_TOKEN: VALID_TOKEN, SUPABASE_NO_KEYRING: "1" },
    Command.runWith(opts.root ?? warehouseRoot, { version: "0.0.0-test" })(args),
  ).pipe(withApi(opts.route, sent, seen));
  return { args, sent, seen, run };
};

const setup = (argv: ReadonlyArray<string>, opts: CliOpts) => {
  const interactive = opts.confirmResponses !== undefined;
  const stdoutIsTty = opts.stdoutIsTty ?? interactive;
  const format = opts.outputFormat ?? "text";
  const out = mockOutput({
    format,
    interactive: stdoutIsTty && format === "text",
    ...(interactive ? { promptConfirmResponses: opts.confirmResponses } : {}),
  });
  const { args, sent, seen, run } = execute(argv, opts);
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: mockCommandPlatformApi({ response: { status: 200, body: {} } }),
      ...(opts.analytics === undefined ? {} : { analytics: opts.analytics }),
      cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      tty: mockTty({ stdinIsTty: interactive, stdoutIsTty }),
      stdin: mockStdin(false),
      cliArgs: args,
    }),
    cliServices(tempRoot.current, args),
  );
  return { args, out, sent, seen, run: run.pipe(Effect.provide(layer)) };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) ? Exit.findErrorOption(exit).pipe(Option.getOrUndefined) : undefined;

const bodiesOf = (sent: ReadonlyArray<Sent>) => sent.map((request) => request.body);

/** A polling task message for `status`; the elapsed time moves with the controlled clock. */
const statusMessage = (polling: string, status: string): RegExp =>
  new RegExp(`^${polling} \\(status: ${status}, \\d+[sm]\\)$`);

const driveClock = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(Effect.forever(TestClock.adjust("2 seconds")), Fiber.await(fiber));

const running: Reply = { status: 200, body: statusBody("running") };
const succeeded: Reply = { status: 200, body: statusBody("succeeded") };

/**
 * A `warehouse enable --wait` over `reads`, advanced a second at a time. `times` fills with the
 * controlled-clock second at which each read reached the API.
 */
const readTimes = (reads: ReadonlyArray<Reply>) => {
  const route = enableThenPoll(reads);
  const times: Array<number> = [];
  let now = () => 0;
  const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
    outputFormat: "json",
    yes: true,
    route: (request) => {
      if (request.method === "GET") times.push(now());
      return route(request);
    },
  });
  const drive = Effect.gen(function* () {
    const clock = yield* TestClock.testClockWith(Effect.succeed);
    now = () => clock.currentTimeMillisUnsafe() / 1000;
    const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.yieldNow.pipe(
      Effect.repeat({ until: () => times.length > 0 || fiber.pollUnsafe() !== undefined }),
    );
    yield* TestClock.adjust("1 second").pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined }),
    );
    yield* Fiber.join(fiber);
  });
  return { out, times, run, drive };
};

describe("generated warehouse commands", () => {
  describe("incremental replication", () => {
    it.effect.each(["add", "remove", "resync"])(
      "%s sends one literal selector and preserves the immediate API result",
      (action) => {
        const type =
          action === "resync" ? "warehouse_replication_resync" : "warehouse_replication_change";
        const attributes =
          action === "resync"
            ? {
                pipeline_id: "101",
                tables: [{ table_id: 42, new_state: { name: "queued" } }],
                application_status: "reset",
              }
            : {
                pipeline_id: "101",
                application_status: "restart_requested",
                tables: [],
                changed: true,
              };
        const body = { data: { type, id: "101", attributes } };
        const selector = { schema: "sales.*", table: 'Orders "2026"' };
        const { sent, out, run } = setup(
          [
            "warehouse",
            "replication",
            action,
            "--schema",
            selector.schema,
            "--table",
            selector.table,
            "--output-format",
            "json",
          ],
          { yes: true, route: () => ({ status: 202, body }), outputFormat: "json" },
        );
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toEqual([
            {
              method: "POST",
              path: `/v2/projects/${VALID_REF}/warehouse/replication/${action}`,
              search: "",
              body: { data: { type, attributes: selector } },
            },
          ]);
          expect(decodeJson(out.stdoutText)).toEqual(body);
        });
      },
    );

    it.effect.each(["add", "remove"])("%s leaves schema expansion to the server", (action) => {
      const { sent, run } = setup(["warehouse", "replication", action, "--schema", "public"], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          { data: { type: "warehouse_replication_change", attributes: { schema: "public" } } },
        ]);
      });
    });

    it.effect("sends a schema cleanup and preserves its receipt", () => {
      const operationId = "22c13786-9643-43da-9345-b8560911b519";
      const cleanup = {
        operation_id: operationId,
        status: "pending",
        file_reclamation: "deferred",
      };
      const body = {
        data: { type: "warehouse_replication_change", id: "101", attributes: { cleanup } },
      };
      const { sent, out, run } = setup(
        [
          "warehouse",
          "replication",
          "remove",
          "--schema",
          "bench",
          "--delete-data",
          "--operation-id",
          operationId,
        ],
        { yes: true, outputFormat: "json", route: () => ({ status: 202, body }) },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toStrictEqual([
          {
            data: {
              type: "warehouse_replication_change",
              attributes: { schema: "bench", delete_data: true, operation_id: operationId },
            },
          },
        ]);
        expect(decodeJson(out.stdoutText)).toStrictEqual(body);
      });
    });

    it.effect("previews the scoped drop without sending a mutation", () => {
      const { sent, out, run } = setup(
        ["warehouse", "replication", "remove", "--schema", "bench", "--delete-data", "--dry-run"],
        { outputFormat: "json", route: accepted },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toStrictEqual([]);
        expect(decodeJson(out.stdoutText)).toMatchObject({
          method: "POST",
          body: {
            data: {
              type: "warehouse_replication_change",
              attributes: { schema: "bench", delete_data: true },
            },
          },
        });
      });
    });

    it.effect.each(["--idempotency-key=key", "--expected-revision=1", "--wait", "--timeout=10s"])(
      "rejects resync %s before a request",
      (flag) => {
        const { console, calls } = fakeConsole();
        const { sent, run } = setup(
          ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders", flag],
          { yes: true, route: accepted },
        );
        return Effect.gen(function* () {
          const exit = yield* run.pipe(
            Effect.provideService(Console.Console, console),
            Effect.exit,
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(calls.join("\n")).toContain(flag.split("=")[0]);
          expect(sent).toEqual([]);
        });
      },
    );

    it.effect(
      "shows rebuild effects and local preview in resync help without server operation flags",
      () => {
        const { console, calls } = fakeConsole();
        const { sent, run } = setup(["warehouse", "replication", "resync", "--help"], {
          route: accepted,
        });
        return Effect.gen(function* () {
          yield* run.pipe(Effect.provideService(Console.Console, console));
          const help = calls.join("\n");
          expect(help).toContain("deleted and rebuilt");
          expect(help).toContain("interrupts replication for other tables");
          expect(help).toContain("--schema");
          expect(help).toContain("--table");
          expect(help).toContain("--dry-run");
          for (const flag of ["--idempotency-key", "--expected-revision", "--wait", "--timeout"])
            expect(help).not.toContain(flag);
          expect(sent).toEqual([]);
        });
      },
    );

    it.effect("does not replay a resync after an uncertain server failure", () => {
      const { sent, run } = setup(
        ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders"],
        {
          yes: true,
          route: () => ({
            status: 503,
            body: {
              error: {
                code: "warehouse_setup_unavailable",
                message:
                  "The table may have been reset. Inspect its state before repeating the request.",
              },
            },
          }),
        },
      );
      return Effect.gen(function* () {
        const exit = yield* run.pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(sent).toHaveLength(1);
      });
    });

    it.effect("points an unexplained 5xx on a mutation at the status command", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status: 502, bytes: encodeBytes("<html>Bad Gateway</html>") }),
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandStatusError);
        expect(failure).toMatchObject({
          suggestion: `The request may have reached the API. Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(sent).toHaveLength(1);
      });
    });

    it.effect.each([404, 409])(
      "points an unexplained %i on a mutation at the status command",
      (status) => {
        const { run } = setup(["warehouse", "enable", "--schema", "public"], {
          yes: true,
          route: () => ({ status, body: { error: { code: "conflict", message: "no" } } }),
        });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandStatusError);
          expect(failure).toMatchObject({
            status,
            suggestion: `Check the current state with \`supabase warehouse status --remote=${VALID_REF}\`.`,
          });
        });
      },
    );
  });

  describe("warehouse replication restart", () => {
    const argv = ["warehouse", "replication", "restart"];
    const response = {
      data: {
        type: "warehouse_replication_restart",
        id: "pipeline-1",
        attributes: {
          pipeline_id: "pipeline-1",
          action: "start",
          application_status: "accepted",
          pipeline_status_before: "stopped",
        },
      },
    };

    it.effect("sends one restart and returns acceptance without polling old readiness", () => {
      const { sent, out, run } = setup(argv, {
        yes: true,
        route: () => ({ status: 202, body: response }),
        outputFormat: "json",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([
          {
            method: "POST",
            path: `/v2/projects/${VALID_REF}/warehouse/replication/restart`,
            search: "",
            body: undefined,
          },
        ]);
        expect(decodeJson(out.stdoutText)).toEqual(response);
      });
    });

    it.effect("does not retry an uncertain restart", () => {
      const { sent, run } = setup(argv, {
        yes: true,
        route: () => ({
          status: 503,
          body: { message: "Inspect pipeline state before retrying." },
        }),
      });
      return Effect.gen(function* () {
        expect(Exit.isFailure(yield* Effect.exit(run))).toBe(true);
        expect(sent).toHaveLength(1);
      });
    });

    it.effect("rejects --wait without sending a request", () => {
      const { sent, run } = setup([...argv, "--wait"], { yes: true, route: accepted });
      return Effect.gen(function* () {
        expect(Exit.isFailure(yield* Effect.exit(run))).toBe(true);
        expect(sent).toEqual([]);
      });
    });
  });

  describe("consolidated warehouse status", () => {
    it.effect("escapes control characters in a non-JSON success body as text", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok("\u001b[31mred\nsecond\u0007 line\n"),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe("\\u001b[31mred\nsecond\\u0007 line\n");
      });
    });

    it.effect("fails a non-JSON success body as json instead of writing it to stdout", () => {
      const { out, run } = setup(["warehouse", "status", "--output-format", "json"], {
        route: ok("\u001b[31mred\nsecond\n"),
        outputFormat: "json",
      });
      return Effect.gen(function* () {
        yield* run;

        expect(out.failures).toMatchObject([{ code: "ApiCommandUnexpectedResponseError" }]);
        expect(out.stdoutText).toBe("");
      });
    });

    it.effect.each([
      {
        name: "invalid UTF-8",
        bytes: Uint8Array.of(...encodeBytes('{"data":"'), 0xff, 0x22, 0x7d),
      },
      {
        name: "a leading BOM",
        bytes: Uint8Array.of(0xef, 0xbb, 0xbf, ...encodeBytes('{"data":1}')),
      },
    ])("fails a success body with $name as json instead of writing it", ({ bytes }) => {
      const { out, run } = setup(["warehouse", "status", "--output-format", "json"], {
        route: () => ({ status: 200, bytes }),
        outputFormat: "json",
      });
      return Effect.gen(function* () {
        yield* run;

        expect(out.failures).toMatchObject([{ code: "ApiCommandUnexpectedResponseError" }]);
        expect(out.stdoutText).toBe("");
      });
    });

    it.effect("labels configured readiness and unavailable observations in terminal output", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok(CONTEXT_STATUS),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toMatch(/Enabled\s+yes/);
        expect(out.stdoutText).toMatch(/Configured readiness\s+not_ready/);
        expect(out.stdoutText).toMatch(/Query connectivity\s+not_checked/);
        expect(out.stdoutText).toMatch(/Status\s+unavailable/);
        expect(out.stdoutText).toMatch(/Unavailable reason\s+observation_unavailable/);
        expect(out.stdoutText).toMatch(/Replication add\s+no/);
        expect(out.stdoutText).toMatch(/Replication remove\s+yes/);
        expect(out.stdoutText).toMatch(/Observed at\s+2026-11-17T10:00:00Z/);
      });
    });

    it.effect("shows runtime diagnostics beside last-known table errors and progress", () => {
      const response = {
        data: {
          ...CONTEXT_STATUS.data,
          attributes: {
            ...CONTEXT_ATTRIBUTES,
            pipeline: {
              id: "pipeline-1",
              status: "failed",
              diagnostic: {
                code: "process_exited",
                message: "The pipeline process exited unsuccessfully.",
              },
              observed_at: CONTEXT_ATTRIBUTES.observed_at,
              unavailable_reason: null,
            },
            tables: {
              ...CONTEXT_ATTRIBUTES.tables,
              progress: {
                observation: "last_known",
                selected: 1,
                queued: 0,
                copying_table: 0,
                copied_table: 0,
                following_wal: 0,
                error: 1,
                unknown: 0,
              },
              items: [
                {
                  id: 16385,
                  schema: "public",
                  name: "orders",
                  replication_state: "error",
                  state_observation: "last_known",
                  sync_lag: null,
                  error: {
                    reason: "The table layout could not be applied.",
                    solution: "Inspect the saved layout.",
                    retry_policy: { policy: "manual_retry" },
                  },
                },
              ],
            },
          },
        },
      };
      const { out, run } = setup(["warehouse", "status"], {
        route: ok(response),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toContain("process_exited");
        expect(out.stdoutText).toContain("The table layout could not be applied.");
        expect(out.stdoutText).toContain("manual_retry");
        expect(out.stdoutText).toMatch(/Observation\s+last_known/);
        expect(out.stdoutText).toMatch(/Selected\s+1/);
      });
    });

    it.effect("lists every table of a large warehouse in terminal output", () => {
      const items = Array.from({ length: 12 }, (_, index) => ({
        id: 20000 + index,
        schema: "public",
        name: `table_${index}`,
        error: null,
        state_observation: "current" as const,
        replication_state: index === 0 ? ("error" as const) : ("following_wal" as const),
        sync_lag:
          index === 1
            ? {
                active: true,
                feedback_age_ms: 5,
                flush_lag_bytes: 2048,
                flush_lag_ms: 120,
                wal_status: "reserved" as const,
                write_lag_ms: 80,
              }
            : null,
      })) satisfies OperationOutput<"v2GetWarehouseStatus">["data"]["attributes"]["tables"]["items"];
      const { out, run } = setup(["warehouse", "status"], {
        route: ok({
          data: {
            ...CONTEXT_STATUS.data,
            attributes: { ...CONTEXT_ATTRIBUTES, tables: { ...CONTEXT_ATTRIBUTES.tables, items } },
          },
        }),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toMatch(
          /ID\s+20000\n\s+Schema\s+public\n\s+Name\s+table_0\n\s+Error\s+-\n\s+State observation\s+current\n\s+Replication state\s+error\n/,
        );
        for (const item of items) expect(out.stdoutText).toContain(String(item.id));
        expect(out.stdoutText).not.toContain("omitted");
      });
    });
  });

  describe("warehouse tables list", () => {
    const tablesPath = `/v2/projects/${VALID_REF}/warehouse/tables`;
    const table = (attributes: Readonly<Record<string, unknown>>) => ({
      type: "warehouse_table",
      attributes: { schema: "public", ...attributes, observed_at: "2026-11-17T10:00:00Z" },
    });
    const body = {
      data: [
        {
          id: "16385",
          ...table({
            name: "orders",
            warehouse_name: '"public"."orders"',
            status: "live",
            replication_state: "following_wal",
            lag_ms: 120,
            replication_feedback: {
              source: "pipeline_apply",
              active: true,
              wal_status: "reserved",
              write_lag_ms: 80,
              flush_lag_ms: 120,
              flush_lag_bytes: 2048,
              feedback_age_ms: 5,
            },
          }),
        },
        {
          id: "16402",
          ...table({
            name: "events",
            warehouse_name: '"public"."events"',
            status: "syncing",
            replication_state: "copying_table",
            lag_ms: null,
            replication_feedback: null,
          }),
        },
      ],
    };

    it.effect("lists tables in one row each with replication feedback in a block below", () => {
      const { out, sent, run } = setup(["warehouse", "tables", "list"], {
        route: ok(body),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([{ method: "GET", path: tablesPath, search: "", body: undefined }]);
        expect(out.stdoutText).toMatch(/16385\s.*orders.*live.*following_wal.*120/);
        expect(out.stdoutText).toMatch(/16402\s.*events.*syncing.*copying_table/);
        expect(out.stdoutText).toMatch(/Warehouse table 16385\n[\s\S]*Source\s+pipeline_apply/);
        expect(out.stdoutText).toMatch(/Feedback age ms\s+5/);
        expect(out.stdoutText).toMatch(/Warehouse table 16402\n\s+Replication feedback\s+-\n/);
      });
    });
  });
  describe("warehouse inspect query-stats", () => {
    const argv = ["warehouse", "inspect", "query-stats"];
    const attributes = {
      project_ref: VALID_REF,
      metric: "query_duration_p95",
      unit: "seconds",
      aggregation: "p95",
      definition:
        "Executor duration through terminal outcome, including assignment wait and streaming.",
      requested: { metric: "query_duration_p95", start: 1795000000, end: 1795001800 },
      effective: { start: 1795000000, end: 1795001800, step: 60, rate_window_seconds: 300 },
      scrape_interval_seconds: 60,
      last_sample_at: 1795001740,
      availability: "partial",
      series: [
        {
          labels: { method: "DoGet", status: "ok" },
          points: [
            { timestamp: 1795001740, value: 0.2 },
            { timestamp: 1795001800, value: null },
          ],
          coverage: { returned_points: 1, expected_points: 2 },
        },
      ],
    } satisfies OperationOutput<"v2GetWarehouseQueryStats">["data"][number]["attributes"];
    const response = {
      data: [
        {
          type: "warehouse_metric",
          id: "query_duration_p95",
          attributes: { ...attributes, future_observation: { reason: null } },
        },
      ],
    };

    it.effect("shows the last 10 samples of a long series with an omission notice", () => {
      const points = Array.from({ length: 12 }, (_, index) => ({
        timestamp: 1795001000 + index * 60,
        value: 1001 + index,
      }));
      const [first] = response.data;
      const [firstSeries] = attributes.series;
      const { out, run } = setup(argv, {
        route: ok({
          data: [
            {
              ...first,
              attributes: {
                ...first?.attributes,
                series: [
                  {
                    ...firstSeries,
                    points,
                    coverage: { returned_points: 12, expected_points: 12 },
                  },
                ],
              },
            },
          ],
        }),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toContain(
          "Showing last 10 of 12 samples; 2 omitted; use --output-format json for all samples.",
        );
        expect(out.stdoutText).not.toContain("1001");
        expect(out.stdoutText).not.toContain("1002");
        expect(out.stdoutText).toContain("1003");
        expect(out.stdoutText).toContain("1012");
      });
    });

    it.effect.each([
      { name: "terminal default", flags: [] },
      { name: "explicit text on a terminal", flags: ["--output-format", "text"] },
    ])("shows ranges, dimensions, and sample values with $name", ({ flags }) => {
      const { out, run } = setup([...argv, ...flags], {
        route: ok(response),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toContain("query_duration_p95");
        expect(out.stdoutText).toContain("partial");
        expect(out.stdoutText).toMatch(/Requested[\s\S]*2026-11-18T11:06:40Z/);
        expect(out.stdoutText).toMatch(/Effective[\s\S]*Rate window seconds\s+300/);
        expect(out.stdoutText).toMatch(/Method\s+DoGet/);
        expect(out.stdoutText).toMatch(/2026-11-18T11:35:40Z\s*[|│]?\s*0\.2/);
        expect(out.stdoutText).toMatch(/2026-11-18T11:36:40Z\s*[|│]?\s*-/);
        expect(out.stdoutText.trimStart().startsWith("{")).toBe(false);
      });
    });
  });
  describe("warehouse inspect capacity", () => {
    const argv = ["warehouse", "inspect", "capacity"];
    const attributes = {
      project_ref: VALID_REF,
      metric: "activation_duration_p95",
      unit: "seconds",
      aggregation: "p95",
      definition: "Activation duration by kind and result.",
      requested: { metric: "activation_duration_p95", start: 1795000000, end: 1795001800 },
      effective: { start: 1795000000, end: 1795001800, step: 60, rate_window_seconds: 300 },
      scrape_interval_seconds: 60,
      last_sample_at: 1795001740,
      availability: "partial",
      series: [
        {
          labels: { kind: "cold", result: "success" },
          points: [
            { timestamp: 1795001740, value: 0.2 },
            { timestamp: 1795001800, value: null },
          ],
          coverage: { returned_points: 1, expected_points: 2 },
        },
        {
          labels: { kind: "warm", result: "success" },
          points: [{ timestamp: 1795001800, value: 0.01 }],
          coverage: { returned_points: 1, expected_points: 2 },
        },
      ],
    } satisfies OperationOutput<"v2GetWarehouseCapacity">["data"][number]["attributes"];
    const response = {
      data: [
        {
          type: "warehouse_metric",
          id: "activation_duration_p95",
          attributes: { ...attributes, future_observation: { reason: null } },
        },
      ],
    };

    it.effect(
      "renders both capacity series, their dimensions, unit, availability, and null sample",
      () => {
        const { out, run } = setup(argv, { route: ok(response), stdoutIsTty: true });
        return Effect.gen(function* () {
          yield* run;
          expect(out.stdoutText).toMatch(/Kind\s+cold/);
          expect(out.stdoutText).toMatch(/Kind\s+warm/);
          expect(out.stdoutText.match(/Result\s+success/g)).toHaveLength(2);
          expect(out.stdoutText).toMatch(/\bUNIT\b[\s\S]*\bseconds\b/);
          expect(out.stdoutText).toMatch(/\bAVAILABILITY\b[\s\S]*\bpartial\b/);
          expect(out.stdoutText).toMatch(/2026-11-18T11:36:40Z\s*[|│]?\s*-/);
          expect(out.stdoutText).toMatch(/2026-11-18T11:36:40Z\s*[|│]?\s*0\.01/);
        });
      },
    );
  });
  describe("warehouse tables get", () => {
    const tablePath = `/v2/projects/${VALID_REF}/warehouse/tables/16385`;
    const body = {
      data: {
        id: "16385",
        type: "warehouse_table",
        attributes: {
          schema: "public",
          name: "orders",
          warehouse_name: '"public"."orders"',
          status: "live",
          replication_state: "following_wal",
          lag_ms: 120,
          observed_at: "2026-11-17T10:00:00Z",
          replication_feedback: {
            source: "pipeline_apply",
            active: true,
            wal_status: "reserved",
            write_lag_ms: 80,
            flush_lag_ms: 120,
            flush_lag_bytes: 2048,
            feedback_age_ms: 5,
          },
        },
      },
    };

    it.effect(
      "requests the table by OID and renders its attributes and replication feedback",
      () => {
        const { out, sent, run } = setup(["warehouse", "tables", "get", "16385"], {
          route: ok(body),
          stdoutIsTty: true,
        });
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toEqual([{ method: "GET", path: tablePath, search: "", body: undefined }]);
          expect(out.stdoutText).toMatch(/Warehouse table/);
          expect(out.stdoutText).toMatch(/Name\s+orders/);
          expect(out.stdoutText).toMatch(/Replication state\s+following_wal/);
          expect(out.stdoutText).toMatch(/Replication feedback\n\s+Source\s+pipeline_apply/);
          expect(out.stdoutText).toMatch(/Flush lag bytes\s+2048/);
        });
      },
    );

    it.effect("asks for a positive integer instead of showing the id pattern", () => {
      const { sent, run } = setup(["warehouse", "tables", "get", "abc"], { route: ok(body) });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toMatchObject({
          message: "The request is not valid: <table-id>: Expected a positive integer",
        });
        expect(sent).toEqual([]);
      });
    });

    it.effect.each(["", ".."])(
      "rejects the table id %j as a usage error and sends nothing",
      (value) => {
        const { sent, run } = setup(["warehouse", "tables", "get", value], { route: ok(body) });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandUsageError);
          expect(failure).toMatchObject({ message: '<table-id> must not be empty, "." or "..".' });
          expect(sent).toEqual([]);
        });
      },
    );
  });
  describe("warehouse tables layout get", () => {
    const layoutPath = `/v2/projects/${VALID_REF}/warehouse/tables/16385/layout`;
    const body = {
      data: {
        id: "16385",
        type: "warehouse_table_layout",
        attributes: {
          schema: "public",
          name: "events",
          desired: {
            sort_by: null,
            partition_by: [{ column: "account_id", transform: { kind: "bucket", count: 16 } }],
          },
          observation_status: "observed",
          observed: {
            sort_by: [{ expression: '"created_at"', direction: "DESC", nulls: "NULLS_LAST" }],
            partition_by: [{ column: "account_id", transform: "bucket(16)" }],
            observed_at: "2026-11-18T09:30:00.123456Z",
          },
        },
      },
    };

    it.effect("renders unmanaged desired sorting beside the observed catalog layout", () => {
      const { out, sent, run } = setup(["warehouse", "tables", "layout", "get", "16385"], {
        route: ok(body),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([{ method: "GET", path: layoutPath, search: "", body: undefined }]);
        expect(out.stdoutText).toMatch(/^Warehouse table layout\n/);
        expect(out.stdoutText).toMatch(/Desired\n\s+Sort by\s+-\n/);
        expect(out.stdoutText).toMatch(/Column\s+account_id[\s\S]*Kind\s+bucket[\s\S]*Count\s+16/);
        expect(out.stdoutText).toMatch(/Observation status\s+observed/);
        expect(out.stdoutText).toMatch(/account_id \| bucket\(16\)/);
        expect(out.stdoutText).toMatch(/Observed at\s+2026-11-18T09:30:00\.123456Z/);
      });
    });
  });
  describe("warehouse tables layout update", () => {
    const argv = ["warehouse", "tables", "layout", "update", "16385"];
    const layoutPath = `/v2/projects/${VALID_REF}/warehouse/tables/16385/layout`;
    const body = {
      data: {
        type: "warehouse_table_layout",
        attributes: { sort_by: { kind: "primary_key" }, partition_by: [] },
      },
    };

    it.effect.each([
      { flags: [], reset: {} },
      { flags: ["--reset-table"], reset: { reset_table: true } },
      { flags: ["--reset-table", "false"], reset: { reset_table: false } },
    ])(
      "sends a layout file with reset option $flags and prints the full API response",
      ({ flags, reset }) => {
        const response = {
          data: {
            type: "warehouse_table_layout",
            id: "16385",
            attributes: {
              pipeline_id: "pipeline-1",
              schema: "public",
              name: "events",
              desired: body.data.attributes,
              application_status: "waiting_for_start",
              reset_table: reset.reset_table ?? false,
              observation_status: "not_requested",
              observed: null,
              future_state: { reason: null },
            },
          },
        };
        const file = `${tempRoot.current}/layout.json`;
        const { sent, out, run } = setup([...argv, "--file", file, ...flags], {
          outputFormat: "json",
          yes: true,
          route: () => ({ status: 202, body: response }),
        });
        return Effect.gen(function* () {
          yield* (yield* FileSystem.FileSystem).writeFileString(file, encodeJson(body));
          yield* run;
          expect(sent).toEqual([
            {
              method: "PATCH",
              path: layoutPath,
              search: "",
              body: { data: { ...body.data, attributes: { ...body.data.attributes, ...reset } } },
            },
          ]);
          expect(decodeJson(out.stdoutText)).toEqual(response);
        }).pipe(Effect.provide(BunServices.layer));
      },
    );

    it.effect(
      "previews unmanaged sorting while preserving omitted settings without sending a request",
      () => {
        const clear = { data: { type: "warehouse_table_layout", attributes: { sort_by: null } } };
        const { sent, out, run } = setup([...argv, "--body", encodeJson(clear), "--dry-run"], {
          outputFormat: "json",
          route: accepted,
        });
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toEqual([]);
          expect(decodeJson(out.stdoutText)).toEqual({
            method: "PATCH",
            path: layoutPath,
            query: {},
            headers: {},
            body: clear,
          });
        });
      },
    );

    it.effect("sends the JSON values of --sort-by and --partition-by in the envelope", () => {
      const { sent, run } = setup(
        [...argv, "--sort-by", '{"kind":"none"}', "--partition-by", "[]"],
        { yes: true, route: accepted },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          {
            data: {
              type: "warehouse_table_layout",
              attributes: { sort_by: { kind: "none" }, partition_by: [] },
            },
          },
        ]);
      });
    });

    it.effect("accepts every displayed layout JSON example through the parser", () => {
      const examples = entryOf("warehouse tables layout update").examples ?? [];
      const expected = [
        {
          partition_by: [{ column: "event_at", transform: { kind: "day" } }],
          sort_by: {
            kind: "columns",
            columns: [
              { name: "tenant_id", direction: "asc" },
              { name: "event_at", direction: "desc", nulls: "last" },
            ],
          },
        },
        { partition_by: [{ column: "tenant_id", transform: { kind: "bucket", count: 8 } }] },
        { partition_by: [], sort_by: { kind: "none" } },
        { partition_by: null, sort_by: null },
      ];
      expect(examples).toHaveLength(expected.length);
      return Effect.gen(function* () {
        for (const [index, example] of examples.entries()) {
          const args =
            example.command
              .replace(/^supabase /, "")
              .replace("<table-id>", "16385")
              .match(/'[^']*'|\S+/g)
              ?.map((token) => token.replace(/^'|'$/g, "")) ?? [];
          const preview = args.includes("--dry-run");
          const { sent, out, run } = setup(args, {
            outputFormat: "json",
            yes: true,
            route: accepted,
          });
          yield* run;
          const body = preview
            ? (yield* Schema.decodeEffect(
                Schema.fromJsonString(Schema.Struct({ body: Schema.Unknown })),
              )(out.stdoutText)).body
            : sent[0]?.body;
          expect(body).toEqual({
            data: { type: "warehouse_table_layout", attributes: expected[index] },
          });
          expect(sent).toHaveLength(preview ? 0 : 1);
        }
      });
    });

    it.effect.each([
      {
        name: "an invalid nested value",
        flag: "--sort-by",
        value: { kind: "columns", columns: [{ name: "a", direction: "sideways" }] },
        issue: '--sort-by /columns/0/direction: Expected "asc" | "desc"',
      },
      {
        name: "a missing key of the selected variant",
        flag: "--sort-by",
        value: { kind: "columns" },
        issue: "--sort-by /columns: Missing key",
      },
      {
        name: "a missing key with only --partition-by supplied",
        flag: "--partition-by",
        value: [{ column: "event_at" }],
        issue: "--partition-by /0/transform: Missing key",
      },
      {
        name: "a missing bucket count with only --partition-by supplied",
        flag: "--partition-by",
        value: [{ column: "tenant_id", transform: { kind: "bucket" } }],
        issue: "--partition-by /0/transform/count: Missing key",
      },
    ])("reports only the selected variant's issue for $name in $flag", ({ flag, value, issue }) => {
      const { sent, run } = setup([...argv, flag, encodeJson(value), "--dry-run"], {
        route: accepted,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        expect(failure).toMatchObject({ message: `The request is not valid: ${issue}` });
        expect(sent).toEqual([]);
      });
    });

    it.effect("keeps a JSON null from --sort-by as unmanaged sorting", () => {
      const { sent, out, run } = setup([...argv, "--sort-by", "null", "--dry-run"], {
        outputFormat: "json",
        route: accepted,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([]);
        expect(decodeJson(out.stdoutText)).toMatchObject({
          body: { data: { attributes: { sort_by: null } } },
        });
      });
    });

    it.effect("lets a JSON flag replace only its own field of --body", () => {
      const { sent, run } = setup([...argv, "--body", encodeJson(body), "--sort-by", "null"], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          {
            data: {
              type: "warehouse_table_layout",
              attributes: { sort_by: null, partition_by: [] },
            },
          },
        ]);
      });
    });

    it.effect("rejects --sort-by text that is not JSON, naming the flag, and sends nothing", () => {
      const { sent, run } = setup([...argv, "--sort-by", "{"], { yes: true, route: accepted });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        expect(failure).toMatchObject({ message: "--sort-by is not valid JSON." });
        expect(sent).toEqual([]);
      });
    });

    it.effect("rejects a --sort-by value outside the field schema before consent", () => {
      const { sent, run } = setup([...argv, "--sort-by", '{"kind":"bogus"}'], {
        route: accepted,
      });
      return Effect.gen(function* () {
        expect(failureOf(yield* Effect.exit(run))).toBeInstanceOf(ApiCommandUsageError);
        expect(sent).toEqual([]);
      });
    });

    it.effect(
      "reports an unexpected key of a --sort-by value as one escaped JSON pointer segment",
      () => {
        const { sent, run } = setup([...argv, "--sort-by", '{"kind":"none","nulls/first":true}'], {
          yes: true,
          route: accepted,
        });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandUsageError);
          expect(failure).toMatchObject({
            message: expect.stringContaining("--sort-by /nulls~1first: "),
          });
          expect(sent).toEqual([]);
        });
      },
    );

    it.effect.each([
      { flags: ["--reset-table"] },
      { flags: ["--reset-table", "--dry-run"] },
      { flags: [] },
    ])(
      "rejects a patch with neither --sort-by nor --partition-by ($flags) and sends nothing",
      ({ flags }) => {
        const { sent, run } = setup([...argv, ...flags], { yes: true, route: accepted });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandUsageError);
          expect(failure).toMatchObject({
            message: "Pass at least one of --sort-by, --partition-by",
            suggestion: "Pass one of the flags, or include one of the fields in --body/--file.",
          });
          expect(sent).toEqual([]);
        });
      },
    );

    it.effect.each([
      {
        name: "a table id that is not a positive integer",
        argv: ["warehouse", "tables", "layout", "update", "abc", "--sort-by", "null"],
        named: "<table-id>",
        raw: '["table_id"]',
      },
      {
        name: "a --partition-by value outside the field schema",
        argv: [...argv, "--partition-by", '{"column":1}'],
        named: "--partition-by",
        raw: '["partition_by"]',
      },
    ])("names the flag or argument for $name, once", ({ argv: invalid, named, raw }) => {
      const { sent, run } = setup(invalid, { yes: true, route: accepted });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        const { message } = failure as ApiCommandUsageError;
        expect(message).toContain(`${named}: `);
        expect(message.split(named).length - 1).toBe(1);
        expect(message).not.toContain(raw);
        expect(sent).toEqual([]);
      });
    });

    it.effect("rejects a non-boolean reset before making a hosted request", () => {
      const reset = {
        data: {
          type: "warehouse_table_layout",
          attributes: { sort_by: null, reset_table: "true" },
        },
      };
      const { sent, run } = setup([...argv, "--body", encodeJson(reset)], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        expect(failure).toMatchObject({
          message: expect.stringContaining("--reset-table: Expected boolean"),
        });
        expect(sent).toEqual([]);
      });
    });
  });
  describe("warehouse connection", () => {
    const connectionPath = `/v2/projects/${VALID_REF}/warehouse/connection`;
    const host = `${VALID_REF}.warehouse.example.invalid`;
    const connection = (attributes: Readonly<Record<string, unknown>>) => ({
      data: {
        type: "warehouse_connection",
        id: VALID_REF,
        attributes: {
          project_ref: VALID_REF,
          observed_at: "2026-11-17T10:00:00Z",
          protocol: "arrow_flight_sql",
          tls_required: true,
          authentication: {
            method: "database_username_password",
            credential_source: "source_project_database",
            default_username: "postgres",
            password_guidance:
              "Use the same password as this role in the source Supabase database. For postgres, use the project's database password.",
            required_membership: "supabase_warehouse_reader",
          },
          access_mode: "read_only",
          query_connectivity: "not_checked",
          ...attributes,
        },
      },
    });

    it.effect("prints the endpoint and source database login guidance from a single read", () => {
      const body = connection({
        status: "available",
        unavailable_reason: null,
        endpoint: `grpc+tls://${host}:443`,
        host,
        port: 443,
        region: "eu-central-1",
        routing_status: "ready",
      });
      const { out, sent, run } = setup(["warehouse", "connection"], {
        route: ok(body),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([
          { method: "GET", path: connectionPath, search: "", body: undefined },
        ]);
        expect(out.stdoutText).toMatch(/^Warehouse connection$/m);
        expect(out.stdoutText).toMatch(/Status\s+available/);
        expect(out.stdoutText).toContain(`grpc+tls://${host}:443`);
        expect(out.stdoutText).toMatch(/TLS required\s+yes/);
        expect(out.stdoutText).toMatch(/Default username\s+postgres/);
        expect(out.stdoutText).toMatch(/Password guidance\s+Use the same password as this role/);
        expect(out.stdoutText).toMatch(/Required membership\s+supabase_warehouse_reader/);
        expect(out.stdoutText).toMatch(/Query connectivity\s+not_checked/);
      });
    });

    it.effect("shows no connection string for an unconfigured Warehouse", () => {
      const body = connection({
        status: "not_configured",
        unavailable_reason: null,
        endpoint: null,
        host: null,
        port: null,
        region: null,
        routing_status: null,
      });
      const { out, run } = setup(["warehouse", "connection"], {
        route: ok(body),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toMatch(/Status\s+not_configured/);
        expect(out.stdoutText).toMatch(/Endpoint\s+-$/m);
        expect(out.stdoutText).toMatch(/Host\s+-$/m);
        expect(out.stdoutText).not.toMatch(/grpc\+tls|flightsql:/);
      });
    });
  });
  describe("warehouse disable", () => {
    const operationId = "7579647f-2cdc-466c-982e-425958a2f985";
    const disablePath = `/v2/projects/${VALID_REF}/warehouse`;
    const teardownPath = `${disablePath}/teardowns/current`;
    const teardown = (lifecycleStatus: string, deleteData = false) => ({
      data: {
        type: "warehouse_teardown",
        id: operationId,
        attributes: {
          lifecycle_status: lifecycleStatus,
          delete_data: deleteData,
          updated_at: "2026-11-17T10:00:00Z",
          cleanup_error: null,
          unknown_observation: null,
        },
      },
    });

    it.effect.each([false, true])(
      "keeps retention as the default and sends explicit deletion=%s",
      (deleteData) => {
        const body = teardown("disabling", deleteData);
        const { sent, out, run } = setup(
          ["warehouse", "disable", ...(deleteData ? ["--delete-data"] : [])],
          { outputFormat: "json", yes: true, route: () => ({ status: 202, body }) },
        );
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toStrictEqual([
            {
              method: "DELETE",
              path: disablePath,
              search: deleteData ? "delete_data=true" : "",
              body: undefined,
            },
          ]);
          expect(out.stdoutText).toBe(encodeJson(body));
        });
      },
    );

    it.effect("previews permanent deletion without consent or a command request", () => {
      const { sent, out, run } = setup(["warehouse", "disable", "--delete-data", "--dry-run"], {
        outputFormat: "json",
        route: accepted,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([]);
        expect(decodeJson(out.stdoutText)).toMatchObject({
          method: "DELETE",
          path: disablePath,
          query: { delete_data: true },
        });
      });
    });

    it.effect("waits on the accepted cleanup identity and prints the final read", () => {
      const accepted = teardown("disabling");
      const { sent, out, run } = setup(["warehouse", "disable", "--wait"], {
        outputFormat: "json",
        yes: true,
        route: (request) =>
          request.method === "DELETE"
            ? { status: 202, body: accepted }
            : { status: 200, body: teardown("disabled") },
      });
      return Effect.gen(function* () {
        yield* run;
        expect(sent.map(({ method, path, search }) => ({ method, path, search }))).toStrictEqual([
          { method: "DELETE", path: disablePath, search: "" },
          { method: "GET", path: teardownPath, search: `operation_id=${operationId}` },
        ]);
        expect(out.stdoutText).toBe(encodeJson(teardown("disabled")));
      });
    });

    it.effect.each([undefined, operationId])(
      "reads cleanup without mutation consent using optional operation identity %s",
      (requestedId) => {
        const body = teardown("disabling");
        const { sent, out, run } = setup(
          [
            "warehouse",
            "teardowns",
            "get",
            ...(requestedId === undefined ? [] : ["--operation-id", requestedId]),
          ],
          { outputFormat: "json", route: () => ({ status: 200, body }) },
        );
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toStrictEqual([
            {
              method: "GET",
              path: teardownPath,
              search: requestedId === undefined ? "" : `operation_id=${requestedId}`,
              body: undefined,
            },
          ]);
          expect(out.stdoutText).toBe(encodeJson(body));
        });
      },
    );

    it.effect("waits for the current cleanup without an operation identity", () => {
      const final = teardown("disabled");
      let reads = 0;
      const { sent, out, run } = setup(["warehouse", "teardowns", "get", "--wait"], {
        outputFormat: "json",
        route: () => ({
          status: 200,
          body: reads++ === 0 ? teardown("disabling") : final,
        }),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        expect(sent.map(({ method, path, search }) => ({ method, path, search }))).toStrictEqual([
          { method: "GET", path: teardownPath, search: "" },
          { method: "GET", path: teardownPath, search: "" },
        ]);
        expect(out.stdoutText).toBe(encodeJson(final));
      });
    });

    it.effect("preserves partial cleanup failure and the command for inspecting it", () => {
      const failed = teardown("deletion_failed", true);
      const { run } = setup(["warehouse", "disable", "--delete-data", "--wait"], {
        yes: true,
        route: (request) => ({ status: request.method === "DELETE" ? 202 : 200, body: failed }),
      });
      return Effect.gen(function* () {
        const error = yield* run.pipe(Effect.flip);
        expect(error).toBeInstanceOf(ApiCommandOperationFailedError);
        expect(error).toMatchObject({
          status: "deletion_failed",
          suggestion: expect.stringContaining(`--operation-id ${operationId}`),
        });
      });
    });

    it.effect("suggests the project-only command when the accepted identity is rejected", () => {
      const { run, sent } = setup(["warehouse", "disable", "--wait"], {
        yes: true,
        route: () => ({
          status: 202,
          body: { ...teardown("disabling"), data: { ...teardown("disabling").data, id: "bad-id" } },
        }),
      });
      return Effect.gen(function* () {
        const error = yield* run.pipe(Effect.flip);
        expect(error).toBeInstanceOf(ApiCommandUnexpectedResponseError);
        expect(error).toMatchObject({
          message: expect.stringContaining("The API accepted the request"),
          suggestion: `Check the current state with \`supabase warehouse teardowns get --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(error).not.toMatchObject({ message: expect.stringContaining("bad-id") });
        expect(error).not.toMatchObject({ suggestion: expect.stringContaining("bad-id") });
        expect(sent.map(({ method }) => method)).toStrictEqual(["DELETE"]);
      });
    });

    it.effect("reports the last cleanup state on a bounded timeout", () => {
      const { run, sent } = setup(["warehouse", "disable", "--wait", "--timeout", "10s"], {
        yes: true,
        route: (request) => ({
          status: request.method === "DELETE" ? 202 : 200,
          body: teardown("disabling"),
        }),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const error = yield* Fiber.join(fiber);
        expect(error).toBeInstanceOf(ApiCommandWaitTimeoutError);
        expect(error).toMatchObject({
          message: expect.stringContaining("Last observed status: disabling"),
          suggestion: expect.stringContaining(`--operation-id ${operationId}`),
        });
        expect(sent.filter((request) => request.method === "DELETE")).toHaveLength(1);
      });
    });
  });

  describe("warehouse enable request", () => {
    it.effect("maps repeated --table flags to the requested tables", () => {
      const { sent, run } = setup(
        ["warehouse", "enable", "--schema", "public", "--table", "a", "--table", "b"],
        { yes: true, route: accepted },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          {
            data: {
              type: "warehouse_setup",
              attributes: { schema: "public", tables: ["a", "b"] },
            },
          },
        ]);
      });
    });

    it.effect("lets a flag win only at its own pointer when merged into --body", () => {
      const body = encodeJson({
        data: {
          type: "warehouse_setup",
          attributes: { schema: "from-body", tables: ["t1"] },
        },
      });
      const { sent, run } = setup(
        ["warehouse", "enable", "--body", body, "--schema", "from-flag"],
        {
          yes: true,
          route: accepted,
        },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          {
            data: {
              type: "warehouse_setup",
              attributes: { schema: "from-flag", tables: ["t1"] },
            },
          },
        ]);
      });
    });

    it.effect("reads the whole body from --file", () => {
      const { sent, run } = setup(
        ["warehouse", "enable", "--file", `${tempRoot.current}/enable.json`],
        { yes: true, route: accepted },
      );
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(tempRoot.current, "enable.json"),
          encodeJson({ data: { type: "warehouse_setup", attributes: { schema: "file" } } }),
        );
        yield* run;
        expect(bodiesOf(sent)).toEqual([
          { data: { type: "warehouse_setup", attributes: { schema: "file" } } },
        ]);
      }).pipe(Effect.provide(BunServices.layer));
    });

    it.effect("rejects an unknown key in --body as a usage error and sends nothing", () => {
      const body = encodeJson({
        data: { type: "warehouse_setup", attributes: { schema: "public", bogus: 1 } },
      });
      const { sent, run } = setup(["warehouse", "enable", "--body", body], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        expect(failureOf(yield* Effect.exit(run))).toBeInstanceOf(ApiCommandUsageError);
        expect(sent).toEqual([]);
      });
    });

    it.effect.each([
      {
        name: "ref",
        body: {
          ref: "zyxwvutsrqponmlkjihg",
          data: { type: "warehouse_setup", attributes: { schema: "public" } },
        },
      },
      { name: "bogus", body: { bogus: 1 } },
    ])(
      "rejects the top-level $name key in --body, naming it, and sends nothing",
      ({ name, body }) => {
        const { sent, run } = setup(["warehouse", "enable", "--body", encodeJson(body)], {
          yes: true,
          route: accepted,
        });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandUsageError);
          expect(failure).toMatchObject({ message: expect.stringContaining(`"${name}"`) });
          expect(sent).toEqual([]);
        });
      },
    );

    it.effect("names the missing --schema flag and sends nothing", () => {
      const { sent, run } = setup(["warehouse", "enable", "--table", "orders"], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        expect(failure).toMatchObject({
          message: "Missing required flag --schema",
          suggestion: "Pass the flag, or include the field in --body/--file.",
        });
        expect(sent).toEqual([]);
      });
    });
  });

  describe("consent and dry run", () => {
    it.effect.each([
      {
        command: ["enable"],
        path: ENABLE_PATH,
        type: "warehouse_setup",
        attributes: { schema: "public", tables: ["a"] },
      },
      {
        command: ["replication", "resync"],
        path: `/v2/projects/${VALID_REF}/warehouse/replication/resync`,
        type: "warehouse_replication_resync",
        attributes: { schema: "public", table: "a" },
      },
    ])(
      "$command prints exactly the request preview and sends nothing under --dry-run",
      ({ command, path, type, attributes }) => {
        const { out, sent, seen, run } = setup(
          ["warehouse", ...command, "--schema", "public", "--table", "a", "--dry-run"],
          { outputFormat: "json", token: false, route: accepted },
        );
        return Effect.gen(function* () {
          yield* run;
          expect(sent).toEqual([]);
          expect(seen).toEqual([]);
          expect(decodeJson(out.stdoutText)).toEqual({
            method: "POST",
            path,
            query: {},
            headers: {},
            body: { data: { type, attributes } },
          });
        });
      },
    );

    it.effect(
      "previews a mutation for a literal --remote ref with no access token, no request and no cache write",
      () => {
        const { out, seen, run } = setup(
          ["warehouse", "enable", "--schema", "public", "--dry-run"],
          { outputFormat: "json", token: false, route: accepted },
        );
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          yield* run;

          expect(decodeJson(out.stdoutText)).toMatchObject({ method: "POST", path: ENABLE_PATH });
          expect(seen).toEqual([]);
          expect(
            yield* fs.exists(
              path.join(tempRoot.current, "supabase", ".temp", "linked-project.json"),
            ),
          ).toBe(false);
        }).pipe(Effect.provide(BunServices.layer));
      },
    );

    it.effect("fails a send with no access token before any request", () => {
      const { seen, run } = setup(["warehouse", "enable", "--schema", "public"], {
        token: false,
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(run);

        expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
          "AccessTokenRequiredError",
        );
        expect(seen).toEqual([]);
      });
    });

    it.effect("masks a sensitive field supplied through --body in the preview", () =>
      Effect.gen(function* () {
        const sensitiveEntry: ApiCommandEntry = {
          ...enable,
          flags: enable.flags.map((flag) =>
            flag.name === "schema" ? { ...flag, sensitive: true } : flag,
          ),
        };
        const body = Option.some({
          data: { type: "warehouse_setup", attributes: { schema: "top-secret" } },
        });
        const input = yield* assembleInput(sensitiveEntry, VALID_REF, {}, body);
        const decoded = yield* decodeInput(sensitiveEntry, input);

        const preview = previewRequest(sensitiveEntry, decoded);

        expect(encodeJson(preview)).not.toContain("top-secret");
        expect(preview.body).toEqual({
          data: { type: "warehouse_setup", attributes: { schema: "[redacted]" } },
        });
      }),
    );

    it.effect("previews a read with a null body", () => {
      const { out, run } = setup(["warehouse", "status", "--dry-run"], {
        outputFormat: "json",
        route: ok({}),
      });
      return Effect.gen(function* () {
        yield* run;
        expect(decodeJson(out.stdoutText)).toEqual({
          method: "GET",
          path: STATUS_PATH,
          query: {},
          headers: {},
          body: null,
        });
      });
    });

    it.effect.each([
      { name: "a send", argv: ["warehouse", "enable", "--schema", "public"] },
      { name: "a dry run", argv: ["warehouse", "enable", "--schema", "public", "--dry-run"] },
      { name: "a read", argv: ["warehouse", "status"] },
    ])("rejects -o json for $name as a usage error and sends nothing", ({ argv }) => {
      const { sent, run } = setup([...argv, "-o", "json"], { yes: true, route: accepted });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(run);
        expect(failureOf(exit)).toEqual(
          new ApiCommandUsageError({
            message: unsupportedOutputFlagMessage(argv.slice(0, 2).join(" ")),
          }),
        );
        expect(sent).toEqual([]);
      });
    });

    it.effect("asks for consent before it needs an access token", () => {
      const { seen, run } = setup(["warehouse", "enable", "--schema", "public"], {
        token: false,
        route: accepted,
      });
      return Effect.gen(function* () {
        expect(failureOf(yield* Effect.exit(run))).toBeInstanceOf(
          HostedMutationConsentRequiredError,
        );
        expect(seen).toEqual([]);
      });
    });

    it.effect("refuses a non-interactive mutation without --yes", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public"], {
        route: accepted,
      });
      return Effect.gen(function* () {
        expect(failureOf(yield* Effect.exit(run))).toBeInstanceOf(
          HostedMutationConsentRequiredError,
        );
        expect(sent).toEqual([]);
      });
    });
  });

  describe("responses", () => {
    it.effect(
      "writes a JSON response with unknown fields unchanged and without a target key",
      () => {
        const { out, run } = setup(["warehouse", "enable", "--schema", "public"], {
          outputFormat: "json",
          yes: true,
          route: accepted,
        });
        return Effect.gen(function* () {
          yield* run;
          expect(out.stdoutText).toBe(encodeJson(ACCEPTED));
          expect(out.stdoutText).not.toContain('"target"');
        });
      },
    );

    it.effect.each([
      {
        name: "a v1 body with a top-level message and code",
        reply: { status: 422, body: { message: "selection rejected", code: "selection_conflict" } },
        expected: { status: 422, message: "selection rejected (HTTP 422)" },
      },
      {
        name: "a v2 body nesting the error, with its description",
        reply: {
          status: 409,
          body: {
            error: { code: "conflict", message: "Setup exists", description: "Run status." },
          },
        },
        expected: { status: 409, message: "Setup exists: Run status. (HTTP 409)" },
      },
      {
        name: "a v2 401 body",
        reply: {
          status: 401,
          body: { error: { code: "unauthenticated", message: "Invalid access token" } },
        },
        expected: {
          status: 401,
          message: "Invalid access token (HTTP 401)",
        },
      },
      {
        name: "a body that carries no message",
        reply: { status: 503, body: "<html>bad gateway</html>" },
        expected: { status: 503, message: "Unexpected status 503" },
      },
    ])("fails with the parsed API error for $name", ({ reply, expected }) => {
      const { run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => reply,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandStatusError);
        expect(failure).toMatchObject(expected);
      });
    });

    it.effect("says the change was accepted when its success body cannot be read", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status: 202, unreadable: true }),
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandNetworkError);
        expect(failure).toMatchObject({
          message: expect.stringContaining(
            "The API accepted the request (Enable Warehouse replication)",
          ),
          suggestion: `Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(out.stdoutText).toBe("");
      });
    });

    it.effect("says the change was accepted when its success body never finishes", () => {
      const { out, run, sent } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status: 202, stalled: true }),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandNetworkError);
        expect(failure).toMatchObject({
          message:
            "The API accepted the request (Enable Warehouse replication), but the connection to the Management API failed afterwards (response body timed out).",
          suggestion: `Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(sent.filter((request) => request.method === "POST")).toHaveLength(1);
        expect(out.stdoutText).toBe("");
      });
    });

    it.effect("says the response could not be read when a read's body never finishes", () => {
      const { run } = setup(["warehouse", "status"], {
        route: () => ({ status: 200, stalled: true }),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandNetworkError);
        expect(failure).toMatchObject({
          message: "The Management API response could not be read (response body timed out).",
          suggestion: "Check your network connection and run the command again.",
        });
      });
    });

    it.effect(
      "maps an unreachable API on a read to a network error that suggests running it again",
      () => {
        const { run } = setup(["warehouse", "status"], {
          route: () => ({ status: 0, unreachable: true }),
        });
        return Effect.gen(function* () {
          const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          yield* driveClock(fiber);
          const failure = yield* Fiber.join(fiber);
          expect(failure).toBeInstanceOf(ApiCommandNetworkError);
          expect(failure).toMatchObject({
            message: expect.stringContaining("The Management API could not be reached"),
            suggestion: "Check your network connection and run the command again.",
          });
        });
      },
    );

    it.effect(
      "says the response could not be read when a read's body fails after its status line",
      () => {
        const { run } = setup(["warehouse", "status"], {
          route: () => ({ status: 200, unreadable: true }),
        });
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandNetworkError);
          expect(failure).toMatchObject({
            message: expect.stringContaining("The Management API response could not be read"),
            suggestion: "Check your network connection and run the command again.",
          });
        });
      },
    );

    it.effect(
      "maps an unreachable API on a mutation to a network error that says to check state first",
      () => {
        const { run } = setup(
          ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders"],
          { yes: true, route: () => ({ status: 0, unreachable: true }) },
        );
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandNetworkError);
          expect(failure).toMatchObject({
            message: expect.stringContaining("The Management API could not be reached"),
            suggestion:
              "The request may have reached the API. Check the current state before running the command again.",
          });
        });
      },
    );

    it.effect("names the status command when a mutation's request cannot reach the API", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: () => ({ status: 0, unreachable: true }),
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandNetworkError);
        expect(failure).toMatchObject({
          suggestion: `The request may have reached the API. Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(sent.filter((request) => request.method === "GET")).toEqual([]);
      });
    });

    it.effect.each([
      {
        name: "a 401",
        reply: { status: 401, body: { message: "Invalid access token" } },
        hint: "Run `supabase login`",
      },
      {
        name: "a 403",
        reply: { status: 403, body: { message: "Forbidden" } },
        hint: "Your token needs the permissions:",
      },
      {
        name: "a 401 that carries its own hint",
        reply: {
          status: 401,
          body: { message: "Expired", hint: "Rotate the token in the dashboard." },
        },
        hint: "Rotate the token in the dashboard.",
      },
      {
        name: "a 401 whose hint is empty",
        reply: { status: 401, body: { message: "Expired", hint: "" } },
        hint: "Run `supabase login`",
      },
      {
        name: "a 403 whose hint is only whitespace",
        reply: { status: 403, body: { message: "Forbidden", hint: " \n\t" } },
        hint: "Your token needs the permissions:",
      },
    ])("suggests the fix for $name", ({ reply, hint }) => {
      const { run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => reply,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandStatusError);
        expect(failure).toMatchObject({ suggestion: expect.stringContaining(hint) });
      });
    });

    it.effect("neutralizes terminal control characters in an API-provided suggestion", () => {
      const { run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({
          status: 401,
          body: { message: "Expired", hint: "Rotate\u202e the\u009b token\u2028" },
        }),
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toMatchObject({ suggestion: "Rotate the token" });
      });
    });

    it.effect("reports a plan-gated 403 with its entitlement in the error and telemetry", () => {
      const analytics = mockAnalytics();
      const planGate = {
        error: {
          code: "entitlement_required",
          feature: "warehouse",
          upgrade_url: "https://supabase.com/dashboard/org/acme/billing",
        },
      };
      const { run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status: 403, body: planGate }),
        analytics,
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(run);
        expect(Exit.isFailure(exit) && normalizeCause(exit.cause)).toMatchObject({
          code: "ApiCommandStatusError",
          entitlement: {
            feature: "warehouse",
            upgrade_url:
              "https://supabase.com/dashboard/org/acme/billing?panel=subscriptionPlan&source=cli",
          },
        });
        expect(analytics.captured.find((c) => c.event === EventUpgradeSuggested)).toMatchObject({
          properties: { feature_key: "warehouse", org_slug: "acme" },
        });
      });
    });

    it.effect.each([
      { name: "a 403 without the plan-gate code", status: 403, body: { message: "Forbidden" } },
      {
        name: "a 5xx carrying a plan-gate body",
        status: 503,
        body: {
          error: {
            code: "entitlement_required",
            feature: "warehouse",
            upgrade_url: "https://supabase.com/dashboard/org/acme/billing",
          },
        },
      },
    ])("reports no entitlement for $name", ({ status, body }) => {
      const analytics = mockAnalytics();
      const { run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status, body }),
        analytics,
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(run);
        expect(Exit.isFailure(exit) && normalizeCause(exit.cause)).not.toHaveProperty(
          "entitlement",
        );
        expect(analytics.captured.some((c) => c.event === EventUpgradeSuggested)).toBe(false);
      });
    });
  });

  describe("permissions", () => {
    const tree = commandTreeFor({ apiFeatures: ["warehouse"] });
    const operationsOf = (path: string) => {
      const command = tree.get(path)?.command;
      const permissions = Option.getOrUndefined(
        command === undefined ? Option.none() : readPermissions(command),
      );
      return permissions?.status === "mapped" ? permissions.operations : [];
    };
    const sendsRequests = (entry: {
      readonly when?: ReadonlyArray<{ flag?: string; is?: boolean }>;
    }) =>
      entry.when?.some((condition) => condition.flag === "dry-run" && condition.is === false) ===
      true;

    it.each(["warehouse enable", "warehouse disable", "warehouse tables layout update"])(
      "%s needs no API operation beyond target resolution on a dry run",
      (path) => {
        const operations = operationsOf(path);
        expect(operations.some((entry) => entry.source === undefined)).toBe(true);
        const unconditional = operations.filter((entry) => !sendsRequests(entry));
        expect(unconditional.length).toBeGreaterThan(0);
        expect(
          unconditional.every(
            (entry) => entry.source === "project-ref" || entry.source === "branch-resolution",
          ),
        ).toBe(true);
      },
    );

    it("requires the wait poll operation only for a request that is sent", () => {
      const poll = operationsOf("warehouse enable").find((entry) =>
        entry.when?.some((condition) => condition.flag === "wait"),
      );
      expect(poll).toBeDefined();
      expect(poll !== undefined && sendsRequests(poll)).toBe(true);
    });

    it.effect("renders the cache and poll permissions in help only for a sent request", () => {
      const { console, calls } = fakeConsole();
      const { run } = setup(["warehouse", "enable", "--help"], { route: accepted });
      return Effect.gen(function* () {
        yield* run.pipe(Effect.provideService(Console.Console, console));
        const lines = calls.join("\n").split("\n");
        const section = lines.slice(lines.indexOf("PERMISSIONS")).join("\n");
        expect(section).toContain(
          "Optional, without --dry-run (command still runs without these):\n      project_admin_read",
        );
        expect(section).toContain("Required with --wait, without --dry-run:\n      database_read");
      });
    });
  });

  describe("help", () => {
    it.effect("distinguishes Management API capabilities from SQL EXPLAIN in status help", () => {
      const { console, calls } = fakeConsole();
      const { run } = setup(["warehouse", "status", "--help"], { route: accepted });
      return Effect.gen(function* () {
        yield* run.pipe(Effect.provideService(Console.Console, console));
        expect(calls.join("\n")).toContain("Capabilities describe Management API operations");
        expect(calls.join("\n")).toContain("SQL EXPLAIN");
      });
    });

    it.effect("shows a body file in the layout update example", () => {
      const { console, calls } = fakeConsole();
      const { run } = setup(["warehouse", "tables", "layout", "update", "--help"], {
        route: accepted,
      });
      return Effect.gen(function* () {
        yield* run.pipe(Effect.provideService(Console.Console, console));
        expect(calls.join("\n")).toContain(
          "supabase warehouse tables layout update <table-id> --file <path>",
        );
        expect(calls.join("\n")).toContain(
          `--partition-by '[{"column":"event_at","transform":{"kind":"day"}}]'`,
        );
        expect(calls.join("\n")).toContain(`--sort-by '{"kind":"none"}'`);
      });
    });

    it.effect("lists a required body-bound flag in the usage example", () => {
      const { console, calls } = fakeConsole();
      const { run } = setup(["warehouse", "replication", "add", "--help"], { route: accepted });
      return Effect.gen(function* () {
        yield* run.pipe(Effect.provideService(Console.Console, console));
        expect(calls.join("\n")).toContain("supabase warehouse replication add --schema <schema>");
      });
    });

    it.effect("marks a required API flag as required in its description", () => {
      const { console, calls } = fakeConsole();
      const { run } = setup(["warehouse", "enable", "--help"], { route: accepted });
      return Effect.gen(function* () {
        yield* run.pipe(Effect.provideService(Console.Console, console));
        const lines = calls.join("\n").split("\n");
        const flagLine = (name: string) => lines.find((line) => line.includes(`--${name} `));
        expect(flagLine("schema")).toContain("Required unless the field is in --body or --file.");
        expect(flagLine("table")).not.toContain("Required");
      });
    });
  });

  describe("--wait", () => {
    it.effect("polls the read until the setup succeeds, then prints the final read", () => {
      const { sent, out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        outputFormat: "json",
        yes: true,
        route: enableThenPoll([
          { status: 200, body: statusBody("running") },
          { status: 200, body: statusBody("running") },
          { status: 200, body: statusBody("succeeded") },
        ]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        const gets = sent.filter((request) => request.method === "GET");
        expect(gets).toHaveLength(3);
        expect(gets.every((request) => request.path === SETUP_PATH)).toBe(true);
        expect(gets.every((request) => request.search === `selection_id=${SEL}`)).toBe(true);
        expect(out.stdoutText).toBe(encodeJson(statusBody("succeeded")));
      });
    });

    it.effect("fails with the reported status_error when the setup fails", () => {
      const { run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([{ status: 200, body: statusBody("failed", "pipeline crashed") }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandOperationFailedError);
        expect(failure).toMatchObject({ message: expect.stringContaining("pipeline crashed") });
      });
    });

    it.effect("times out on the controlled clock when the status never settles", () => {
      const { sent, run } = setup(
        ["warehouse", "enable", "--schema", "public", "--wait", "--timeout", "10s"],
        { yes: true, route: enableThenPoll([{ status: 200, body: statusBody("running") }]) },
      );
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        expect(yield* Fiber.join(fiber)).toBeInstanceOf(ApiCommandWaitTimeoutError);
        expect(sent.filter((request) => request.method === "GET").length).toBeGreaterThan(1);
      });
    });

    it.effect("fails the wait when a poll response has no readable status", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([{ status: 200, body: "<html>captive portal</html>" }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandUnexpectedResponseError);
        expect(failure).toMatchObject({ suggestion: expect.stringContaining("Check it with") });
        expect(sent.filter((request) => request.method === "GET")).toHaveLength(1);
      });
    });

    it.effect("treats a 409 on the read as terminal and does not poll again", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([
          {
            status: 409,
            body: { error: { code: "selection_conflict", message: "selection changed" } },
          },
        ]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandStatusError);
        expect(failure).toMatchObject({
          status: 409,
          message:
            "The API accepted the request (Enable Warehouse replication), but reading it failed: selection changed (HTTP 409)",
          suggestion: `Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
        });
        expect(sent.filter((request) => request.method === "GET")).toHaveLength(1);
      });
    });

    it.effect(
      "keeps the permission hint when the read after an accepted change is forbidden",
      () => {
        const { run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
          yes: true,
          route: enableThenPoll([
            { status: 403, body: { error: { code: "forbidden", message: "Forbidden" } } },
          ]),
        });
        return Effect.gen(function* () {
          const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          yield* driveClock(fiber);
          const failure = yield* Fiber.join(fiber);
          expect(failure).toMatchObject({
            status: 403,
            message:
              "The API accepted the request (Enable Warehouse replication), but reading it failed: Forbidden (HTTP 403)",
            suggestion: expect.stringContaining("Your token needs the permissions:"),
          });
        });
      },
    );

    it.effect("fails with the generic operation error when a failed status has no error", () => {
      const { run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([{ status: 200, body: statusBody("failed") }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandOperationFailedError);
        expect(failure).toMatchObject({
          status: "failed",
          message: 'The operation failed with status "failed".',
        });
      });
    });

    it.effect("succeeds and prints the final read when a succeeded status carries an error", () => {
      const settled = statusBody("succeeded", "earlier attempt failed");
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        outputFormat: "json",
        yes: true,
        route: enableThenPoll([{ status: 200, body: settled }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        expect(out.stdoutText).toBe(encodeJson(settled));
      });
    });

    it.effect("keeps polling while a non-terminal status carries an error value", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([
          { status: 200, body: statusBody("running", "retrying") },
          { status: 200, body: statusBody("succeeded") },
        ]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        expect(sent.filter((request) => request.method === "GET")).toHaveLength(2);
      });
    });

    it.effect(
      "says the change was accepted when its response lacks the selection id the wait needs",
      () => {
        const { sent, run } = setup(
          ["warehouse", "enable", "--schema", "public", "--yes", "--wait"],
          {
            yes: true,
            route: (request) =>
              request.method === "POST"
                ? { status: 202, body: { data: { type: "warehouse_setup", attributes: {} } } }
                : { status: 200, body: statusBody("succeeded") },
          },
        );
        return Effect.gen(function* () {
          const failure = failureOf(yield* Effect.exit(run));
          expect(failure).toBeInstanceOf(ApiCommandUnexpectedResponseError);
          expect(failure).toMatchObject({
            message: expect.stringContaining(
              "The API accepted the request (Enable Warehouse replication), but its response did not include /data/attributes/selection_id",
            ),
            suggestion: `Check the current state with \`supabase warehouse status --remote=${VALID_REF}\` before running the command again.`,
          });
          expect(sent.map((request) => request.method)).toEqual(["POST"]);
        });
      },
    );

    it.effect(
      "points a failed or timed-out wait at warehouse status without exposing the internal setup read",
      () => {
        const failing = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
          yes: true,
          route: enableThenPoll([{ status: 200, body: statusBody("failed", "boom") }]),
        });
        const stalling = setup(
          ["warehouse", "enable", "--schema", "public", "--wait", "--timeout", "10s"],
          { yes: true, route: enableThenPoll([{ status: 200, body: statusBody("running") }]) },
        );
        const suggestion = `Check it with \`supabase warehouse status --remote=${VALID_REF}\`.`;
        return Effect.gen(function* () {
          const failures = [];
          for (const { run } of [failing, stalling]) {
            const fiber = yield* run.pipe(
              Effect.flip,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* driveClock(fiber);
            failures.push(yield* Fiber.join(fiber));
          }
          for (const failure of failures) expect(failure).toMatchObject({ suggestion });
          expect(failures[1]).toMatchObject({
            message: expect.stringContaining(
              "The API accepted the request (Enable Warehouse replication), but the wait for v2-get-warehouse-setup to report succeeded timed out.",
            ),
          });
        });
      },
    );

    it.effect.each([
      {
        name: "backs off from 1s doubling to a 10s cap",
        reads: [...Array.from({ length: 6 }, () => running), succeeded],
        times: [0, 1, 3, 7, 15, 25, 35],
      },
      {
        name: "retries a 503 after the backoff, one request per poll",
        reads: [{ status: 503, body: "<html>down</html>" }, succeeded],
        times: [0, 1],
      },
      {
        name: "waits out a 429 Retry-After longer than the backoff",
        reads: [{ status: 429, headers: { "retry-after": "5" } }, succeeded],
        times: [0, 5],
      },
      {
        name: "waits out a 503 Retry-After longer than the backoff",
        reads: [{ status: 503, headers: { "retry-after": "5" } }, succeeded],
        times: [0, 5],
      },
      {
        name: "retries a 500 after the backoff despite a Retry-After",
        reads: [{ status: 500, headers: { "retry-after": "5" } }, succeeded],
        times: [0, 1],
      },
      {
        name: "never retries sooner than the backoff for a shorter Retry-After",
        reads: [{ status: 429, headers: { "retry-after": "0" } }, succeeded],
        times: [0, 1],
      },
      {
        name: "reads a Retry-After given as an HTTP date",
        reads: [
          { status: 503, headers: { "retry-after": "Thu, 01 Jan 1970 00:00:07 GMT" } },
          succeeded,
        ],
        times: [0, 7],
      },
      {
        name: "retries a 503 and then waits out a 429 Retry-After until the read settles",
        reads: [{ status: 503 }, { status: 429, headers: { "retry-after": "30" } }, succeeded],
        times: [0, 1, 31],
      },
    ] satisfies ReadonlyArray<{
      readonly name: string;
      readonly reads: ReadonlyArray<Reply>;
      readonly times: ReadonlyArray<number>;
    }>)("$name", ({ reads, times }) => {
      const read = readTimes(reads);
      return Effect.gen(function* () {
        yield* read.drive;
        expect(read.times).toEqual(times);
        expect(read.out.stdoutText).toBe(encodeJson(statusBody("succeeded")));
      });
    });

    it.effect("fails at once on a 404 read instead of retrying it", () => {
      const { sent, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([
          { status: 404, body: { error: { code: "not_found", message: "no such setup" } } },
        ]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandStatusError);
        expect(failure).toMatchObject({ status: 404 });
        expect(sent.filter((request) => request.method === "GET")).toHaveLength(1);
      });
    });

    it.effect.each([
      {
        name: "names the last failed read when the wait times out before any status",
        reads: [{ status: 503, body: "<html>down</html>" }],
        last: "Last observed status: unavailable. The last read failed (HTTP 503).",
      },
      {
        name: "names the last failed read next to the last status read",
        reads: [running, { status: 503 }],
        last: "Last observed status: running. The last read failed (HTTP 503).",
      },
      {
        name: "does not blame a failed read the wait recovered from",
        reads: [{ status: 503 }, running],
        last: "Last observed status: running.",
      },
    ] satisfies ReadonlyArray<{
      readonly name: string;
      readonly reads: ReadonlyArray<Reply>;
      readonly last: string;
    }>)("$name when it times out", ({ reads, last }) => {
      const { run } = setup(
        ["warehouse", "enable", "--schema", "public", "--wait", "--timeout", "10s"],
        { yes: true, route: enableThenPoll(reads) },
      );
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandWaitTimeoutError);
        expect((failure as ApiCommandWaitTimeoutError).message.endsWith(last)).toBe(true);
      });
    });

    it.effect("rejects an invalid --timeout with --wait before sending anything", () => {
      const { sent, run } = setup(
        ["warehouse", "enable", "--schema", "public", "--wait", "--timeout", "soon"],
        { yes: true, route: accepted },
      );
      return Effect.gen(function* () {
        expect(failureOf(yield* Effect.exit(run))).toBeInstanceOf(ApiCommandUsageError);
        expect(sent).toEqual([]);
      });
    });

    it.effect("rejects a valid --timeout without --wait before sending anything", () => {
      const { sent, run } = setup(["warehouse", "disable", "--timeout", "90s"], {
        yes: true,
        route: accepted,
      });
      return Effect.gen(function* () {
        const failure = failureOf(yield* Effect.exit(run));
        expect(failure).toBeInstanceOf(ApiCommandUsageError);
        expect(failure).toMatchObject({ message: "--timeout only applies with --wait." });
        expect(sent).toEqual([]);
      });
    });
  });

  describe("text output", () => {
    const CONTEXT_TEXT =
      [
        "Warehouse context",
        "  ID                    abcdefghijklmnopqrst",
        "  Project ref           abcdefghijklmnopqrst",
        "  Enabled               yes",
        "  Status                degraded",
        "  Configured readiness  not_ready",
        "  Query connectivity    not_checked",
        "  Observed at           2026-11-17T10:00:00Z",
        "  Compute",
        "    Status              available",
        "    Region              us-east-1",
        "    Routing status      ready",
        "    Unavailable reason  -",
        "    Observed at         2026-11-17T10:00:00Z",
        "  Lifecycle             -",
        "  Pipeline              -",
        "  Tables",
        "    Status              available",
        "    Unavailable reason  -",
        "    Observed at         2026-11-17T10:00:00Z",
        "    Items               -",
        "    Progress            -",
        "  Replication",
        "    Status              unavailable",
        "    Unavailable reason  observation_unavailable",
        "    Observed at         -",
        "    Apply lag           -",
        "  Capabilities",
        "    Context              yes",
        "    Query explain        no",
        "    Replication add      no",
        "    Replication remove   yes",
        "    Replication restart  yes",
        "    Table layout read    yes",
        "    Table layout update  no",
        "    Table resync         no",
        "    Workload metrics     yes",
        "  Future field",
        "    Retained  yes",
      ].join("\n") + "\n";
    const SETUP_TEXT =
      [
        "Warehouse setup",
        `  ID                 ${SEL}`,
        "  DNS",
        "    Hostname  wh.example.test",
        "    Region    us-east-1",
        "    Status    ready",
        "  Delete data        no",
        "  Setup status       complete",
        "  Pipeline ID        pipeline-1",
        "  Steps",
        "     NAME               | STATUS    | MESSAGE                ",
        "    --------------------|-----------|------------------------",
        "     warehouse_pipeline | completed | -                      ",
        "     warehouse_copy     | completed | line one\\u000aline two ",
        "  Tables",
        "     ID    | SCHEMA | NAME   | STATE | LAG MS | LAST SYNCED AT       | COPY NAME         | REPLICATION STATE | WAREHOUSE SIZE BYTES ",
        "    -------|--------|--------|-------|--------|----------------------|-------------------|-------------------|----------------------",
        '     16385 | public | orders | live  | 120    | 2026-01-01T00:00:00Z | "public"."orders" | streaming         | -                    ',
        '     16386 | public | users  | live  | -      | -                    | "public"."users"  | streaming         | 2048                 ',
        "  Status             succeeded",
        "  Replication state  streaming",
      ].join("\n") + "\n";

    it.effect("renders the response as text on a terminal by default", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok(CONTEXT_STATUS),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe(CONTEXT_TEXT);
      });
    });

    it.effect("renders text by default when stdout is piped and no format is requested", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok(CONTEXT_STATUS),
        outputFormat: "text",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe(CONTEXT_TEXT);
      });
    });

    it.effect("keeps the API bytes for json and shows no progress", () => {
      const { out, run } = setup(["warehouse", "status", "--output-format", "json"], {
        route: ok(CONTEXT_STATUS),
        outputFormat: "json",
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe(encodeJson(CONTEXT_STATUS));
        expect(out.progressEvents).toEqual([]);
      });
    });

    it.effect("emits one result frame with the parsed response for stream-json", () => {
      const { out, run } = setup(["warehouse", "status", "--output-format", "stream-json"], {
        route: ok(CONTEXT_STATUS),
        outputFormat: "stream-json",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe("");
        expect(out.events).toEqual([
          { type: "result", data: CONTEXT_STATUS, timestamp: expect.any(String) },
        ]);
      });
    });

    it.effect("emits null as the result frame of an empty body for stream-json", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public"], {
        yes: true,
        route: () => ({ status: 202 }),
        outputFormat: "stream-json",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.events).toEqual([{ type: "result", data: null, timestamp: expect.any(String) }]);
      });
    });

    it.effect(
      "says an accepted mutation's non-JSON success body was accepted, without a retry",
      () => {
        const { out, run } = setup(
          ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders"],
          { yes: true, route: () => ({ status: 202, body: "not json" }), outputFormat: "json" },
        );
        return Effect.gen(function* () {
          yield* run;
          expect(out.failures).toMatchObject([
            {
              code: "ApiCommandUnexpectedResponseError",
              message: expect.stringContaining("The API accepted the request"),
              suggestion: "Check the current state before running the command again.",
            },
          ]);
          expect(out.stdoutText).toBe("");
        });
      },
    );

    it.effect("fails a non-JSON success body for stream-json without a result frame", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok("not json"),
        outputFormat: "stream-json",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.failures).toMatchObject([{ code: "ApiCommandUnexpectedResponseError" }]);
        expect(out.events).toEqual([]);
      });
    });

    it.effect("emits the dry-run request as the result frame for stream-json", () => {
      const { out, run } = setup(["warehouse", "status", "--dry-run"], {
        route: ok({}),
        outputFormat: "stream-json",
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.events).toEqual([
          {
            type: "result",
            data: { method: "GET", path: STATUS_PATH, query: {}, headers: {}, body: null },
            timestamp: expect.any(String),
          },
        ]);
      });
    });

    it.effect("emits the final read as the result frame of a stream-json --wait", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        route: enableThenPoll([{ status: 200, body: statusBody("succeeded") }]),
        outputFormat: "stream-json",
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        expect(out.events).toEqual([
          { type: "result", data: statusBody("succeeded"), timestamp: expect.any(String) },
        ]);
      });
    });

    it.effect("shows the request as one task that is cleared when it succeeds", () => {
      const { out, run } = setup(["warehouse", "status"], {
        route: ok(CONTEXT_STATUS),
        stdoutIsTty: true,
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.progressEvents).toEqual([
          { type: "start", message: "Get consolidated Warehouse status and capabilities" },
        ]);
        expect(out.taskSettlements).toEqual([{ type: "clear" }]);
      });
    });

    it.effect(
      "prints the final read as text and reports each distinct polled status once in one polling task",
      () => {
        const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
          yes: true,
          stdoutIsTty: true,
          route: enableThenPoll([
            { status: 200, body: statusBody("running") },
            { status: 200, body: statusBody("running") },
            { status: 200, body: SETUP_STATUS },
          ]),
        });
        return Effect.gen(function* () {
          const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
          yield* driveClock(fiber);
          yield* Fiber.join(fiber);
          expect(out.stdoutText).toBe(SETUP_TEXT);
          const polling = "Get Warehouse initial synchronization status";
          expect(out.progressEvents).toEqual([
            { type: "start", message: "Enable Warehouse replication" },
            { type: "start", message: polling },
            { type: "message", message: expect.stringMatching(statusMessage(polling, "running")) },
            {
              type: "message",
              message: expect.stringMatching(statusMessage(polling, "succeeded")),
            },
          ]);
          expect(out.taskSettlements).toEqual([{ type: "clear" }, { type: "clear" }]);
        });
      },
    );

    it.effect("refreshes the polling task with the elapsed wait once a minute passes", () => {
      const route = enableThenPoll([{ status: 200, body: statusBody("running") }]);
      let now = () => 0;
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        stdoutIsTty: true,
        route: (request) =>
          request.method === "GET" && now() >= 125_000
            ? { status: 200, body: statusBody("succeeded") }
            : route(request),
      });
      return Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        now = () => clock.currentTimeMillisUnsafe();
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow.pipe(
          Effect.repeat({
            until: () =>
              out.progressEvents.some((event) => event.type === "message") ||
              fiber.pollUnsafe() !== undefined,
          }),
        );
        yield* TestClock.adjust("90 seconds");
        yield* TestClock.adjust("60 seconds");
        yield* Fiber.join(fiber);
        const polling = "Get Warehouse initial synchronization status";
        expect(out.progressEvents.slice(2).map((event) => event.message)).toEqual([
          `${polling} (status: running, 0s)`,
          `${polling} (status: running, 1m)`,
          `${polling} (status: succeeded, 2m)`,
        ]);
      });
    });

    it.effect("escapes control characters in the polled status shown in the task", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        stdoutIsTty: true,
        route: enableThenPoll([
          { status: 200, body: statusBody("\u001b[31mred") },
          { status: 200, body: statusBody("succeeded") },
        ]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        yield* Fiber.join(fiber);
        const shown = out.progressEvents.map((event) => event.message).join("\n");
        expect(shown).toContain("(status: \\u001b[31mred, ");
        expect(shown).not.toContain("\u001b");
      });
    });

    it.effect("fails the polling task and keeps the standard error when the setup fails", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        stdoutIsTty: true,
        route: enableThenPoll([{ status: 200, body: statusBody("failed", "pipeline crashed") }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* driveClock(fiber);
        const failure = yield* Fiber.join(fiber);
        expect(failure).toBeInstanceOf(ApiCommandOperationFailedError);
        expect(failure).toMatchObject({ message: expect.stringContaining("pipeline crashed") });
        expect(out.stdoutText).toBe("");
        expect(out.taskSettlements).toEqual([{ type: "clear" }, { type: "fail" }]);
      });
    });

    it.effect("cancels the polling task when the run is interrupted mid-wait", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public", "--wait"], {
        yes: true,
        stdoutIsTty: true,
        route: enableThenPoll([{ status: 200, body: statusBody("running") }]),
      });
      return Effect.gen(function* () {
        const fiber = yield* run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("2 seconds").pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.repeat({
            until: () =>
              out.progressEvents.some((e) => e.type === "message") ||
              fiber.pollUnsafe() !== undefined,
          }),
        );
        const finished = fiber.pollUnsafe();
        if (finished !== undefined) {
          return yield* Effect.die(`the run ended before its first poll: ${String(finished)}`);
        }
        yield* Fiber.interrupt(fiber);
        expect(out.stdoutText).toBe("");
        expect(out.taskSettlements).toEqual([{ type: "clear" }, { type: "cancel" }]);
      });
    });

    it.effect("records the wait outcome on its span when the run is interrupted mid-wait", () => {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const read = readTimes([running]);
      return Effect.gen(function* () {
        const fiber = yield* read.run.pipe(
          Effect.withTracer(tracer),
          Effect.withTracerEnabled(true),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow.pipe(
          Effect.repeat({ until: () => read.times.length > 0 || fiber.pollUnsafe() !== undefined }),
        );
        yield* Fiber.interrupt(fiber);
        const attributes = spans.find((span) => span.name === "api-command.wait")?.attributes;
        expect(attributes?.get("wait.outcome")).toBe("interrupted");
        expect(attributes?.get("wait.attempts")).toBe(1);
        expect(attributes?.get("wait.transient_failures")).toBe(0);
      });
    });

    it.effect("prints the dry run as text with its query values", () => {
      const { out, sent, run } = setup(
        [
          "warehouse",
          "teardowns",
          "get",
          "--operation-id",
          "7579647f-2cdc-466c-982e-425958a2f985",
          "--dry-run",
          "--output-format",
          "text",
        ],
        { route: ok({}), stdoutIsTty: true },
      );
      return Effect.gen(function* () {
        yield* run;
        expect(sent).toEqual([]);
        expect(out.stdoutText).toBe(
          [
            `Dry run: GET /v2/projects/${VALID_REF}/warehouse/teardowns/current`,
            "Query",
            "  operation_id  7579647f-2cdc-466c-982e-425958a2f985",
            "",
          ].join("\n"),
        );
      });
    });
  });

  describe("generic response writing", () => {
    it.effect("writes a JSON body byte for byte, unknown fields and spacing included", () => {
      const raw = '{"z": 1,  "known": {"future": [1, 2]}}';
      const { out, run } = setup(["warehouse", "status"], {
        outputFormat: "json",
        route: () => ({ status: 200, body: raw }),
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe(raw);
      });
    });

    it.effect("writes an empty accepted body as null", () => {
      const { out, run } = setup(["warehouse", "enable", "--schema", "public"], {
        outputFormat: "json",
        yes: true,
        route: () => ({ status: 202 }),
      });
      return Effect.gen(function* () {
        yield* run;
        expect(out.stdoutText).toBe("null\n");
      });
    });
  });

  describe("feature gate", () => {
    const resolve = (
      env: Record<string, string>,
      cwd: string,
      args: ReadonlyArray<string> = ["warehouse"],
    ) =>
      withConfigEnv(env, resolveApiCommandFeatures({ args, cwd })).pipe(
        Effect.provide(BunServices.layer),
      );

    const withConfig = (config: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(path.join(tempRoot.current, "supabase", "config.toml"), config);
      }).pipe(Effect.provide(BunServices.layer));

    it.effect("is off by default and absent from the tree and completion", () =>
      Effect.gen(function* () {
        expect(yield* resolve({}, tempRoot.current)).toEqual([]);
        expect(commandTreeFor(undefined).has("warehouse enable")).toBe(false);
        const completion = respondToComplete(rootCommandForFeatures(), ["__complete", "ware"]);
        expect(completion?.candidates ?? []).toHaveLength(0);
      }),
    );

    it.effect("is on with SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED", () =>
      Effect.gen(function* () {
        expect(
          yield* resolve({ SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "1" }, tempRoot.current),
        ).toEqual(["warehouse"]);
        const root = rootCommandForFeatures({ apiFeatures: ["warehouse"] });
        const completion = respondToComplete(root, ["__complete", "ware"]);
        expect(completion?.candidates).toContainEqual(
          expect.objectContaining({ name: "warehouse" }),
        );
        const tree = commandTreeFor({ apiFeatures: ["warehouse"] });
        expect(tree.has("warehouse enable")).toBe(true);
        expect(tree.has("warehouse setups get")).toBe(false);
        expect(tree.has("warehouse status")).toBe(true);
      }),
    );

    it.effect("completes the group and its subcommands after help", () =>
      Effect.gen(function* () {
        const env = { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "1" };
        const names = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const apiFeatures = yield* resolve(env, tempRoot.current, args);
            const completion = respondToComplete(rootCommandForFeatures({ apiFeatures }), args);
            return completion?.candidates.map((candidate) => candidate.name) ?? [];
          });
        expect(yield* names(["__complete", "help", "ware"])).toContain("warehouse");
        expect(yield* names(["__complete", "help", "warehouse", "en"])).toContain("enable");
      }),
    );

    it.effect("is on with experimental.warehouse.enabled in the project config", () =>
      Effect.gen(function* () {
        yield* withConfig("[experimental.warehouse]\nenabled = true\n");
        expect(yield* resolve({}, tempRoot.current)).toEqual(["warehouse"]);
      }),
    );

    it.effect.each([
      { name: "root help", args: [], features: ["warehouse"] },
      {
        name: "shell completion of the group",
        args: ["__complete", "ware"],
        features: ["warehouse"],
      },
      {
        name: "help completion of the group",
        args: ["__complete", "help", "ware"],
        features: ["warehouse"],
      },
      { name: "help for the group", args: ["help", "warehouse"], features: ["warehouse"] },
      { name: "inspection parent help", args: ["inspect"], features: [] },
      {
        name: "Warehouse inspection",
        args: ["warehouse", "inspect", "query-stats"],
        features: ["warehouse"],
      },
      {
        name: "Warehouse capacity inspection",
        args: ["warehouse", "inspect", "capacity"],
        features: ["warehouse"],
      },
      { name: "database inspection", args: ["inspect", "db", "table-stats"], features: [] },
      { name: "inspection report", args: ["inspect", "report"], features: [] },
      {
        name: "inspection completion",
        args: ["__complete", "inspect", ""],
        features: [],
      },
      {
        name: "database inspection completion",
        args: ["__complete", "inspect", "db", ""],
        features: [],
      },
      { name: "a command of another group", args: ["projects", "list"], features: [] },
      { name: "completion of another group", args: ["__complete", "projects", ""], features: [] },
      { name: "the root version flag", args: ["--version"], features: [] },
    ])("resolves $name by whether it can reach the group", ({ args, features }) =>
      Effect.gen(function* () {
        const env = { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "1" };
        expect(yield* resolve(env, tempRoot.current, args)).toEqual(features);
      }),
    );

    it.effect("ignores an invalid value when the invocation cannot reach the group", () =>
      Effect.gen(function* () {
        const env = { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "maybe" };
        expect(yield* resolve(env, tempRoot.current, ["projects", "list"])).toEqual([]);
        expect(yield* resolve(env, tempRoot.current, ["inspect"])).toEqual([]);
        expect(yield* resolve(env, tempRoot.current, ["inspect", "db", "table-stats"])).toEqual([]);
        expect(yield* resolve(env, tempRoot.current, ["inspect", "report"])).toEqual([]);
      }),
    );

    it.effect("fails with a typed error for an invalid environment value", () =>
      Effect.gen(function* () {
        const error = yield* resolve(
          { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "maybe" },
          tempRoot.current,
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(ExperimentalFeatureFlagError);
        expect(error.message).toBe(
          'Invalid SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED="maybe" (sets experimental.warehouse.enabled): expected true or false.',
        );
      }),
    );
  });
});

const consentCommand = commandTreeFor({ apiFeatures: ["warehouse"] }).get(
  "warehouse enable",
)?.command;

describeHostedConsent("warehouse enable", {
  envelopesErrors: true,
  ...(consentCommand === undefined ? {} : { command: consentCommand }),
  invoke: ({ workdir, yes }) => {
    const { args, sent, run } = execute(["warehouse", "enable", "--schema", "public"], {
      yes,
      route: accepted,
    });
    return {
      run: run.pipe(Effect.provide(cliServices(workdir, args))),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

describe("hosted consent details", () => {
  it.effect.each([
    {
      name: "a disable that deletes data",
      argv: ["warehouse", "disable", "--delete-data"],
      shown: ["delete_data: true", "permanently delete the managed catalog schema"],
    },
    {
      name: "a layout update with a reset",
      argv: [
        "warehouse",
        "tables",
        "layout",
        "update",
        "16385",
        "--body",
        encodeJson({
          data: {
            type: "warehouse_table_layout",
            attributes: { sort_by: null, reset_table: true },
          },
        }),
      ],
      shown: [
        "table_id: 16385",
        "sort_by: null",
        "reset_table: true",
        "Reads are disrupted during the copy",
      ],
    },
    {
      name: "a body field with terminal control characters",
      argv: ["warehouse", "replication", "add", "--schema", "a\u202eb\u009bc"],
      shown: ["schema: a\\u202eb\\u009bc"],
    },
  ])("lists what $name will send before asking", ({ argv, shown }) => {
    const { out, sent, run } = setup(argv, { route: accepted, confirmResponses: [false] });
    return Effect.gen(function* () {
      yield* Effect.exit(run);
      for (const line of shown) expect(out.stderrText).toContain(line);
      expect(sent.filter((request) => request.method !== "GET")).toEqual([]);
    });
  });
});

const disableConsentCommand = commandTreeFor({ apiFeatures: ["warehouse"] }).get(
  "warehouse disable",
)?.command;
describeHostedConsent("warehouse disable", {
  envelopesErrors: true,
  ...(disableConsentCommand === undefined ? {} : { command: disableConsentCommand }),
  invoke: ({ workdir, yes }) => {
    const { args, sent, run } = execute(["warehouse", "disable"], { yes, route: accepted });
    return {
      run: run.pipe(Effect.provide(cliServices(workdir, args))),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

const layoutUpdateConsentCommand = commandTreeFor({ apiFeatures: ["warehouse"] }).get(
  "warehouse tables layout update",
)?.command;
describeHostedConsent("warehouse tables layout update", {
  envelopesErrors: true,
  ...(layoutUpdateConsentCommand === undefined ? {} : { command: layoutUpdateConsentCommand }),
  invoke: ({ workdir, yes }) => {
    const body = { data: { type: "warehouse_table_layout", attributes: { sort_by: null } } };
    const { args, sent, run } = execute(
      ["warehouse", "tables", "layout", "update", "16385", "--body", encodeJson(body)],
      { yes, route: accepted },
    );

    return {
      run: run.pipe(Effect.provide(cliServices(workdir, args))),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

describeHostedConsent("warehouse replication add", {
  envelopesErrors: true,
  command: commandTreeFor({ apiFeatures: ["warehouse"] }).get("warehouse replication add")!.command,
  invoke: ({ workdir, yes, out }) => {
    const { args, sent, run } = execute(
      ["warehouse", "replication", "add", "--schema", "public", "--table", "orders"],
      { yes, route: accepted },
    );
    return {
      run: run.pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            if (out.promptConfirmCalls.length > 0) {
              expect(out.stderrText).toContain("interrupting replication for other tables");
            }
          }),
        ),
        Effect.provide(cliServices(workdir, args)),
      ),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

describeHostedConsent("warehouse replication remove", {
  envelopesErrors: true,
  command: commandTreeFor({ apiFeatures: ["warehouse"] }).get("warehouse replication remove")!
    .command,
  invoke: ({ workdir, yes, out }) => {
    const { args, sent, run } = execute(
      ["warehouse", "replication", "remove", "--schema", "public", "--table", "orders"],
      { yes, route: accepted },
    );
    return {
      run: run.pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            if (out.promptConfirmCalls.length > 0) {
              expect(out.stderrText).toContain("retained copy stops receiving updates");
            }
          }),
        ),
        Effect.provide(cliServices(workdir, args)),
      ),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

describeHostedConsent("warehouse replication resync", {
  envelopesErrors: true,
  command: commandTreeFor({ apiFeatures: ["warehouse"] }).get("warehouse replication resync")!
    .command,
  invoke: ({ workdir, yes, out }) => {
    const { args, sent, run } = execute(
      ["warehouse", "replication", "resync", "--schema", "public", "--table", "orders"],
      { yes, route: accepted },
    );
    return {
      run: run.pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            if (out.promptConfirmCalls.length > 0) {
              expect(out.stderrText).toContain("deleted and rebuilt");
              expect(out.stderrText).toContain("interrupts replication for other tables");
            }
          }),
        ),
        Effect.provide(cliServices(workdir, args)),
      ),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});

describeHostedConsent("warehouse replication restart", {
  envelopesErrors: true,
  command: commandTreeFor({ apiFeatures: ["warehouse"] }).get("warehouse replication restart")!
    .command,
  invoke: ({ workdir, yes }) => {
    const { args, sent, run } = execute(["warehouse", "replication", "restart"], {
      yes,
      route: accepted,
    });
    return {
      run: run.pipe(Effect.provide(cliServices(workdir, args))),
      mutations: () => sent.filter((request) => request.method !== "GET").length,
    };
  },
});
