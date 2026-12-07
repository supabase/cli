import { sparkRefusal } from "./arm-form.ts";
import type { SurfaceStrategy } from "./strategy.ts";

/**
 * Today's CLI: a Postgres project gets the Postgres tree and a Spark project the Spark tree,
 * where a command Spark does not support is refused.
 */
export const offStrategy: SurfaceStrategy = {
  mountTree: (tree, project) => (project.spark ? tree.spark : tree.postgres),
  decorateCommand: (command) => command,
  intercept: (invocation, project) =>
    project.spark && invocation.set === "unavailable"
      ? { kind: "refuse", text: sparkRefusal(invocation) }
      : { kind: "proceed" },
  helpSections: () => [],
};
