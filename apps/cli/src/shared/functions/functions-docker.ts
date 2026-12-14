// Docker orchestration primitives shared by `deploy.ts`, `download.ts`, and
// `serve.ts` (the `functions` family), plus
// `command-internal/db-bootstrap/container-lifecycle.ts` (a different
// family, using the generic `isUserDefinedDockerNetwork` predicate).
import type { PlatformError } from "effect/PlatformError";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
  unwrapNativeFailure,
} from "../telemetry/error-actionability.ts";

import type { Path } from "effect";
import { Data, Effect, Option, Predicate, Runtime, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { spawnContainerCli } from "../../command-internal/container-cli.ts";
import { makeDockerImageResolver } from "../../command-internal/docker-image-resolve.ts";
import { DENO1_EDGE_RUNTIME_VERSION } from "./functions.shared.ts";
import { DockerResourceCreateError, classifyDockerResourceCreateStderr } from "./serve.errors.ts";
import { bitbucketCloneDir } from "../../command-internal/bitbucket-pipeline.ts";
import { sanitizeProjectId } from "../config/project-id.ts";

export function toSlash(pathname: string) {
  return pathname.replaceAll("\\", "/");
}

export function localDockerId(name: string, projectId: string) {
  return `supabase_${name}_${sanitizeProjectId(projectId)}`;
}

/**
 * The Deno-cache volume bind for an edge-runtime container. Both image
 * families now run as root, so the shared `supabase_edge_runtime_<projectId>`
 * volume mounts at `/root/.cache/deno`.
 */
export function edgeRuntimeCacheVolume(projectId: string) {
  const name = localDockerId("edge_runtime", projectId);
  const containerPath = "/root/.cache/deno";
  return {
    name,
    containerPath,
    bind: `${name}:${containerPath}:rw`,
  };
}

/**
 * Resolves the Docker network mode. `explicit` is tri-state: `undefined`
 * (never set) falls through to `envNetworkId`; `""` (explicitly cleared) and
 * any non-empty value both skip `envNetworkId` and resolve immediately.
 * Callers must pass a flag reader that preserves this distinction — see
 * `lastExplicitLongFlagValue` (`shared/cli/flag-groups.ts`).
 */
export function resolveDockerNetworkMode(input: {
  readonly explicit: string | undefined;
  readonly envNetworkId: string | undefined;
  readonly projectId: string;
  /** The existing db container's network, used when the flag is absent and the env names none. */
  readonly existingDbNetworkId?: string;
}): string {
  if (input.explicit !== undefined) {
    return input.explicit.length > 0 ? input.explicit : localDockerId("network", input.projectId);
  }
  if (input.envNetworkId !== undefined && input.envNetworkId.length > 0) {
    return input.envNetworkId;
  }
  return input.existingDbNetworkId ?? localDockerId("network", input.projectId);
}

const dockerCliProjectLabel = "com.supabase.cli.project";
const dockerComposeProjectLabel = "com.docker.compose.project";

export function dockerProjectLabels(projectId: string) {
  return {
    [dockerCliProjectLabel]: projectId,
    /* Compose lowercases `-p`; the prefix keeps a user's own compose project, named after the
       directory like project_id, from adopting or removing the stack. */
    [dockerComposeProjectLabel]: `supabase_${projectId.toLowerCase()}`,
  };
}

/* The rest of the label set Docker Desktop's group Stop (`docker compose -p <project> stop`)
   selects on; Compose only checks that config-hash is present. */
export function dockerComposeServiceLabels(service: string) {
  return {
    "com.docker.compose.service": service,
    "com.docker.compose.oneoff": "False",
    "com.docker.compose.config-hash": "supabase-cli",
  };
}

export function toDockerPath(hostPath: string, path: Pick<Path.Path, "resolve">) {
  const normalized = toSlash(path.resolve(hostPath));
  return normalized.replace(/^[A-Za-z]:/, "");
}

/**
 * In-memory tar bytes for `docker cp - <container>:/` delivery, which needs no
 * daemon-visible host path. Keys are absolute container paths; leading slashes
 * are stripped into the tar entry names since the archive extracts at the
 * container root. `Bun.Archive` exposes no per-entry mode option, so entries
 * carry its `0644` default.
 */
export function containerArchiveBytes(
  files: Readonly<Record<string, string>>,
): Promise<Uint8Array> {
  return new Bun.Archive(
    Object.fromEntries(
      Object.entries(files).map(([containerPath, content]) => [
        containerPath.replace(/^\/+/, ""),
        content,
      ]),
    ),
  ).bytes();
}

export interface FunctionsDockerRunSpec {
  /** Already registry/pull-resolved image reference. */
  readonly image: string;
  /** The label value applied to the container. */
  readonly projectId: string;
  readonly networkMode: string;
  readonly binds: ReadonlyArray<string>;
  /** `KEY=VALUE` entries, each emitted as `-e KEY=VALUE`. */
  readonly env?: ReadonlyArray<string>;
  /** Emitted as `-w <dir>`; optional because only the bundler container sets a working directory. */
  readonly workingDir?: string;
  /** argv after the image, e.g. `["bundle", "--entrypoint", …]`. */
  readonly containerArgs: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform;
}

/**
 * Assembles the one-shot `docker run` invocation shared by `deploy.ts`'s
 * bundler and `download.ts`'s unbundler containers: binds, network, the
 * linux `host.docker.internal` workaround, env, and the unconditional
 * `com.supabase.cli.project`/`com.docker.compose.project` labels — applied
 * to the container itself (not just the network/volume it depends on) so
 * label-based cleanup/inspection can find an orphaned container.
 */
export function buildFunctionsDockerRunArgs(spec: FunctionsDockerRunSpec): Array<string> {
  const command = ["run", "--rm", ...spec.binds.flatMap((bind) => ["-v", bind])];
  command.push("--network", spec.networkMode);
  if ((spec.platform ?? process.platform) === "linux") {
    command.push("--add-host", "host.docker.internal:host-gateway");
  }
  for (const env of spec.env ?? []) {
    command.push("-e", env);
  }
  if (spec.workingDir !== undefined) {
    command.push("-w", spec.workingDir);
  }
  const labels = dockerProjectLabels(spec.projectId);
  command.push(
    "--label",
    `${dockerCliProjectLabel}=${labels[dockerCliProjectLabel]}`,
    "--label",
    `${dockerComposeProjectLabel}=${labels[dockerComposeProjectLabel]}`,
  );
  command.push(spec.image, ...spec.containerArgs);
  return command;
}

// Decodes a byte stream to text, accumulating the full text (returned, for
// callers that post-process it, e.g. scanning stderr for "invalid eszip
// v2") while also tee-ing each decoded chunk to `onChunk` as it arrives.
function collectByteStream<E>(
  stream: Stream.Stream<Uint8Array, E>,
  onChunk?: (chunk: string) => Effect.Effect<void>,
): Effect.Effect<string, E> {
  return Effect.suspend(() => {
    const decoder = new TextDecoder();
    let text = "";
    const append = (chunk: string) => {
      text += chunk;
      return chunk.length > 0 && onChunk !== undefined ? onChunk(chunk) : Effect.void;
    };
    return Stream.runForEach(stream, (bytes) =>
      append(decoder.decode(bytes, { stream: true })),
    ).pipe(
      Effect.flatMap(() => append(decoder.decode())),
      Effect.map(() => text),
    );
  });
}

// Falls back to `podman` on Docker-less hosts via `spawnContainerCli`.
// `Effect.scoped` closes the spawn's own scope as soon as the process exits
// and both streams drain — without it, a release finalizer would leak into
// the caller's scope, and `functions serve`'s session-long restart loop
// would accumulate one per docker invocation.
export const runChildProcess = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  opts: {
    /** Streamed to the child's stdin (e.g. a `docker cp -` tar archive); defaults to no stdin. */
    readonly stdin?: Stream.Stream<Uint8Array>;
    readonly stdout?: "pipe" | "ignore";
    readonly stderr?: "pipe" | "ignore";
    readonly env?: Readonly<Record<string, string>>;
    readonly extendEnv?: boolean;
    /** Tees each decoded stdout chunk as it arrives, live — see {@link collectByteStream}. */
    readonly onStdout?: (chunk: string) => Effect.Effect<void>;
    /** Tees each decoded stderr chunk as it arrives, live — see {@link collectByteStream}. */
    readonly onStderr?: (chunk: string) => Effect.Effect<void>;
  } = {},
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawnContainerCli(spawner, [...args], {
        stdin: opts.stdin ?? "ignore",
        stdout: opts.stdout ?? "pipe",
        stderr: opts.stderr ?? "pipe",
        env: opts.env,
        extendEnv: opts.extendEnv ?? command === "docker",
      });

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          opts.stdout === "ignore"
            ? Effect.succeed("")
            : collectByteStream(child.stdout, opts.onStdout),
          opts.stderr === "ignore"
            ? Effect.succeed("")
            : collectByteStream(child.stderr, opts.onStderr),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout, stderr };
    }),
  );
});

