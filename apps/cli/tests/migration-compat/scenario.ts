import { Data, Effect, FileSystem, Path, Stream } from "effect";
import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { historyDatabase } from "./history-database.ts";
import { startStackOwner } from "./stack-owner.ts";
import { startPgMock, type PgMockHandle } from "../../../cli-e2e/src/server/pg-mock.ts";
import {
  normalizePgPort,
  normalizeStdout,
  type MachineOutput,
  type MachineFormat,
} from "./machine-output.ts";

class ScenarioError extends Data.TaggedError("ScenarioError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface Route {
  readonly body: unknown;
  readonly expectedRequestBody?: unknown;
  readonly streamBody?: () => ReadableStream<Uint8Array>;
  readonly raw?: boolean;
  readonly contentType?: string;
  readonly nextResponse?: { readonly body: unknown; readonly status: number };
  readonly multipart?: () => FormData;
  readonly status?: number;
  readonly required?: boolean;
}

export interface ScenarioCase {
  readonly name: string;
  readonly format: MachineFormat;
  readonly exitCode: number;
  readonly routes: Readonly<Record<string, Route>>;
  readonly jsonSequence?: boolean;
  readonly withoutAccessToken?: boolean;
  /**
   * Point the profile's `dashboard_url` at the test server, as the historical sign-up hints were
   * recorded. Otherwise it is production, which the other recorded dashboard links expect.
   */
  readonly dashboardOnServer?: boolean;
  /** The profile's `project_host`. Defaults to `example.invalid`. */
  readonly projectHost?: string;
  readonly stack?: boolean;
  readonly runningStack?: boolean;
  readonly localStorage?: boolean;
  readonly pg?: ReturnType<PgMockHandle["getState"]>;
  readonly args?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly removedFiles?: readonly string[];
  readonly shadowDatabase?: boolean;
  readonly runningDatabase?: boolean;
  readonly history?: {
    readonly seed: string;
    readonly files: Readonly<Record<string, string>>;
    readonly expected: string;
  };
  readonly normalizeStdout?: (stdout: string, workdir: string, path: Path.Path) => string;
}

export interface Scenario {
  readonly name: string;
  readonly argv: readonly string[];
  readonly cases: readonly ScenarioCase[];
}

