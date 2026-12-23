import { CLI_BUILT_INS, ROOT_GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { unwrapParam } from "../../command-internal/param-introspection.ts";
import { STACK_SELECTOR_FLAG_NAMES } from "../../command-internal/stack-target.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";

/**
 * The flags most commands take: global ones and those that pick a project, database or stack. A few
 * commands declare one of their own with the same name (`db diff --output`), so spelling one does
 * not say that such a command is meant.
 */
export const SHARED_FLAG_NAMES: ReadonlySet<string> = new Set([
  ...[
    ...[...ROOT_GLOBAL_FLAGS, ...CLI_BUILT_INS].map(({ flag }) => flag),
    ...Object.values(targetFlags({ subject: "database", dbUrl: true })),
  ].flatMap((flag) => unwrapParam(flag)?.single.name ?? []),
  ...STACK_SELECTOR_FLAG_NAMES,
]);
