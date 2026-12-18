import { describe, expect, it } from "@effect/vitest";
import * as Platform from "../../../shared/runtime/platform.ts";
import { dockerfileServiceImage } from "../../../shared/services/dockerfile-images.ts";
import { slimImagesEnabled } from "../../../shared/services/slim-images.ts";
import {
  Config,
  ConfigProvider,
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
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { projectStateModeLayer } from "../../../shared/config/project-state-mode.ts";
import {
  type ApiHandler,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withConfigEnv,
  withEnvVar,
} from "../../../../tests/helpers/command-mocks.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  assertBlockDrift,
  assertPermissionDrift,
} from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { mockChildProcessSpawner } from "../../../../tests/helpers/child-process-spawner.ts";
import { sanitizeProjectId } from "../../../shared/config/project-id.ts";
import { containerRuntimeNotFoundMessage } from "../../../command-internal/container-cli.ts";
import {
  downloadFunctions,
  functionsDownload as functionsDownloadCalls,
} from "../../../shared/functions/download.ts";
import { functionsLocalConfigLoader } from "../../../command-internal/functions-local-config.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { ConflictingFunctionDownloadFlagsError } from "../../../shared/functions/download.errors.ts";
import { FunctionsApiStatusError } from "../../../shared/functions/functions-api.errors.ts";
import { downloadExecution, type FunctionsDownloadFlags } from "./download.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

const functionsDownload = (flags: FunctionsDownloadFlags, required = Layer.empty) =>
  CommandExecutor.use((executor) => executor.run(downloadExecution, flags, required)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["functions", "download"])]),
  );

const PROJECT_ID = "abcdefghijklmnopqrst";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Sets the spawner's exit code/stdio only for the `docker run ... unbundle`
 * step; earlier Docker calls in the same test already resolved by the time
 * this fires, since `download.ts` awaits each child process sequentially.
 */
function mockDockerUnbundle(
  opts: {
    readonly runExitCode?: number;
    readonly runStdout?: ReadonlyArray<string>;
    readonly runStderr?: ReadonlyArray<string>;
  } = {},
) {
  const spawnerOpts: {
    exitCode?: number;
    stdout?: string[];
    stderr?: string[];
    onSpawn?: (record: { command: string; args: ReadonlyArray<string> }) => void;
  } = { exitCode: 0 };
  spawnerOpts.onSpawn = (record) => {
    if (record.command === "docker" && record.args[0] === "run") {
      spawnerOpts.exitCode = opts.runExitCode ?? 0;
      spawnerOpts.stdout = opts.runStdout === undefined ? [] : [...opts.runStdout];
      spawnerOpts.stderr = opts.runStderr === undefined ? [] : [...opts.runStderr];
    }
  };
  return mockChildProcessSpawner(spawnerOpts);
}

/**
 * Models `docker run ... unbundle` never starting at all (ENOENT), distinct
 * from `mockDockerUnbundle`'s non-zero exit code, which models the container
 * starting but the `unbundle` binary failing. `runChildProcess` surfaces this
 * as an `unknown` cause rather than `{ exitCode, stdout, stderr }`. Every
 * other Docker call succeeds so only the unbundle step fails.
 */
function mockDockerRunSpawnFailure() {
  const spawned: Array<{ command: string; args: ReadonlyArray<string> }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const cmd = ChildProcess.isStandardCommand(command) ? command.command : "";
      const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
      spawned.push({ command: cmd, args });

      if (args[0] === "run") {
        return yield* PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: `${cmd} not found`,
        });
      }

      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0));

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1000 + spawned.length),
        stdout: Stream.empty,
        stderr: Stream.empty,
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
  );

  return {
    get spawned() {
      return spawned;
    },
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  };
}

const tempRoot = useTempWorkdir("supabase-functions-download-legacy-");

const workdirProjectId = Effect.gen(function* () {
  const path = yield* Path.Path;
  return sanitizeProjectId(path.basename(tempRoot.current));
});

const baseFlags: FunctionsDownloadFlags = {
  functionName: Option.some("hello-world"),
  remote: Option.none(),
  projectRef: Option.none(),
  useApi: false,
  useDocker: false,
  legacyBundle: Option.none(),
};

function multipartResponse(
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  {
    metadata = { deno2_entrypoint_path: "source/index.ts" },
    contents = "console.log('legacy native')",
  }: { readonly metadata?: Readonly<Record<string, string>>; readonly contents?: string } = {},
) {
  const boundary = "legacy-download-test";
  const body = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="metadata"',
    "Content-Type: application/json",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="source/index.ts"',
    "",
    contents,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status: 200,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    }),
  );
}

