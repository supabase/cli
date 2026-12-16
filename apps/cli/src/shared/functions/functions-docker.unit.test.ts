import { BunPath } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Deferred,
  Effect,
  Layer,
  Path,
  PlatformError,
  Runtime,
  Schema,
  Sink,
  Stream,
} from "effect";
import { CliError } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";
import process from "node:process";
import { formatCliError, normalizeCause, normalizeCliError } from "../output/normalize-error.ts";
import { FileWatcherError } from "../runtime/file-watcher.service.ts";
import {
  actionability,
  classifyCliCauseActionability,
  classifyCliErrorActionability,
  ErrorActionabilityId,
  unwrapNativeFailure,
} from "../telemetry/error-actionability.ts";
import { DockerResourceCreateError } from "./serve.errors.ts";
import {
  buildFunctionsDockerRunArgs,
  containerArchiveBytes,
  edgeRuntimeCacheVolume,
  ensureDockerNetwork,
  localDockerId,
  NativeFailure,
  nativeFailure,
  nativePlatformFailure,
  resolveDockerNetworkMode,
  runChildProcess,
  toDockerPath,
} from "./functions-docker.ts";

/**
 * A `ChildProcessSpawner` layer whose handle emits exactly the given raw
 * `Uint8Array` chunks on stdout/stderr. Unlike the shared
 * `mockChildProcessSpawner`, which encodes one full line per chunk, this lets
 * a test place an arbitrary byte boundary mid-codepoint to exercise
 * `collectByteStream`'s per-stream `TextDecoder` buffering.
 */
function mockStreamingChildProcessLayer(
  opts: {
    readonly stdout?: ReadonlyArray<Uint8Array>;
    readonly stderr?: ReadonlyArray<Uint8Array>;
    readonly exitCode?: number;
  } = {},
) {
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(opts.exitCode ?? 0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.fromIterable(opts.stdout ?? []),
        stderr: Stream.fromIterable(opts.stderr ?? []),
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
  return Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
}

describe("toDockerPath", () => {
  it.effect("keeps a posix absolute path unchanged", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(toDockerPath("/home/u/p/supabase/functions", path)).toBe(
        "/home/u/p/supabase/functions",
      );
    }).pipe(Effect.provide(BunPath.layer));
  });

  it.effect("translates Windows drive paths with the Windows path service on every host", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const containerPath = toDockerPath("C:\\Users\\u\\p\\supabase\\functions", path);
      expect(containerPath).toBe("/Users/u/p/supabase/functions");
      expect(containerPath).not.toContain(":");
    }).pipe(Effect.provide(BunPath.layerWin32)),
  );

  it.effect.runIf(process.platform === "win32")(
    "strips the drive letter and flips separators for a Windows path",
    () => {
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        // A drive-letter colon surviving into the container path would corrupt
        // every `host:container:mode` bind built from it (supabase/cli#6035).
        // `resolve()` only treats a drive-letter path as absolute on Windows,
        // so this guard only runs there.
        const containerPath = toDockerPath("C:\\Users\\u\\p\\supabase\\functions", path);
        expect(containerPath).toBe("/Users/u/p/supabase/functions");
        expect(containerPath).not.toContain(":");
      }).pipe(Effect.provide(BunPath.layer));
    },
  );

  it.effect("never leaves a separator-breaking colon in a locally resolvable path", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const containerPath = toDockerPath("/home/u/repo:with:colons/supabase/functions", path);
      expect(containerPath).toBe("/home/u/repo:with:colons/supabase/functions");
    }).pipe(Effect.provide(BunPath.layer));
  });
});

