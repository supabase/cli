import { Context, Effect, Layer, Option } from "effect";

import { sparkCommandName } from "./arm-form.ts";
import type { SparkCommandName } from "./spark-commands.ts";
import type { ProjectInfo } from "./strategy.ts";

/** The project the dispatch point resolved, for messages that name a command. */
export class SparkProject extends Context.Service<SparkProject, ProjectInfo>()(
  "supabase/cli/SparkProject",
) {}

export const sparkProjectLayer = (project: ProjectInfo) => Layer.succeed(SparkProject, project);

/**
 * How a message names `command`: this build's Spark form on a Spark project, else
 * `supabase <postgres>` (the command itself by default).
 */
export const commandName = (
  command: SparkCommandName,
  postgres: string = command,
): Effect.Effect<string> =>
  Effect.map(Effect.serviceOption(SparkProject), (project) =>
    Option.isSome(project) && project.value.spark
      ? sparkCommandName(command)
      : `supabase ${postgres}`,
  );
