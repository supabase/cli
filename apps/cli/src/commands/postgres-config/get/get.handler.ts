import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { Effect } from "effect";

import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { fetchCurrentPostgresConfig, postgresConfigResult } from "../postgres-config.shared.ts";
import type { PostgresConfigGetFlags } from "./get.command.ts";

export const postgresConfigGet = Effect.fn("postgres-config.get")(function* (
  flags: PostgresConfigGetFlags,
) {
  const ux = yield* CommandUX;
  const ref = yield* resolveProjectTarget(flags);

  yield* CommandProject.use((project) => project.register(ref));
  const config = yield* ux.task("Fetching Postgres config...", fetchCurrentPostgresConfig(ref));
  return yield* postgresConfigResult(config);
});