describe("buildFunctionsDockerRunArgs", () => {
  it("assembles run/--rm, binds, network, env, labels, image, and container args in order", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "supabase/edge-runtime:v1.2.3",
      projectId: "my-project",
      networkMode: "supabase_network_my-project",
      binds: ["/host/a:/container/a", "/host/b:/container/b"],
      env: ["FOO=bar", "BAZ=qux"],
      containerArgs: ["bundle", "--entrypoint", "index.ts"],
      platform: "darwin",
    });

    expect(args).toEqual([
      "run",
      "--rm",
      "-v",
      "/host/a:/container/a",
      "-v",
      "/host/b:/container/b",
      "--network",
      "supabase_network_my-project",
      "-e",
      "FOO=bar",
      "-e",
      "BAZ=qux",
      "--label",
      "com.supabase.cli.project=my-project",
      "--label",
      "com.docker.compose.project=supabase_my-project",
      "supabase/edge-runtime:v1.2.3",
      "bundle",
      "--entrypoint",
      "index.ts",
    ]);
  });

  it("omits --add-host on a non-linux platform", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "p",
      networkMode: "bridge",
      binds: [],
      containerArgs: [],
      platform: "darwin",
    });

    expect(args).not.toContain("--add-host");
  });

  it("inserts --add-host host.docker.internal:host-gateway between --network and the -e entries on linux", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "p",
      networkMode: "bridge",
      binds: [],
      env: ["FOO=bar"],
      containerArgs: [],
      platform: "linux",
    });

    const networkIndex = args.indexOf("--network");
    expect(args.slice(networkIndex, networkIndex + 6)).toEqual([
      "--network",
      "bridge",
      "--add-host",
      "host.docker.internal:host-gateway",
      "-e",
      "FOO=bar",
    ]);
  });

  it("produces no -v flags for an empty binds array", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "p",
      networkMode: "bridge",
      binds: [],
      containerArgs: [],
      platform: "darwin",
    });

    expect(args).not.toContain("-v");
  });

  it("produces no -e flags when env is omitted", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "p",
      networkMode: "bridge",
      binds: [],
      containerArgs: [],
      platform: "darwin",
    });

    expect(args).not.toContain("-e");
  });

  it("preserves the input order of multiple binds and env entries", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "p",
      networkMode: "bridge",
      binds: ["/c:/c", "/a:/a", "/b:/b"],
      env: ["C=3", "A=1", "B=2"],
      containerArgs: [],
      platform: "darwin",
    });

    expect(args.slice(2, 8)).toEqual(["-v", "/c:/c", "-v", "/a:/a", "-v", "/b:/b"]);
    const networkIndex = args.indexOf("--network");
    expect(args.slice(networkIndex + 2, networkIndex + 8)).toEqual([
      "-e",
      "C=3",
      "-e",
      "A=1",
      "-e",
      "B=2",
    ]);
  });

  it("uses the exact projectId in the CLI label and a supabase_-prefixed lowercase one in the Compose label", () => {
    const args = buildFunctionsDockerRunArgs({
      image: "img",
      projectId: "My Weird/Project!!",
      networkMode: "bridge",
      binds: [],
      containerArgs: [],
      platform: "darwin",
    });

    expect(args).toContain("--label");
    expect(args).toContain("com.supabase.cli.project=My Weird/Project!!");
    expect(args).toContain("com.docker.compose.project=supabase_my weird/project!!");
  });
});

describe("edgeRuntimeCacheVolume", () => {
  it("keeps the shared volume at /root/.cache/deno", () => {
    expect(edgeRuntimeCacheVolume("my-project")).toEqual({
      name: "supabase_edge_runtime_my-project",
      containerPath: "/root/.cache/deno",
      bind: "supabase_edge_runtime_my-project:/root/.cache/deno:rw",
    });
  });
});

describe("containerArchiveBytes", () => {
  // Regular-file tar entries parsed straight from the ustar headers.
  function tarRegularFileEntries(archive: Uint8Array): ReadonlyArray<[string, number]> {
    const decoder = new TextDecoder();
    const parseOctal = (field: Uint8Array) =>
      Number.parseInt(decoder.decode(field).replaceAll("\0", "").trim() || "0", 8);
    const entries: Array<[string, number]> = [];
    let offset = 0;

    while (offset + 512 <= archive.byteLength) {
      const header = archive.subarray(offset, offset + 512);
      if (header.every((byte) => byte === 0)) break;

      const type = header[156];
      if (type === 0 || type === 0x30) {
        const name = decoder.decode(header.subarray(0, 100)).replaceAll("\0", "");
        entries.push([name, parseOctal(header.subarray(100, 108))]);
      }

      const size = parseOctal(header.subarray(124, 136));
      offset += 512 + Math.ceil(size / 512) * 512;
    }

    return entries;
  }

  it.effect(
    "strips leading slashes into root-relative tar entries with the contractual 0644 mode",
    () => {
      return Effect.gen(function* () {
        const archive = yield* Effect.tryPromise({
          try: () => containerArchiveBytes({ "/root/index.ts": "export const x = 1;\n" }),
          catch: nativeFailure,
        });
        expect(tarRegularFileEntries(archive)).toEqual([["root/index.ts", 0o644]]);
        const files = yield* Effect.tryPromise({
          try: () => new Bun.Archive(archive).files(),
          catch: nativeFailure,
        });
        expect(
          yield* Effect.tryPromise({
            try: () => Promise.resolve(files.get("root/index.ts")?.text()),
            catch: nativeFailure,
          }),
        ).toBe("export const x = 1;\n");
      });
    },
  );
});