export const runCase = Effect.fn("MigrationCompat.runCase")(
  function* (binary: string, scenario: Scenario, testCase: ScenarioCase) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { join } = path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "migration-compat-home-" });
    const requests: string[] = [];
    const unexpected = new Set<string>();
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request, server) {
            const url = new URL(request.url);
            const key = `${request.method} ${url.pathname}${url.search}`;
            const route = url.origin === server.url.origin ? testCase.routes[key] : undefined;
            if (!route) {
              unexpected.add(key);
              return new Response(null, { status: 404 });
            }
            const next = requests.includes(key) ? route.nextResponse : undefined;
            requests.push(key);
            if (route.expectedRequestBody !== undefined) {
              const body = await request.json().catch(() => undefined);
              if (!isDeepStrictEqual(body, route.expectedRequestBody)) {
                unexpected.add(`${key}: unexpected JSON request body`);
                return new Response(null, { status: 400 });
              }
            }
            if (next) return Response.json(next.body, { status: next.status });
            if (route.streamBody)
              return new Response(route.streamBody(), {
                status: route.status,
                headers: { "content-type": "application/json" },
              });
            if (route.multipart) return new Response(route.multipart(), { status: route.status });
            if (route.raw && typeof route.body === "string") {
              return new Response(route.body, {
                status: route.status,
                headers: { "content-type": route.contentType ?? "text/plain" },
              });
            }
            return Response.json(route.body, { status: route.status });
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    );
    const origin = server.url.origin;
    const profile = join(home, "profile.yaml");
    // The dashboard is only linked in output, never requested.
    const dashboardUrl = testCase.dashboardOnServer ? origin : "https://supabase.com/dashboard";
    yield* fs.writeFileString(
      profile,
      `name: migration-compat\napi_url: ${origin}\ndashboard_url: ${dashboardUrl}\nproject_host: ${testCase.projectHost ?? "example.invalid"}\n`,
    );
    const workdir = scenario.argv.includes("<workdir>") ? join(home, "workspace") : home;
    if (workdir !== home) yield* fs.makeDirectory(workdir);
    const seededFiles = new Map<string, string>();
    for (const [relative, contents] of Object.entries(testCase.files ?? {})) {
      const file = path.resolve(workdir, relative);
      if (!file.startsWith(workdir + path.sep)) {
        return yield* new ScenarioError({ message: `Fixture outside workdir: ${relative}` });
      }
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, contents);
      seededFiles.set(relative, file);
    }
    const stack = testCase.runningStack ? yield* startStackOwner(home, workdir) : undefined;
    const db = testCase.history ? yield* historyDatabase() : undefined;
    if (db && testCase.history) {
      yield* db.sql(testCase.history.seed);
      const dir = join(workdir, "supabase", "migrations");
      yield* fs.makeDirectory(dir, { recursive: true });
      for (const [name, contents] of Object.entries(testCase.history.files))
        yield* fs.writeFileString(join(dir, name), contents);
    }
    if (testCase.runningDatabase) {
      // Simulate an already-running database. Never forward commands to the host daemon.
      const docker = join(home, "docker");
      yield* fs.writeFileString(
        docker,
        `#!/bin/sh
case "$1 $2" in
  'container inspect') echo '{"Status":"running","Running":true,"Health":{"Status":"healthy"}}' ;;
  'ps '*|'volume ls'|'container prune'|'network prune'|'volume prune') exit 0 ;;
  *) echo "Unexpected Docker command: $*" >&2; exit 1 ;;
esac
`,
      );
      yield* fs.chmod(docker, 0o700);
    }
    if (testCase.shadowDatabase) {
      const docker = Bun.which("docker");
      if (!docker)
        return yield* new ScenarioError({ message: "Shadow database fixture requires Docker" });
      yield* fs.symlink(docker, join(home, "docker"));
    }
    const pg =
      testCase.pg &&
      (yield* Effect.acquireRelease(Effect.sync(startPgMock), (mock) =>
        Effect.sync(() => mock.stop()),
      ));
    if (pg && testCase.pg) pg.setState(testCase.pg);
    const command = ChildProcess.make(
      binary,
      [...scenario.argv, ...(testCase.args ?? [])].map((arg) => {
        if (db && arg === "<url>") return db.url;
        if (db && arg === "<db>") return `--remote=${db.url}`;
        if (arg === "<pg>" && pg)
          return `--remote=postgresql://postgres:fixture@127.0.0.1:${pg.port}/postgres?sslmode=disable`;
        if (arg === "<format>") return testCase.format;
        if (arg === "<workdir>") return workdir;
        return arg;
      }),
      {
        cwd: home,
        stdin: "ignore",
        extendEnv: false,
        env: {
          PATH: home,
          ...(testCase.runningDatabase
            ? { DOCKER_HOST: `unix://${join(home, "docker.sock")}` }
            : {}),
          HOME: home,
          TMPDIR: home,
          XDG_CONFIG_HOME: home,
          XDG_CACHE_HOME: home,
          XDG_DATA_HOME: home,
          SUPABASE_HOME: home,
          ...(testCase.localStorage ? { SUPABASE_API_EXTERNAL_URL: origin } : {}),
          SUPABASE_PROFILE: profile,
          ...(testCase.withoutAccessToken
            ? {}
            : { SUPABASE_ACCESS_TOKEN: `sbp_${"a".repeat(40)}` }),
          SUPABASE_NO_KEYRING: "1",
          ...(testCase.stack ? { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" } : {}),
          SUPABASE_NO_UPDATE_NOTIFIER: "1",
          DO_NOT_TRACK: "1",
          NO_COLOR: "1",
          HTTP_PROXY: origin,
          HTTPS_PROXY: origin,
          NO_PROXY: "127.0.0.1",
        },
      },
    );
    const child = yield* spawner.spawn(command);
    const [exitCode, out, err] = yield* Effect.all(
      [child.exitCode, Stream.runCollect(child.stdout), Stream.runCollect(child.stderr)],
      { concurrency: "unbounded" },
    );
    yield* Effect.annotateCurrentSpan({ "process.exit_code": exitCode });
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
    // The CLI resolves output files against the physical cwd (e.g. /private/tmp on macOS).
    const canonicalWorkdir = db || testCase.localStorage ? yield* fs.realPath(workdir) : workdir;
    const normalizeFixture = (text: string) =>
      db
        ? text
            .replaceAll(db.socket, "<socket>")
            .replaceAll(canonicalWorkdir, "<workdir>")
            .replaceAll(workdir, "<workdir>")
        : text;
    // Historical agent hints can appear on either stream and link to an ephemeral port.
    const normalizeHint = (text: string) =>
      normalizeFixture(text).replaceAll(`${origin}/sign-up`, "http://127.0.0.1:0/sign-up");
    let stdout = normalizeHint(decoder.decode(Buffer.concat(out)));
    if (stack) stdout = stack.normalize(stdout);
    let stderr = normalizeHint(decoder.decode(Buffer.concat(err)));
    const missing = Object.keys(testCase.routes).filter(
      (key) => testCase.routes[key]?.required && !requests.includes(key),
    );
    if (exitCode !== testCase.exitCode || missing.length || unexpected.size) {
      return yield* new ScenarioError({
        message:
          `${scenario.name}/${testCase.name}: expected exit ${testCase.exitCode}, got ${exitCode}; ` +
          `missing requests: ${missing.join(", ") || "none"}; unexpected requests: ${[...unexpected].join(", ") || "none"}\n` +
          `stdout: ${stdout}\nstderr: ${stderr}`,
      });
    }
    for (const relative of testCase.removedFiles ?? []) {
      const file = seededFiles.get(relative);
      if (file === undefined || (yield* fs.exists(file))) {
        return yield* new ScenarioError({
          message: `${scenario.name}/${testCase.name}: expected seeded file to be removed: ${relative}`,
        });
      }
    }
    if (db && testCase.history) {
      const versions = (yield* db.sql(
        "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version",
      )).trim();
      const { expected } = testCase.history;
      const valid = expected === "<version>" ? /^\d{14}$/u.test(versions) : versions === expected;
      if (!valid)
        return yield* new ScenarioError({
          message: `${testCase.name}: unexpected migration history: ${versions}`,
        });
      if (expected === "<version>") {
        stdout = stdout.replaceAll(versions, expected);
        stderr = stderr.replaceAll(versions, expected);
      }
    }
    const comparableStdout = yield* Effect.try({
      try: () => {
        normalizeStdout(testCase.format, stdout, testCase.jsonSequence);
        return testCase.normalizeStdout?.(stdout, canonicalWorkdir, path) ?? stdout;
      },
      catch: (cause) =>
        new ScenarioError({
          message: `${scenario.name}/${testCase.name}: invalid stdout: ${stdout}\nstderr: ${stderr}`,
          cause,
        }),
    });
    // Docker emits pull progress only on cache misses, and layer IDs vary by architecture.
    const comparableStderr = testCase.shadowDatabase
      ? stderr.replace(
          /^[^\s:]+: Pulling from supabase\/[^\n]+\n(?:[a-f0-9]+: [^\n]*\n)*Digest: sha256:[a-f0-9]+\nStatus: [^\n]+\npublic\.ecr\.aws\/supabase\/[^\n]+\n/gm,
          "",
        )
      : stderr;
    return {
      exitCode,
      stdout: testCase.localStorage
        ? normalizePgPort(testCase.format, comparableStdout, Number(server.url.port))
        : pg
          ? normalizePgPort(testCase.format, comparableStdout, pg.port)
          : comparableStdout,
      stderr: pg
        ? comparableStderr.replaceAll(
            `Target: custom Postgres (127.0.0.1:${pg.port})`,
            "Target: custom Postgres (127.0.0.1:0)",
          )
        : testCase.localStorage
          ? comparableStderr.replaceAll(
              `Target: local stack (127.0.0.1:${server.url.port})`,
              "Target: local stack (127.0.0.1:0)",
            )
          : comparableStderr,
      requests,
    } satisfies MachineOutput;
  },
  Effect.scoped,
  (effect, _binary, _scenario, testCase) =>
    Effect.timeout(effect, testCase.shadowDatabase ? "100 seconds" : "30 seconds"),
);
