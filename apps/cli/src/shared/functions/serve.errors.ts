import { Data } from "effect";
import {
  SUGGEST_CONTAINER_MEMORY_LIMIT,
  SUGGEST_DOCKER_INSTALL,
  SUGGEST_DOCKER_START,
} from "../../command-internal/docker-suggest.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../telemetry/error-actionability.ts";

/**
 * Exit codes a supervisor uses to tear a container down (`supabase stop`, CI cancellation), not a
 * self-raised crash signal; 137 is excluded because it needs `OOMKilled` to tell a memory-limit
 * kill from a kill the CLI cannot attribute.
 */
export const externalTerminationExitCodes: ReadonlySet<number> = new Set([
  15, // SIGTERM as edge-runtime reports it: the raw signal number, not 128 + 15
  129, // SIGHUP
  130, // SIGINT
  131, // SIGQUIT
  143, // SIGTERM
]);

/**
 * The edge runtime container exited with a real crash signal or other non-zero code while
 * streaming logs. Supervisor-initiated shutdowns (SIGHUP/SIGINT/SIGQUIT/SIGTERM) end the
 * `functions serve` session successfully instead of reaching this error. `oomKilled` means the
 * container hit its memory limit; a `137` without it was killed from outside the CLI, which we
 * cannot attribute to either side.
 */
export class EdgeRuntimeContainerCrashedError extends Data.TaggedError(
  "EdgeRuntimeContainerCrashedError",
)<{
  readonly message: string;
  readonly containerId: string;
  readonly exitCode: number;
  readonly oomKilled: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.oomKilled) {
      return { ...actionability.resourceLimit, fingerprint_suffix: "out_of_memory" };
    }
    if (this.exitCode === 137) {
      return { ...actionability.unknown, fingerprint_suffix: "container_killed" };
    }
    return actionability.runtimeCrash;
  }

  /** Only an out-of-memory kill has a known remediation; other kills don't. */
  get suggestion(): string | undefined {
    return this.oomKilled ? SUGGEST_CONTAINER_MEMORY_LIMIT : undefined;
  }
}

/**
 * The `docker logs -f` process feeding `functions serve` output exited with an error that a
 * follow-up `docker container inspect` didn't resolve into an end-of-session or re-attach case.
 */
export class DockerLogsStreamError extends Data.TaggedError("DockerLogsStreamError")<{
  readonly message: string;
  readonly containerId: string;
  readonly exitCode: number;
  readonly stderr: string;
  /**
   * Whether the stream died because the container daemon itself is unreachable, decided from the
   * follow-up inspect's own failure so consumers never inspect `stderr`/`message` text.
   */
  readonly daemonDown: boolean;
  /**
   * Whether the follow-up inspect found the container killed for exceeding its memory limit.
   * False when that inspect failed and there is no container state to read.
   */
  readonly oomKilled: boolean;
  /** The stopped container's exit code from the follow-up inspect, absent when that inspect failed. */
  readonly containerExitCode?: number;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.oomKilled) {
      return { ...actionability.resourceLimit, fingerprint_suffix: "out_of_memory" };
    }
    if (this.daemonDown) {
      return { ...actionability.dockerNotRunning, fingerprint_suffix: "docker_not_running" };
    }
    if (this.containerExitCode === undefined) {
      return { ...actionability.unknown, fingerprint_suffix: "engine_command_inspect" };
    }
    if (this.containerExitCode === 137) {
      return { ...actionability.unknown, fingerprint_suffix: "container_killed" };
    }
    if (this.containerExitCode === 0 || externalTerminationExitCodes.has(this.containerExitCode)) {
      return { ...actionability.unknown, fingerprint_suffix: "runtime_stopped" };
    }
    return actionability.runtimeCrash;
  }

  /** Keeps the user-visible remediation in sync with the actionability above. */
  get suggestion(): string | undefined {
    if (this.oomKilled) return SUGGEST_CONTAINER_MEMORY_LIMIT;
    return this.daemonDown ? SUGGEST_DOCKER_START : undefined;
  }
}

/**
 * `streamContainerLogs` re-attached to `docker logs -f` the configured consecutive-cap number of
 * times without forwarding a new line, while the container kept running — a daemon that keeps
 * closing the stream rather than a Supabase bug.
 */
export class EdgeRuntimeLogStreamLostError extends Data.TaggedError(
  "EdgeRuntimeLogStreamLostError",
)<{
  readonly message: string;
  readonly containerId: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.externalNetwork;
  }
}

/** `inspectLocalDb`'s DB container inspect found no such container: `supabase start` hasn't run. */
export class ServeLocalDbNotRunningError extends Data.TaggedError("ServeLocalDbNotRunningError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.startStack;
  }
}

/**
 * `inspectLocalDb`'s DB container inspect failed for a reason other than the container
 * missing. `daemonDown` narrows the unreachable-daemon/missing-binary case (from
 * {@link isDockerDaemonUnreachable}) to the dedicated actionable bucket; any other inspect
 * failure keeps a tagged identity of its own instead of the generic bare-`Error` fingerprint.
 */
export class ServeLocalDbInspectError extends Data.TaggedError("ServeLocalDbInspectError")<{
  readonly message: string;
  readonly daemonDown: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.daemonDown) {
      return { ...actionability.dockerNotRunning, fingerprint_suffix: "docker_not_running" };
    }
    return actionability.unknown;
  }

  /**
   * Unlike {@link DockerLogsStreamError}'s daemon-down suggestion, this is a pre-flight check a
   * genuinely missing Docker binary can reach, so the install hint is the correct remediation.
   */
  get suggestion(): string | undefined {
    return this.daemonDown ? SUGGEST_DOCKER_INSTALL : undefined;
  }
}