describe("resolveDockerNetworkMode", () => {
  it("prefers the explicit flag over the env override when both are set", () => {
    expect(
      resolveDockerNetworkMode({
        explicit: "explicit-network",
        envNetworkId: "env-network",
        projectId: "my-project",
      }),
    ).toBe("explicit-network");
  });

  it("falls back to the env override when explicit is undefined", () => {
    expect(
      resolveDockerNetworkMode({
        explicit: undefined,
        envNetworkId: "env-network",
        projectId: "my-project",
      }),
    ).toBe("env-network");
  });

  it("treats an explicit empty flag (--network-id=) as skipping straight to the generated default, not the env override", () => {
    expect(
      resolveDockerNetworkMode({
        explicit: "",
        envNetworkId: "env-network",
        projectId: "my-project",
      }),
    ).toBe(localDockerId("network", "my-project"));
  });

  it("treats an empty env override as unset and falls through to the generated default", () => {
    expect(
      resolveDockerNetworkMode({
        explicit: undefined,
        envNetworkId: "",
        projectId: "my-project",
      }),
    ).toBe(localDockerId("network", "my-project"));
  });

  it("generates supabase_network_<sanitized-project-id> when both are unset", () => {
    const result = resolveDockerNetworkMode({
      explicit: undefined,
      envNetworkId: undefined,
      projectId: "my-project",
    });

    expect(result).toBe(localDockerId("network", "my-project"));
    expect(result).toBe("supabase_network_my-project");
  });

  it("keeps the existing db container's network only when neither the flag nor the env names one", () => {
    const resolve = (explicit: string | undefined, envNetworkId: string) =>
      resolveDockerNetworkMode({
        explicit,
        envNetworkId,
        projectId: "my-project",
        existingDbNetworkId: "existing-network",
      });

    expect(resolve(undefined, "")).toBe("existing-network");
    expect(resolve(undefined, "env-network")).toBe("env-network");
    expect(resolve("supabase_network_my-project", "")).toBe("supabase_network_my-project");
    expect(resolve("", "")).toBe("supabase_network_my-project");
  });
});