// Docker's `--network container:<name|id>` syntax (attaching to another
// container's network stack) is recognized by a bare "container:" prefix
// before the first `:`, regardless of what follows.
function isContainerDockerNetworkMode(networkMode: string) {
  const separatorIndex = networkMode.indexOf(":");
  return separatorIndex !== -1 && networkMode.slice(0, separatorIndex) === "container";
}

// A "user-defined" network is any mode besides default/bridge/host/none/
// container:<id>. Omitting the container exclusion would make network
// creation try to inspect/create a network named "container:<id>", which
// isn't a real network — that mode passes straight through to the
// container's own NetworkMode instead.
export function isUserDefinedDockerNetwork(networkMode: string) {
  return (
    networkMode.length > 0 &&
    networkMode !== "default" &&
    networkMode !== "bridge" &&
    networkMode !== "host" &&
    networkMode !== "none" &&
    !isContainerDockerNetworkMode(networkMode)
  );
}

export const ensureDockerNetwork = Effect.fn("FunctionsDocker.ensureNetwork")(function* (
  networkMode: string,
  projectId: string,
) {
  if (!isUserDefinedDockerNetwork(networkMode)) {
    return;
  }

  const inspect = yield* runChildProcess("docker", ["network", "inspect", networkMode], {
    stdout: "ignore",
    stderr: "ignore",
  }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
  yield* Effect.annotateCurrentSpan({ "docker.network.exists": inspect.exitCode === 0 });
  if (inspect.exitCode === 0) {
    return;
  }

  const labels = dockerProjectLabels(projectId);
  const create = yield* runChildProcess(
    "docker",
    [
      "network",
      "create",
      "--label",
      `${dockerCliProjectLabel}=${labels[dockerCliProjectLabel]}`,
      "--label",
      `${dockerComposeProjectLabel}=${labels[dockerComposeProjectLabel]}`,
      networkMode,
    ],
    {
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  if (create.exitCode !== 0 && !create.stderr.includes("already exists")) {
    return yield* nativeFailure(
      new DockerResourceCreateError({
        resource: "network",
        reason: classifyDockerResourceCreateStderr(create.stderr),
        message: `failed to create docker network: ${networkMode}`,
      }),
    );
  }
});

export const ensureDockerNamedVolume = Effect.fn("FunctionsDocker.ensureVolume")(function* (
  volumeName: string,
  projectId: string,
  projectEnvValues?: Readonly<Record<string, string>>,
) {
  if (Option.isSome(yield* bitbucketCloneDir(projectEnvValues))) {
    return;
  }

  const labels = dockerProjectLabels(projectId);
  const create = yield* runChildProcess(
    "docker",
    [
      "volume",
      "create",
      "--label",
      `${dockerCliProjectLabel}=${labels[dockerCliProjectLabel]}`,
      "--label",
      `${dockerComposeProjectLabel}=${labels[dockerComposeProjectLabel]}`,
      volumeName,
    ],
    {
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  if (create.exitCode !== 0 && !create.stderr.includes("already exists")) {
    return yield* nativeFailure(
      new DockerResourceCreateError({
        resource: "volume",
        reason: classifyDockerResourceCreateStderr(create.stderr),
        message: `failed to create docker volume: ${volumeName}`,
      }),
    );
  }
});

export const isDockerRunning = Effect.fn("FunctionsDocker.isRunning")(function* () {
  const result = yield* runChildProcess("docker", ["info"], {
    stdout: "ignore",
    stderr: "ignore",
  }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
  const running = result.exitCode === 0;
  yield* Effect.annotateCurrentSpan({ "docker.running": running });
  return running;
});

/**
 * Resolves the edge-runtime image tag (fed verbatim into `edgeRuntimeImage`).
 * `defaultVersion` is the `.temp/edge-runtime-version` pin when present, else
 * the Dockerfile default tag; `deno_version = 1` overrides either with the
 * deno-1 image tag.
 */
export function resolveEdgeRuntimeVersion(
  denoVersion: number | undefined,
  defaultVersion: string,
): Effect.Effect<string, NativeFailure> {
  if (denoVersion === undefined || denoVersion === 2) {
    return Effect.succeed(defaultVersion);
  }
  if (denoVersion === 1) {
    return Effect.succeed(DENO1_EDGE_RUNTIME_VERSION);
  }
  return Effect.fail(
    nativeFailure(
      new Error(`Failed reading config: Invalid edge_runtime.deno_version: ${denoVersion}.`),
    ),
  );
}

/**
 * Resolves a functions Docker image, checking every registry candidate
 * (ECR/GHCR/Docker Hub) for a local cache hit first, then pulling with 2
 * retries per candidate (4s/8s backoff) and returning whichever candidate
 * answered. Shared by every `functions` Docker path (`deploy`, `download`,
 * `serve`).
 */
export const resolveFunctionsDockerImage = Effect.fn("FunctionsDocker.resolveImage")(function* (
  image: string,
  projectEnvValues?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolved = yield* makeDockerImageResolver(spawner, projectEnvValues)(image);
  yield* Effect.annotateCurrentSpan({ "docker.image.resolved": resolved });
  return resolved;
});

/** Retains native failure diagnostics while exposing a typed Effect failure. */
export class NativeFailure extends Data.TaggedError("NativeFailure")<{
  readonly cause: Error;
}> {
  override get message() {
    const cause = unwrapNativeFailure(this);
    return cause instanceof Error ? cause.message : "";
  }

  override get [Runtime.errorExitCode]() {
    return Runtime.getErrorExitCode(unwrapNativeFailure(this));
  }

  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.unknown;
  }
}

export function nativeFailure(cause: unknown): NativeFailure {
  return cause instanceof NativeFailure
    ? cause
    : new NativeFailure({ cause: cause instanceof Error ? cause : new Error(String(cause)) });
}

/** Preserves the host error carried by an injected platform operation. */
export function nativePlatformFailure(error: PlatformError, pathname?: string): NativeFailure {
  const reason = error.reason;
  if (reason.cause !== undefined && reason.cause !== null) return nativeFailure(reason.cause);
  // The native adapter drops synchronous argument causes; NUL input identifies the host error.
  if (
    Predicate.isTagged(reason, "BadArgument") &&
    reason.module === "FileSystem" &&
    pathname?.includes("\0")
  ) {
    return nativeFailure(
      Object.assign(new TypeError(reason.description), { code: "ERR_INVALID_ARG_VALUE" }),
    );
  }
  return nativeFailure(reason);
}
