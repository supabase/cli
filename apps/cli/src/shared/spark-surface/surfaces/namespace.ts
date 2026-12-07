import { offStrategy } from "../off.ts";
import type { SurfaceStrategy } from "../strategy.ts";

export interface NamespaceOptions {
  /** Where the engine-agnostic commands go: under `spark`, or left at the root. */
  readonly agnostic: "subtree" | "root";
  /** What a root command with a Spark equivalent does: point at it, or run it. */
  readonly rootCommand: "redirect" | "proxy";
}

// TODO: the namespace surfaces; until then the build behaves as `off`.
export const namespaceStrategy = (_options: NamespaceOptions): SurfaceStrategy => offStrategy;