describe("runChildProcess", () => {
  it.effect("flushes an incomplete trailing UTF-8 sequence as a replacement character", () =>
    Effect.gen(function* () {
      const stdoutTee: Array<string> = [];
      const result = yield* runChildProcess("docker", ["logs"], {
        onStdout: (chunk) => Effect.sync(() => stdoutTee.push(chunk)),
      }).pipe(
        Effect.provide(mockStreamingChildProcessLayer({ stdout: [new Uint8Array([0x61, 0xc3])] })),
      );

      expect(result.stdout).toBe("a\uFFFD");
      expect(stdoutTee.join("")).toBe("a\uFFFD");
    }),
  );

  it.effect(
    "tees a multi-byte UTF-8 character split across a chunk boundary, decoding it correctly in both the live tee and the accumulated stdout, and never tees an empty string",
    () =>
      Effect.gen(function* () {
        // "café" bytes: [c, a, f, 0xC3, 0xA9] ("é" = 0xC3 0xA9). Chunk 1 ends
        // mid-codepoint; chunk 2 is empty (must never be teed); chunk 3
        // completes "é" once joined with the decoder's buffered byte.
        const full = new TextEncoder().encode("café");
        const chunk1 = full.slice(0, 4);
        const chunk2 = new Uint8Array(0);
        const chunk3 = full.slice(4);

        const stdoutTee: Array<string> = [];
        const result = yield* runChildProcess("docker", ["logs"], {
          onStdout: (chunk) => Effect.sync(() => stdoutTee.push(chunk)),
        }).pipe(
          Effect.provide(mockStreamingChildProcessLayer({ stdout: [chunk1, chunk2, chunk3] })),
        );

        expect(result.stdout).toBe("café");
        expect(stdoutTee.join("")).toBe(result.stdout);
        expect(stdoutTee).not.toContain("");
        expect(stdoutTee.every((chunk) => chunk.length > 0)).toBe(true);
      }),
  );

  it.effect("tees stderr independently of stdout, both live and in the returned strings", () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const stdoutChunks = [encoder.encode("stdout-"), encoder.encode("chunk")];
      const stderrChunks = [encoder.encode("stderr-"), encoder.encode("chunk")];

      const stdoutTee: Array<string> = [];
      const stderrTee: Array<string> = [];
      const result = yield* runChildProcess("docker", ["logs"], {
        onStdout: (chunk) => Effect.sync(() => stdoutTee.push(chunk)),
        onStderr: (chunk) => Effect.sync(() => stderrTee.push(chunk)),
      }).pipe(
        Effect.provide(
          mockStreamingChildProcessLayer({ stdout: stdoutChunks, stderr: stderrChunks }),
        ),
      );

      expect(result.stdout).toBe("stdout-chunk");
      expect(result.stderr).toBe("stderr-chunk");
      expect(stdoutTee.join("")).toBe(result.stdout);
      expect(stderrTee.join("")).toBe(result.stderr);
      expect(stdoutTee.some((chunk) => chunk.includes("stderr"))).toBe(false);
      expect(stderrTee.some((chunk) => chunk.includes("stdout"))).toBe(false);
    }),
  );
});