describe("functions download", () => {
  it.effect("downloads a function natively into the legacy workdir", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/body")
          ? Effect.succeed(multipartResponse(request))
          : Effect.succeed(jsonResponse(request, 200, {})),
    });
    const linkedProjectCache = mockLinkedProjectCacheTracked();
    const telemetry = mockTelemetryStateTracked();
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        linkedProjectCache: linkedProjectCache.layer,
        telemetry: telemetry.layer,
      }),
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--remote=abcdefghijklmnopqrst",
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsDownload(baseFlags);

      expect(
        yield* fs.readFileString(
          path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
        ),
      ).toBe("console.log('legacy native')");
      expect(out.stderrText).toContain(
        "Downloaded Function hello-world from project abcdefghijklmnopqrst.",
      );
      expect(linkedProjectCache.cached).toBe(true);
      expect(telemetry.flushed).toBe(true);
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world/body`,
      ]);
      assertPermissionDrift({ command: "functions download", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks a project interactively and fills the linked-project cache on --use-api", () => {
    const out = mockOutput({ format: "text", promptSelectResponses: [PROJECT_ID] });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.succeed(
          request.url === "https://api.supabase.com/v1/projects"
            ? jsonResponse(request, 200, [projectResponse(PROJECT_ID)])
            : request.url === `https://api.supabase.com/v1/projects/${PROJECT_ID}`
              ? jsonResponse(request, 200, projectResponse(PROJECT_ID))
              : request.url.endsWith("/body")
                ? multipartResponse(request)
                : jsonResponse(request, 200, {}),
        ),
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings,
        tty: mockTty({ stdinIsTty: true, stdoutIsTty: true }),
        linkedProjectCache: realLinkedProjectCache({
          httpClient: api.httpClientLayer,
          cliSettings,
        }),
      }),
      cliConfigValuesTestLayer,
      Stdio.layerTest({
        args: Effect.succeed(["functions", "download", "hello-world", "--use-api"]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cachePath = path.join(tempRoot.current, "supabase", ".temp", "linked-project.json");
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* functionsDownload({ ...baseFlags, useApi: true, useDocker: true });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "GET https://api.supabase.com/v1/projects",
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world/body`,
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}`,
      ]);
      expect(out.stderrText).toContain(
        `Downloaded Function hello-world from project ${PROJECT_ID}.`,
      );
      expect(
        yield* fs.readFileString(
          path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
        ),
      ).toBe("console.log('legacy native')");
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: PROJECT_ID,
      });
      assertPermissionDrift({
        command: "functions download",
        activeFlags: { "use-api": true },
        requests: api.requests,
      });
      assertBlockDrift(functionsDownloadCalls, {
        requests: api.requests.filter(({ url }) => url.includes("/functions")),
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fetches the function metadata when the downloaded body names no entrypoint", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/body")
          ? Effect.succeed(multipartResponse(request, { metadata: {} }))
          : Effect.succeed(jsonResponse(request, 200, { entrypoint_path: "source/index.ts" })),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      cliConfigValuesTestLayer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-api",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsDownload({ ...baseFlags, useApi: true, useDocker: true });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world/body`,
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world`,
      ]);
      expect(
        yield* fs.readFileString(
          path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
        ),
      ).toBe("console.log('legacy native')");
      assertPermissionDrift({
        command: "functions download",
        activeFlags: { "use-api": true },
        requests: api.requests,
      });
      assertBlockDrift(functionsDownloadCalls, { requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  function nativeDownloadLayer(
    handler: ApiHandler,
    args: ReadonlyArray<string> = [
      "functions",
      "download",
      "hello-world",
      `--remote=${PROJECT_ID}`,
    ],
  ) {
    return Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out: mockOutput({ format: "text" }),
        api: mockCommandPlatformApi({ handler }),
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      Stdio.layerTest({ args: Effect.succeed(args) }),
    );
  }

  it.effect("downloads an empty function file as an empty file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsDownload(baseFlags);

      expect(
        yield* fs.readFileString(
          path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
        ),
      ).toBe("");
    }).pipe(
      Effect.provide(
        nativeDownloadLayer((request) =>
          request.url.endsWith("/body")
            ? Effect.succeed(multipartResponse(request, { contents: "" }))
            : Effect.succeed(jsonResponse(request, 200, {})),
        ),
      ),
    ),
  );

  it.effect("removes the temporary file when a downloaded file cannot be moved into place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const functionDir = path.join(tempRoot.current, "supabase", "functions", "hello-world");
      yield* fs.makeDirectory(path.join(functionDir, "index.ts", "occupied"), { recursive: true });

      const error = yield* functionsDownload(baseFlags).pipe(Effect.flip);

      expect(error).toMatchObject({
        message: expect.stringMatching(
          /^failed to move Function file into place: source\/index\.ts: E[A-Z]+: /,
        ),
      });
      expect(yield* fs.readDirectory(functionDir)).toEqual(["index.ts"]);
    }).pipe(
      Effect.provide(
        nativeDownloadLayer((request) =>
          request.url.endsWith("/body")
            ? Effect.succeed(multipartResponse(request))
            : Effect.succeed(jsonResponse(request, 200, {})),
        ),
      ),
    ),
  );

  it.effect("reports malformed function metadata JSON", () =>
    Effect.gen(function* () {
      const error = yield* functionsDownload(baseFlags).pipe(Effect.flip);

      expect(error).toMatchObject({
        message: "failed to get function metadata: Expected a valid JSON string",
      });
    }).pipe(
      Effect.provide(
        nativeDownloadLayer((request) =>
          request.url.endsWith("/body")
            ? Effect.succeed(multipartResponse(request, { metadata: {} }))
            : Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("{", { status: 200 })),
              ),
        ),
      ),
    ),
  );

  it.effect.each([
    {
      name: "malformed JSON",
      body: "{",
      message: "failed to read functions list: Expected a valid JSON string",
    },
    {
      name: "a non-array body",
      body: "{}",
      message: "failed to read functions list: expected functions list response to be an array",
    },
    {
      name: "a non-string slug",
      body: '[{"slug":1}]',
      message: "failed to read functions list: expected function slug to be a string, got number",
    },
  ])("reports a functions list response with $name", ({ body, message }) =>
    Effect.gen(function* () {
      const error = yield* functionsDownload({ ...baseFlags, functionName: Option.none() }).pipe(
        Effect.flip,
      );

      expect(error).toMatchObject({ message });
    }).pipe(
      Effect.provide(
        nativeDownloadLayer(
          (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })),
            ),
          ["functions", "download", `--remote=${PROJECT_ID}`],
        ),
      ),
    ),
  );

  it.live("reports a temp directory that cannot be created for the eszip download", () => {
    const child = mockChildProcessSpawner({ exitCode: 0 });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
      // A dangling `.temp` link reads as unlinked yet cannot be created.
      yield* fs.symlink(
        path.join(tempRoot.current, "missing-target"),
        path.join(tempRoot.current, "supabase", ".temp"),
      );

      const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

      expect(error).toMatchObject({
        message: expect.stringMatching(/^failed to mkdir: E[A-Z]+: .*\.temp/),
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          nativeDownloadLayer(
            (request) => Effect.succeed(jsonResponse(request, 200, {})),
            ["functions", "download", "hello-world", "--use-docker", `--remote=${PROJECT_ID}`],
          ),
          child.layer,
        ),
      ),
    );
  });

  it.live("reports an eszip path that cannot be written as the raw host error", () => {
    const child = mockChildProcessSpawner({ exitCode: 0 });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(
        path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
        { recursive: true },
      );

      const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

      expect(error).toMatchObject({
        message: expect.stringMatching(
          /^failed to download file: E[A-Z]+: .*output_hello-world\.eszip/,
        ),
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          nativeDownloadLayer(
            (request) => Effect.succeed(jsonResponse(request, 200, {})),
            ["functions", "download", "hello-world", "--use-docker", `--remote=${PROJECT_ID}`],
          ),
          child.layer,
        ),
      ),
    );
  });

  it.live("prints the raw host error when the temporary eszip cannot be removed", () => {
    const out = mockOutput({ format: "text" });
    const child = mockChildProcessSpawner({
      exitCode: 0,
      beforeSpawn: (record) =>
        record.command === "docker" && record.args[0] === "run"
          ? Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const eszipPath = path.join(
                tempRoot.current,
                "supabase",
                ".temp",
                "output_hello-world.eszip",
              );
              yield* fs.remove(eszipPath);
              yield* fs.makeDirectory(path.join(eszipPath, "occupied"), { recursive: true });
            }).pipe(Effect.provide(Platform.layer), Effect.orDie)
          : Effect.void,
    });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api: mockCommandPlatformApi({
          handler: (request) => Effect.succeed(jsonResponse(request, 200, {})),
        }),
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      expect(out.stderrText).toMatch(
        /ENOTEMPTY: directory not empty, rmdir '.*output_hello-world\.eszip'\n/,
      );
    }).pipe(Effect.provide(layer));
  });

  it.live("runs the native Docker unbundle path by default, with no flags passed", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    // Non-empty stdout/stderr exercises both the text-mode stdout routing
    // and always-to-stderr branches in `downloadWithDockerUnbundle`.
    const child = mockDockerUnbundle({
      runStdout: ["unbundle: wrote index.ts"],
      runStderr: ["unbundle: warning about deno.json"],
    });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed(["functions", "download", "hello-world", `--remote=${PROJECT_ID}`]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world/body`,
      ]);
      assertPermissionDrift({ command: "functions download", requests: api.requests });
      expect(
        child.spawned.some((spawned) => spawned.command === "docker" && spawned.args[0] === "run"),
      ).toBe(true);
      expect(out.stderrText).toContain("Downloading function: hello-world\n");
      expect(out.stdoutText).toContain("unbundle: wrote index.ts\n");
      expect(out.stderrText).toContain("unbundle: warning about deno.json\n");
      // Unlike the server-side path, the native Docker path never prints a
      // "Downloaded Function ..." success line.
      expect(out.stderrText).not.toContain("Downloaded Function");
      // No `--debug` — the temp eszip file is removed after the run.
      expect(
        yield* fs.exists(
          path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "does not treat the --use-docker default as conflicting with an explicit --use-api",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi({
        handler: (request) =>
          request.url.endsWith("/body")
            ? Effect.succeed(multipartResponse(request))
            : Effect.succeed(jsonResponse(request, 200, {})),
      });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-api",
            "--remote=abcdefghijklmnopqrst",
          ]),
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // `useDocker: true` reflects the flag's own default, unaffected by
        // the explicit `--use-api`.
        yield* functionsDownload({ ...baseFlags, useApi: true, useDocker: true });

        expect(
          yield* fs.readFileString(
            path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
          ),
        ).toBe("console.log('legacy native')");
      }).pipe(Effect.provide(layer));
    },
  );

  it.live(
    "still runs the native Docker unbundle path when --use-api=false is passed explicitly",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-api=false",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        // The override is value-based, not presence-based: an explicit
        // `--use-api=false` leaves `--use-docker`'s own default (true) in effect.
        yield* functionsDownload({ ...baseFlags, useApi: false, useDocker: true });

        expect(
          child.spawned.some(
            (spawned) => spawned.command === "docker" && spawned.args[0] === "run",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.live(
    "emits a JSON success envelope when running the native Docker path in machine-output mode",
    () => {
      const out = mockOutput({ format: "json" });
      const api = mockCommandPlatformApi();
      // Non-empty container stdout exercises the machine-mode branch that
      // routes it to stderr, keeping stdout payload-only.
      const child = mockDockerUnbundle({ runStdout: ["unbundle: wrote index.ts"] });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            `--remote=${PROJECT_ID}`,
            "--output-format",
            "json",
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(
          child.spawned.some(
            (spawned) => spawned.command === "docker" && spawned.args[0] === "run",
          ),
        ).toBe(true);
        expect(out.stderrText).toContain("unbundle: wrote index.ts\n");
        expect(yield* decodeJson(out.stdoutText)).toEqual({
          function_slugs: ["hello-world"],
          project_ref: PROJECT_ID,
          message: "Downloaded Edge Function source.",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.live("lists remote functions and downloads each natively via Docker in machine mode", () => {
    const out = mockOutput({ format: "json" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/functions")
          ? Effect.succeed(
              jsonResponse(request, 200, [{ slug: "hello-world" }, { slug: "goodbye-world" }]),
            )
          : Effect.succeed(jsonResponse(request, 200, {})),
    });
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          `--remote=${PROJECT_ID}`,
          "--output-format",
          "json",
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({
        ...baseFlags,
        functionName: Option.none(),
        useDocker: true,
      });

      expect(
        child.spawned.filter(
          (spawned) => spawned.command === "docker" && spawned.args[0] === "run",
        ),
      ).toHaveLength(2);
      // The edge-runtime image is resolved/pulled once per invocation, not
      // once per function; see `PulledEdgeRuntimeImage` in `download.ts`.
      expect(
        child.spawned.filter(
          (spawned) =>
            spawned.command === "docker" &&
            spawned.args[0] === "image" &&
            spawned.args[1] === "inspect",
        ),
      ).toHaveLength(1);
      expect(yield* decodeJson(out.stdoutText)).toEqual({
        function_slugs: ["hello-world", "goodbye-world"],
        project_ref: PROJECT_ID,
        message: "Downloaded Edge Function source.",
      });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions`,
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/hello-world/body`,
        `GET https://api.supabase.com/v1/projects/${PROJECT_ID}/functions/goodbye-world/body`,
      ]);
      assertPermissionDrift({ command: "functions download", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.live("runs docker with the expected binds, network, and unbundle command", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      // Bind order and network reuse the same primitives as `deploy.ts`'s
      // own Docker-bundling path.
      expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
        command: "docker",
        args: ["network", "inspect", `supabase_network_${yield* workdirProjectId}`],
      });
      expect(child.spawned.find((spawned) => spawned.args[0] === "volume")).toEqual({
        command: "docker",
        args: [
          "volume",
          "create",
          "--label",
          `com.supabase.cli.project=${yield* workdirProjectId}`,
          "--label",
          `com.docker.compose.project=supabase_${(yield* workdirProjectId).toLowerCase()}`,
          `supabase_edge_runtime_${yield* workdirProjectId}`,
        ],
      });

      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      const hostEszipPath = path.resolve(
        tempRoot.current,
        "supabase",
        ".temp",
        "output_hello-world.eszip",
      );
      const functionsDir = path.resolve(tempRoot.current, "supabase", "functions");
      expect(runCommand?.args).toContain(
        `supabase_edge_runtime_${yield* workdirProjectId}:/root/.cache/deno:rw`,
      );
      expect(runCommand?.args).toContain(
        `${hostEszipPath}:/root/eszips/output_hello-world.eszip:ro`,
      );
      expect(runCommand?.args).toContain(`${functionsDir}:/home/deno:rw`);
      expect(runCommand?.args).toContain("--network");
      expect(runCommand?.args).toContain(`supabase_network_${yield* workdirProjectId}`);
      // The unbundle tail is always the last 6 args regardless of whether
      // `--add-host` (Linux-only) was inserted before it.
      expect(runCommand?.args.slice(-6)).toEqual([
        `public.ecr.aws/${dockerfileServiceImage("edgeruntime", yield* slimImagesEnabled)}`,
        "unbundle",
        "--eszip",
        "/root/eszips/output_hello-world.eszip",
        "--output",
        "/home/deno/hello-world",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.live("omits named cache volumes when the Bitbucket marker is explicitly empty", () => {
    // The bind is dropped entirely, not just its explicit creation step:
    // `docker run -v <name>:...` would otherwise still implicitly create the
    // volume, which Bitbucket's restricted Docker environment disallows.
    // `deploy.ts`'s `buildDockerBinds` applies the same carve-out.
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return withConfigEnv(
      { BITBUCKET_CLONE_DIR: "" },
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).not.toContain(
          `supabase_edge_runtime_${yield* workdirProjectId}:/root/.cache/deno:rw`,
        );
        const hostEszipPath = path.resolve(
          tempRoot.current,
          "supabase",
          ".temp",
          "output_hello-world.eszip",
        );
        expect(runCommand?.args).toContain(
          `${hostEszipPath}:/root/eszips/output_hello-world.eszip:ro`,
        );
        expect(child.spawned.some((spawned) => spawned.args[0] === "volume")).toBe(false);
      }),
    ).pipe(Effect.provide(layer));
  });

  it.live("requests the raw eszip body instead of a negotiated JSON response", () => {
    // The generated contract marks this response `kind: "json"`, so
    // `executeRaw` would otherwise default to `Accept: application/json` and
    // risk a negotiated response instead of the raw eszip body.
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      const bodyRequest = api.requests.find((request) => request.url.endsWith("/hello-world/body"));
      expect(bodyRequest?.headers["accept"]).toBe("*/*");
    }).pipe(Effect.provide(layer));
  });

  it.live("uses an explicit --network-id override instead of the derived network name", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
          "--network-id",
          "custom-network",
        ]),
      }),
    );

    return Effect.gen(function* () {
      // `--network-id` is a persistent root flag, not registered on
      // `functions download` itself, so `lastExplicitLongFlagValue` scans the
      // whole argv unscoped.
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
        command: "docker",
        args: ["network", "inspect", "custom-network"],
      });
      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      expect(runCommand?.args).toContain("custom-network");
      expect(runCommand?.args).not.toContain(`supabase_network_${yield* workdirProjectId}`);
    }).pipe(Effect.provide(layer));
  });

  it.live(
    "falls back to the generated network name when --network-id is passed with an empty value",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
            "--network-id=",
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
          command: "docker",
          args: ["network", "inspect", `supabase_network_${yield* workdirProjectId}`],
        });
        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).toContain(`supabase_network_${yield* workdirProjectId}`);
      }).pipe(Effect.provide(layer));
    },
  );

  it.live("honors the final occurrence of a repeated --network-id flag", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
          "--network-id",
          "old-network",
          "--network-id",
          "custom-network",
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      expect(runCommand?.args).toContain("custom-network");
      expect(runCommand?.args).not.toContain("old-network");
    }).pipe(Effect.provide(layer));
  });

  it.live(
    "falls back to the generated network name when the final --network-id occurrence is empty",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
            "--network-id",
            "custom-network",
            "--network-id=",
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).toContain(`supabase_network_${yield* workdirProjectId}`);
        expect(runCommand?.args).not.toContain("custom-network");
      }).pipe(Effect.provide(layer));
    },
  );

  it.live(
    "does not climb to an ancestor project's config.toml for the Docker download path",
    () => {
      // A nested workdir without its own config.toml is named after the workdir,
      // not an ancestor's `project_id` and not `--remote`.
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const nestedWorkdir = `${tempRoot.current}/nested`;
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: nestedWorkdir }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(nestedWorkdir, { recursive: true });
        yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(tempRoot.current, "supabase", "config.toml"),
          ['project_id = "ancestor-project"', ""].join("\n"),
        );

        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
          command: "docker",
          args: ["network", "inspect", "supabase_network_nested"],
        });
        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).toContain("supabase_network_nested");
        expect(runCommand?.args).not.toContain("supabase_network_ancestor-project");
      }).pipe(Effect.provide(layer));
    },
  );

  it.live("prefers config.json over config.toml for the Docker download path", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tempRoot.current, "supabase", "config.toml"),
        ['project_id = "toml-project"', ""].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(tempRoot.current, "supabase", "config.json"),
        '{"project_id":"json-project"}',
      );

      yield* functionsDownload({ ...baseFlags, useDocker: true });

      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      expect(runCommand?.args).toContain("supabase_network_json-project");
      expect(runCommand?.args).not.toContain("supabase_network_toml-project");
    }).pipe(Effect.provide(layer));
  });

  it.live("skips network creation for a container: network mode", () => {
    // `--network-id container:redis` attaches to another container's network
    // stack, so no network is inspected or created for it; the mode is
    // passed straight through to `docker run --network`.
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
          "--network-id",
          "container:redis",
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toBeUndefined();
      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      expect(runCommand?.args).toContain("container:redis");
    }).pipe(Effect.provide(layer));
  });

  it.live("does not double-prefix an already v-prefixed edge-runtime-version pin", () => {
    // The pin file's raw content is appended verbatim after the image's `:`,
    // so an already-`v`-prefixed pin (see edge-runtime-image.unit.test.ts)
    // must not get a second `v`.
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tempRoot.current, "supabase", ".temp"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(tempRoot.current, "supabase", ".temp", "edge-runtime-version"),
        "v9.9.9\n",
      );

      yield* functionsDownload({ ...baseFlags, useDocker: true });

      const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
      expect(runCommand?.args.slice(-6)[0]).toBe("public.ecr.aws/supabase/edge-runtime:v9.9.9");
    }).pipe(Effect.provide(layer));
  });

  it.live("keeps the temporary eszip file when --debug is passed", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
          "--debug",
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* functionsDownload({ ...baseFlags, useDocker: true });

      expect(
        yield* fs.exists(
          path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.live(
    "removes the temporary eszip file when --debug=false overrides the flag's own presence",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
            "--debug=false",
          ]),
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(
          yield* fs.exists(
            path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.live(
    "unbundles from a per-run directory under SUPABASE_HOME/tmp in stack state mode and removes it afterwards",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const supabaseHome = `${tempRoot.current}/home`;
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current, supabaseHome }),
        }),
        projectStateModeLayer("stack"),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );
      const eszipBinds = (args: ReadonlyArray<string> | undefined) =>
        (args ?? []).filter((arg) => arg.endsWith(":/root/eszips/output_hello-world.eszip:ro"));

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* functionsDownload({ ...baseFlags, useDocker: true });
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        const hostEszipDirs = child.spawned
          .filter((spawned) => spawned.args[0] === "run")
          .flatMap((spawned) => eszipBinds(spawned.args))
          .map((bind) => path.dirname(bind.slice(0, bind.indexOf(":/root/eszips/"))));
        expect(hostEszipDirs).toHaveLength(2);
        expect(hostEszipDirs[0]).not.toBe(hostEszipDirs[1]);
        for (const dir of hostEszipDirs) {
          expect(path.dirname(dir)).toBe(path.join(supabaseHome, "tmp"));
          expect(path.basename(dir)).toMatch(/^\.supabase-eszip-hello-world-/);
          expect(yield* fs.exists(dir)).toBe(false);
        }
        expect(yield* fs.exists(path.join(tempRoot.current, "supabase", ".temp"))).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails on an invalid project config before falling back when Docker is not running",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      // Every docker command (including the `docker info` probe) fails,
      // modeling Docker not running.
      const child = mockChildProcessSpawner({ exitCode: 1 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed(["functions", "download", "hello-world", `--remote=${PROJECT_ID}`]),
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(tempRoot.current, "supabase", "config.toml"),
          ["[edge_runtime]", "deno_version = 3", ""].join("\n"),
        );

        const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          message: "Failed reading config: Invalid edge_runtime.deno_version: 3.",
        });
        expect(api.requests).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  describe("docker unbundle container failures", () => {
    it.live("fails with the redeploy suggestion when the container exits non-zero", () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockDockerUnbundle({ runExitCode: 1, runStderr: ["boom"] });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          message: "error running container: exit 1",
          suggestion:
            "\nRetry with supabase functions download --use-api hello-world to unbundle server-side. If that also fails and the Function was deployed with a CLI older than 1.120.0, redeploy it with the current CLI.",
        });
      }).pipe(Effect.provide(layer));
    });

    it.live(
      "prepends the deno v2 suggestion when deno_version is 1 and the container reports an invalid eszip",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockDockerUnbundle({
          runExitCode: 1,
          // Full-line, case-insensitive match required; a substring like
          // "error: invalid eszip v2 header" would not fire the suggestion.
          runStderr: ["invalid eszip v2"],
        });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              "--use-docker",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", "config.toml"),
            ["[edge_runtime]", "deno_version = 1", ""].join("\n"),
          );

          const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(
            Effect.flip,
          );

          expect(error).toBeInstanceOf(Error);
          expect(error).toMatchObject({
            message: "error running container: exit 1",
            suggestion:
              `Please use deno v2 in ${tempRoot.current}/supabase/config.toml to download this Function:\n\n[edge_runtime]\ndeno_version = 2\n` +
              "\nRetry with supabase functions download --use-api hello-world to unbundle server-side. If that also fails and the Function was deployed with a CLI older than 1.120.0, redeploy it with the current CLI.",
          });
        }).pipe(Effect.provide(layer));
      },
    );

    it.live(
      "does not prepend the deno v2 suggestion when deno_version is 1 but the container's error is unrelated",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockDockerUnbundle({ runExitCode: 1, runStderr: ["permission denied"] });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              "--use-docker",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", "config.toml"),
            ["[edge_runtime]", "deno_version = 1", ""].join("\n"),
          );

          const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(
            Effect.flip,
          );

          expect(error).toMatchObject({
            suggestion:
              "\nRetry with supabase functions download --use-api hello-world to unbundle server-side. If that also fails and the Function was deployed with a CLI older than 1.120.0, redeploy it with the current CLI.",
          });
        }).pipe(Effect.provide(layer));
      },
    );
  });

  it.live("fails when ensureDockerNetwork can't create a missing network", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const spawnerOpts: {
      exitCode?: number;
      stderr?: string[];
      onSpawn?: (record: { command: string; args: ReadonlyArray<string> }) => void;
    } = { exitCode: 0 };
    spawnerOpts.onSpawn = (record) => {
      spawnerOpts.exitCode = record.command === "docker" && record.args[0] === "network" ? 1 : 0;
      spawnerOpts.stderr = ["permission denied"];
    };
    const child = mockChildProcessSpawner(spawnerOpts);
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "hello-world",
          "--use-docker",
          `--remote=${PROJECT_ID}`,
        ]),
      }),
    );

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: `failed to create docker network: supabase_network_${yield* workdirProjectId}`,
      });
      expect(child.spawned.some((spawned) => spawned.args[0] === "volume")).toBe(false);
      expect(child.spawned.some((spawned) => spawned.args[0] === "run")).toBe(false);
      // `Effect.ensuring` wraps the whole Docker-extraction sequence, so the
      // temp eszip is cleaned up even though the failure happened before
      // Docker ever ran.
      expect(
        yield* fs.exists(
          path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "fails with the docker-step prefix when the unbundle container itself cannot be spawned",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockDockerRunSpawnFailure();
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(Effect.flip);

        // Distinct from the self-describing `ensureDockerNetwork`/
        // `ensureDockerNamedVolume` failures above: a bare spawn/runtime-not-found
        // failure carries no context of its own, so `withDockerStepFailure` adds one.
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          message: `failed to run the edge-runtime unbundle container: ${containerRuntimeNotFoundMessage}`,
          suggestion:
            "\nRetry with supabase functions download --use-api hello-world to unbundle server-side. If that also fails and the Function was deployed with a CLI older than 1.120.0, redeploy it with the current CLI.",
        });
        expect(child.spawned.some((spawned) => spawned.args[0] === "run")).toBe(true);
        expect(
          yield* fs.exists(
            path.join(tempRoot.current, "supabase", ".temp", "output_hello-world.eszip"),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.live("prints the empty-project summary even when required cleanup fails", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) => Effect.succeed(jsonResponse(request, 200, [])),
    });
    const required = Layer.effectDiscard(Effect.addFinalizer(() => Effect.die("cleanup failed")));
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsDownload(
          {
            ...baseFlags,
            functionName: Option.none(),
            useApi: true,
            useDocker: false,
          },
          required,
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.stderrText).toContain(`No functions found in project  ${PROJECT_ID}\n`);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          Stdio.layerTest({
            args: Effect.succeed(["functions", "download", "--use-api", `--remote=${PROJECT_ID}`]),
          }),
          mockChildProcessSpawner({ exitCode: 0 }).layer,
        ),
      ),
    );
  });

  it.live("reports no functions found when the project is empty in machine mode", () => {
    const out = mockOutput({ format: "json" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/functions")
          ? Effect.succeed(jsonResponse(request, 200, []))
          : Effect.succeed(jsonResponse(request, 200, {})),
    });
    // Stand-in for the real `ChildProcessSpawner`: `useDocker: true` still
    // probes `docker info` even with no functions to download, so this must
    // not spawn a real `docker` process.
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "--remote=abcdefghijklmnopqrst",
          "--output-format",
          "json",
        ]),
      }),
    );

    return Effect.gen(function* () {
      yield* functionsDownload({
        ...baseFlags,
        functionName: Option.none(),
        useDocker: true,
      });

      expect(yield* decodeJson(out.stdoutText)).toEqual({
        function_slugs: [],
        project_ref: PROJECT_ID,
        message: "No functions found.",
      });
    }).pipe(Effect.provide(layer));
  });

  it.live("fails when the pre-flight function list fails in machine mode", () => {
    const out = mockOutput({ format: "json" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/functions")
          ? Effect.succeed(jsonResponse(request, 500, { message: "unavailable" }))
          : Effect.succeed(jsonResponse(request, 200, {})),
    });
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "--remote=abcdefghijklmnopqrst",
          "--output-format",
          "json",
        ]),
      }),
    );

    return Effect.gen(function* () {
      const exit = yield* functionsDownload({
        ...baseFlags,
        functionName: Option.none(),
        useDocker: true,
      }).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.live("fails loudly instead of silently dropping a malformed function-list entry", () => {
    // A missing "slug" key decodes to the empty string, then fails
    // `ValidateFunctionSlug` in `downloadAll` rather than being silently
    // dropped from the list.
    const out = mockOutput({ format: "json" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        request.url.endsWith("/functions")
          ? Effect.succeed(jsonResponse(request, 200, [{}]))
          : Effect.succeed(jsonResponse(request, 200, {})),
    });
    const child = mockChildProcessSpawner({ exitCode: 0 });
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      child.layer,
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "--remote=abcdefghijklmnopqrst",
          "--output-format",
          "json",
        ]),
      }),
    );

    return Effect.gen(function* () {
      const exit = yield* functionsDownload({
        ...baseFlags,
        functionName: Option.none(),
        useDocker: true,
      }).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(out.failures).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "attaches the first function's on-disk directory to the failure when a later function's download fails",
    () => {
      // The failure must carry the first function's already-written directory
      // via `writtenSoFar`, since `pull.aggregate.ts`'s `hasWrittenSoFar`
      // needs it to avoid claiming `written: []` on a partial success.
      const out = mockOutput({ format: "text" });
      const cache = mockLinkedProjectCacheTracked();
      const telemetry = mockTelemetryStateTracked();
      const api = mockCommandPlatformApi({
        handler: (request) =>
          request.url.endsWith("/functions")
            ? Effect.succeed(
                jsonResponse(request, 200, [{ slug: "hello-world" }, { slug: "goodbye-world" }]),
              )
            : request.url.endsWith("/hello-world/body")
              ? Effect.succeed(multipartResponse(request))
              : request.url.endsWith("/goodbye-world/body")
                ? Effect.succeed(jsonResponse(request, 500, { message: "unavailable" }))
                : Effect.succeed(jsonResponse(request, 200, {})),
      });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        Stdio.layerTest({
          args: Effect.succeed(["functions", "download", `--remote=${PROJECT_ID}`]),
        }),
        cache.layer,
        telemetry.layer,
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // `useDocker: false` forces the native server-side path, not the
        // Docker-unbundle one.
        const error = yield* functionsDownload({
          ...baseFlags,
          functionName: Option.none(),
        }).pipe(Effect.flip);

        expect(out.stderrText).toContain(
          `Downloaded Function hello-world from project ${PROJECT_ID}.`,
        );
        expect(out.stderrText).not.toContain("Successfully downloaded all functions");
        expect(cache.cachedRef).toBe(PROJECT_ID);
        expect(cache.cacheCount).toBe(1);
        expect(telemetry.flushCount).toBe(1);
        expect(error).toBeInstanceOf(FunctionsApiStatusError);
        expect(error).toMatchObject({
          status: 500,
          writtenSoFar: [path.resolve(tempRoot.current, "supabase", "functions", "hello-world")],
        });
        expect(
          yield* fs.readFileString(
            path.join(tempRoot.current, "supabase", "functions", "hello-world", "index.ts"),
          ),
        ).toBe("console.log('legacy native')");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects an invalid slug before any download work happens", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const layer = Layer.mergeAll(
      cliConfigValuesTestLayer,
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
      }),
      Stdio.layerTest({
        args: Effect.succeed([
          "functions",
          "download",
          "../../etc",
          "--remote=abcdefghijklmnopqrst",
        ]),
      }),
    );

    return Effect.gen(function* () {
      const exit = yield* functionsDownload({
        ...baseFlags,
        functionName: Option.some("../../etc"),
        useDocker: true,
      }).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "rejects conflicting bundlers before target resolution and still flushes telemetry",
    () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const cache = mockLinkedProjectCacheTracked();
      const telemetry = mockTelemetryStateTracked();
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        cache.layer,
        telemetry.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "--use-api",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        const error = yield* functionsDownload({
          ...baseFlags,
          useApi: true,
          useDocker: true,
          remote: Option.some({ _tag: "Ref", ref: PROJECT_ID }),
        }).pipe(Effect.flip);

        expect(out.stderrText).not.toContain("Target:");
        expect(cache.cacheCount).toBe(0);
        expect(telemetry.flushCount).toBe(1);

        expect(error).toBeInstanceOf(ConflictingFunctionDownloadFlagsError);
        if (!(error instanceof ConflictingFunctionDownloadFlagsError)) {
          throw new Error(`unexpected error: ${String(error)}`);
        }
        expect(error.message).toBe(
          "if any flags in the group [use-api use-docker] are set none of the others can be; [use-api use-docker] were all set",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  describe("Config.Validate / dotenv / env-override parity (CLI-1963)", () => {
    it.effect(
      "fails before any Docker/API work when config.toml has an explicit empty project_id",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockChildProcessSpawner({ exitCode: 0 });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", "config.toml"),
            'project_id = ""\n',
          );

          const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(
            Effect.flip,
          );

          expect(error).toBeInstanceOf(Error);
          expect(error).toMatchObject({ message: "Missing required field in config: project_id" });
          expect(api.requests).toEqual([]);
          expect(child.spawned).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "fails before any Docker/API work on an unrelated Config.Validate branch (unsupported Postgres major version)",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockChildProcessSpawner({ exitCode: 0 });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", "config.toml"),
            ['project_id = "test-project"', "", "[db]", "major_version = 12", ""].join("\n"),
          );

          const error = yield* functionsDownload({ ...baseFlags, useDocker: true }).pipe(
            Effect.flip,
          );

          expect(error).toBeInstanceOf(Error);
          expect(error).toMatchObject({
            message:
              "Postgres version 12.x is unsupported. To use the CLI, either start a new project or follow project migration steps here: https://supabase.com/docs/guides/database#migrating-between-projects.",
          });
          expect(api.requests).toEqual([]);
          expect(child.spawned).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.live(
      "resolves the deno v1 edge-runtime image tag when SUPABASE_EDGE_RUNTIME_DENO_VERSION=1 overrides an unset config value",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockChildProcessSpawner({ exitCode: 0 });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              "--use-docker",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          yield* functionsDownload({ ...baseFlags, useDocker: true });

          const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
          expect(runCommand?.args.slice(-6)[0]).toBe(
            "public.ecr.aws/supabase/edge-runtime:v1.68.4",
          );
        }).pipe(Effect.provide(layer), (body) =>
          withEnvVar("SUPABASE_EDGE_RUNTIME_DENO_VERSION", "1", body),
        );
      },
    );

    it.live(
      "uses SUPABASE_NETWORK_ID as the docker network when no --network-id flag is passed",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockChildProcessSpawner({ exitCode: 0 });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              "--use-docker",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          yield* functionsDownload({ ...baseFlags, useDocker: true });

          expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
            command: "docker",
            args: ["network", "inspect", "env-network"],
          });
          const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
          expect(runCommand?.args).toContain("env-network");
        }).pipe(Effect.provide(layer), (body) =>
          withConfigEnv({ SUPABASE_NETWORK_ID: "env-network" }, body),
        );
      },
    );

    it.live("prefers an explicit --network-id flag over SUPABASE_NETWORK_ID", () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
            "--network-id",
            "flag-network",
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(child.spawned.find((spawned) => spawned.args[0] === "network")).toEqual({
          command: "docker",
          args: ["network", "inspect", "flag-network"],
        });
        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).toContain("flag-network");
        expect(runCommand?.args).not.toContain("env-network");
      }).pipe(Effect.provide(layer), (body) =>
        withConfigEnv({ SUPABASE_NETWORK_ID: "env-network" }, body),
      );
    });

    it.live(
      "resolves a registry override configured only via project dotenv, not the ambient shell",
      () => {
        const out = mockOutput({ format: "text" });
        const api = mockCommandPlatformApi();
        const child = mockChildProcessSpawner({ exitCode: 0 });
        const layer = Layer.mergeAll(
          cliConfigValuesTestLayer,
          buildTestRuntime({
            out,
            api,
            cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
          }),
          child.layer,
          Stdio.layerTest({
            args: Effect.succeed([
              "functions",
              "download",
              "hello-world",
              "--use-docker",
              `--remote=${PROJECT_ID}`,
            ]),
          }),
        );

        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(tempRoot.current, "supabase"), { recursive: true });
          yield* fs.writeFileString(
            path.join(tempRoot.current, "supabase", ".env"),
            "SUPABASE_INTERNAL_IMAGE_REGISTRY=ghcr.io\n",
          );

          yield* functionsDownload({ ...baseFlags, useDocker: true });

          const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
          expect(runCommand?.args.slice(-6)[0]).toBe(
            `ghcr.io/${dockerfileServiceImage("edgeruntime", yield* slimImagesEnabled)}`,
          );
          expect(
            child.spawned.filter(
              (spawned) => spawned.args[0] === "image" && spawned.args[1] === "inspect",
            ),
          ).toHaveLength(1);
          const ambient = yield* Config.option(
            Config.String("SUPABASE_INTERNAL_IMAGE_REGISTRY"),
          ).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
            ),
          );
          expect(Option.isNone(ambient)).toBe(true);
        }).pipe(Effect.provide(layer));
      },
    );

    it.live("falls back to the GHCR candidate when the ECR image cannot be inspected", () => {
      // Simulates a clean cache miss (non-zero exit, "not found" stderr) so
      // `hasLocalImage` moves to the next candidate without entering the
      // sleeping pull-retry loop.
      const spawnerOpts: {
        exitCode?: number;
        stderr?: string[];
        onSpawn?: (record: { command: string; args: ReadonlyArray<string> }) => void;
      } = { exitCode: 0 };
      spawnerOpts.onSpawn = (record) => {
        if (
          record.command === "docker" &&
          record.args[0] === "image" &&
          record.args[1] === "inspect"
        ) {
          const image = record.args[2] ?? "";
          const isEcrCandidate = image.startsWith("public.ecr.aws/");
          spawnerOpts.exitCode = isEcrCandidate ? 1 : 0;
          spawnerOpts.stderr = isEcrCandidate ? [`Error: No such image: ${image}`] : [];
          return;
        }
        spawnerOpts.exitCode = 0;
        spawnerOpts.stderr = [];
      };
      const child = mockChildProcessSpawner(spawnerOpts);

      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        expect(
          child.spawned.filter(
            (spawned) => spawned.args[0] === "image" && spawned.args[1] === "inspect",
          ),
        ).toHaveLength(2);
        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args.slice(-6)[0]).toBe(
          `ghcr.io/${dockerfileServiceImage("edgeruntime", yield* slimImagesEnabled)}`,
        );
      }).pipe(Effect.provide(layer));
    });

    it.live("labels the unbundle container with the project id derived from the workdir", () => {
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi();
      const child = mockChildProcessSpawner({ exitCode: 0 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed([
            "functions",
            "download",
            "hello-world",
            "--use-docker",
            `--remote=${PROJECT_ID}`,
          ]),
        }),
      );

      return Effect.gen(function* () {
        yield* functionsDownload({ ...baseFlags, useDocker: true });

        const runCommand = child.spawned.find((spawned) => spawned.args[0] === "run");
        expect(runCommand?.args).toEqual(
          expect.arrayContaining([
            "--label",
            `com.supabase.cli.project=${yield* workdirProjectId}`,
            "--label",
            `com.docker.compose.project=supabase_${(yield* workdirProjectId).toLowerCase()}`,
          ]),
        );
      }).pipe(Effect.provide(layer));
    });
  });

  describe("docker-not-running warning styling (only WARNING: is styled)", () => {
    it.live("wraps only the WARNING token, not the rest of the fallback line", () => {
      // Uses a marker `styleWarning` instead of `functionsDownload`'s real
      // `yellow` hook, which is TTY-gated and inert under vitest.
      const out = mockOutput({ format: "text" });
      const api = mockCommandPlatformApi({
        handler: (request) =>
          request.url.endsWith("/body")
            ? Effect.succeed(multipartResponse(request))
            : Effect.succeed(jsonResponse(request, 200, {})),
      });
      const child = mockChildProcessSpawner({ exitCode: 1 });
      const layer = Layer.mergeAll(
        cliConfigValuesTestLayer,
        buildTestRuntime({
          out,
          api,
          cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        }),
        child.layer,
        Stdio.layerTest({
          args: Effect.succeed(["functions", "download", "hello-world", `--remote=${PROJECT_ID}`]),
        }),
      );

      return Effect.gen(function* () {
        const platformApi = yield* CommandPlatformApi;

        yield* downloadFunctions(
          { ...baseFlags, useDocker: true },
          {
            api: platformApi,
            projectRoot: tempRoot.current,
            rawArgs: ["functions", "download", "hello-world", `--remote=${PROJECT_ID}`],
            localConfigLoader: functionsLocalConfigLoader,
            edgeRuntimeVersion: "1.69.12",
            projectRef: PROJECT_ID,
            styleWarning: (text) => `<warn>${text}</warn>`,
          },
        );

        expect(out.stderrText).toContain("<warn>WARNING:</warn> Docker is not running\n");
      }).pipe(Effect.provide(layer));
    });
  });
});

describeHostedTargetSelection("functions download", {
  operands: ["hello-world"],
  respond: (request) =>
    Effect.succeed(
      request.url.endsWith("/body") ? multipartResponse(request) : jsonResponse(request, 200, {}),
    ),
  run: (flags) =>
    functionsDownload({ ...baseFlags, ...flags }).pipe(
      Effect.provide(
        Layer.mergeAll(cliConfigValuesTestLayer, Stdio.layerTest({ args: Effect.succeed([]) })),
      ),
    ),
});
