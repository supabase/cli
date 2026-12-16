import { Data } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/** Spawning or running the `docker` CLI failed (binary missing, daemon down, non-spawn failure). */
export class DockerRunError extends Data.TaggedError("DockerRunError")<{
  readonly message: string;
  /**
   * Structured discriminant set at the docker boundary: `spawn` when the
   * container runtime could not be executed, `config` when image registry
   * configuration could not be resolved, `inspect` when image inspection
   * failed, and `pull` when every registry candidate failed.
   */
  readonly reason: "spawn" | "config" | "inspect" | "pull";
  /**
   * Whether runtime output indicates the daemon itself is unreachable,
   * detected where docker's output is produced so consumers never inspect
   * `message` text.
   */
  readonly daemonDown: boolean;
  /**
   * Set on a `pull` failure when every registry candidate confirmed the image does not exist
   * (manifest unknown), as opposed to a network, auth, rate-limit, or daemon failure.
   */
  readonly imageNotFound?: boolean;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    if (this.reason === "spawn" || this.daemonDown) {
      return { ...actionability.dockerNotRunning, fingerprint_suffix: "docker_not_running" };
    }
    switch (this.reason) {
      case "pull":
        return { ...actionability.externalNetwork, fingerprint_suffix: "registry_pull" };
      case "config":
        return { ...actionability.invalidConfig, fingerprint_suffix: "invalid_config" };
      default:
        return { ...actionability.invalidConfig, fingerprint_suffix: "image_inspect" };
    }
  }
}