describe("native failure compatibility", () => {
  it.each([
    new Error("failed to create docker network: local"),
    new TypeError("invalid archive"),
    new RangeError("archive too large"),
    new FileWatcherError({ path: "/project", cause: new Error("permission denied") }),
    Object.assign(new Error("EACCES: permission denied, open '/project/docker.env'"), {
      code: "EACCES",
      errno: -13,
      syscall: "open",
      path: "/project/docker.env",
    }),
    Object.assign(new Error("failure"), {
      detail: "details",
      suggestion: "\nTry again",
      [Runtime.errorExitCode]: 42,
    }),
  ])("preserves the original diagnostics and CLI result for %s", (original) => {
    const wrapped = nativeFailure(original);
    expect(wrapped.cause).toBe(original);
    expect(unwrapNativeFailure(wrapped)).toBe(original);
    expect(wrapped.message).toBe(original.message);
    expect(normalizeCliError(wrapped)).toEqual(normalizeCliError(original));
    expect(normalizeCause(Cause.fail(wrapped))).toEqual(normalizeCause(Cause.fail(original)));
    expect(formatCliError(normalizeCliError(wrapped))).toBe(
      formatCliError(normalizeCliError(original)),
    );
    expect(classifyCliErrorActionability(wrapped)).toEqual(classifyCliErrorActionability(original));
    expect(classifyCliCauseActionability(Cause.fail(wrapped))).toEqual(
      classifyCliCauseActionability(Cause.fail(original)),
    );
    expect(Runtime.getErrorExitCode(wrapped)).toBe(Runtime.getErrorExitCode(original));
    expect(Runtime.getErrorExitCode(Cause.squash(Cause.fail(wrapped)))).toBe(
      Runtime.getErrorExitCode(original),
    );
  });

  it.effect("preserves schema failure diagnostics and classification", () =>
    Effect.gen(function* () {
      const original = yield* Schema.decodeUnknownEffect(Schema.String)(123).pipe(Effect.flip);
      const wrapped = nativeFailure(original);
      expect(wrapped.cause).toBe(original);
      expect(normalizeCause(Cause.fail(wrapped))).toEqual(normalizeCause(Cause.fail(original)));
      expect(classifyCliCauseActionability(Cause.fail(wrapped))).toEqual(
        classifyCliCauseActionability(Cause.fail(original)),
      );
      expect(Runtime.getErrorExitCode(wrapped)).toBe(Runtime.getErrorExitCode(original));
    }),
  );

  it("preserves cause-less native filesystem argument diagnostics", () => {
    const original = Object.assign(
      new TypeError("The argument 'path' must be a string without null bytes"),
      { code: "ERR_INVALID_ARG_VALUE" },
    );
    const wrapped = nativePlatformFailure(
      PlatformError.badArgument({
        module: "FileSystem",
        method: "readFile",
        description: original.message,
      }),
      "/project/bad\0path",
    );
    expect(wrapped.cause).toBeInstanceOf(TypeError);
    expect(Reflect.get(wrapped.cause, "code")).toBe("ERR_INVALID_ARG_VALUE");
    expect(normalizeCliError(wrapped)).toEqual(normalizeCliError(original));
    expect(classifyCliErrorActionability(wrapped)).toEqual(classifyCliErrorActionability(original));
    expect(Runtime.getErrorExitCode(wrapped)).toBe(Runtime.getErrorExitCode(original));
  });

  it("uses filesystem input rather than diagnostic prose to identify native NUL errors", () => {
    const reason = PlatformError.badArgument({
      module: "FileSystem",
      method: "readFile",
      description: "a custom rejection without null bytes",
    });
    expect(nativePlatformFailure(reason, "/project/valid").cause).toBe(reason.reason);
    const original = Object.assign(new Error("custom NUL-path rejection"), { code: "CUSTOM" });
    const withCause = PlatformError.badArgument({
      module: "FileSystem",
      method: "readFile",
      description: "without null bytes",
      cause: original,
    });
    expect(nativePlatformFailure(withCause, "/project/bad\0path").cause).toBe(original);
  });

  it.each([0, 7, 8])("preserves the existing cause budget with %s UserError layers", (depth) => {
    const original = new FileWatcherError({
      path: "/project",
      cause: new Error("permission denied"),
    });
    let before: Error = original;
    let after: Error = nativeFailure(original);
    for (let i = 0; i < depth; i++) {
      before = new CliError.UserError({ cause: before });
      after = new CliError.UserError({ cause: after });
    }
    expect(classifyCliErrorActionability(after)).toEqual(classifyCliErrorActionability(before));
  });

  it("does not wrap an already typed native failure again", () => {
    const original = nativeFailure(new Error("failure"));
    expect(nativeFailure(original)).toBe(original);
  });

  it("handles malformed cyclic wrappers without recursing", () => {
    const cyclic = nativeFailure(new Error("failure"));
    Reflect.set(cyclic, "cause", cyclic);
    expect(unwrapNativeFailure(cyclic)).toBeUndefined();
    expect(normalizeCliError(cyclic)).toEqual({ code: "UnknownError", message: "Unknown error" });
    expect(classifyCliErrorActionability(cyclic)).toEqual(classifyCliErrorActionability(undefined));
    expect(Runtime.getErrorExitCode(cyclic)).toBe(1);
    expect(cyclic.message).toBe("");
  });

  it("keeps the established non-Error rejection conversion", () => {
    expect(nativeFailure("failure").cause.message).toBe("failure");
    expect(nativeFailure(undefined).cause.message).toBe("undefined");
  });

  it("has a valid declaration even when probed without fields", () => {
    const probe = Reflect.construct(NativeFailure, [{}]);
    expect(probe[ErrorActionabilityId]).toEqual(actionability.unknown);
    expect(probe.message).toBe("");
    expect(Runtime.getErrorExitCode(probe)).toBe(1);
  });
});

describe("ensureDockerNetwork", () => {
  it.effect("fails with an address-pool reason when docker cannot allocate a subnet", () =>
    Effect.gen(function* () {
      const error = yield* ensureDockerNetwork("supabase_network_p", "p").pipe(
        Effect.provide(
          mockStreamingChildProcessLayer({
            exitCode: 1,
            stderr: [
              new TextEncoder().encode("all predefined address pools have been fully subnetted"),
            ],
          }),
        ),
        Effect.flip,
      );

      const cause = unwrapNativeFailure(error);
      expect(cause).toBeInstanceOf(DockerResourceCreateError);
      expect(cause).toMatchObject({
        resource: "network",
        reason: "address_pool",
        message: "failed to create docker network: supabase_network_p",
      });
    }),
  );
});
