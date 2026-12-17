import { Effect, Option } from "effect";

import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { agentDetected } from "../../../command-internal/agent-mode.ts";
import { emitNudge } from "../../../command-internal/nudge.ts";
import { renderProjectCreateNextSteps } from "../projects.format.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { Tty } from "../../../shared/runtime/tty.service.ts";
import { requireExperimental } from "../../../command-internal/experimental-gate.ts";
import { projectCreateCore } from "../../../command-internal/project-create-core.ts";
import { ProjectsCreateMissingArgError } from "../projects.errors.ts";
import type { ProjectsCreateFlags } from "./create.command.ts";

export const projectsCreate = Effect.fn("projects.create")(function* (flags: ProjectsCreateFlags) {
  const output = yield* Output;
  const tty = yield* Tty;

  if (Option.isSome(flags.releaseChannel) || Option.isSome(flags.postgresEngine)) {
    yield* requireExperimental;
  }

  // Interactive mode requires a TTY stdin, `--interactive` (default true), and text-mode
  // output, so json/stream-json never prompt.
  const interactive = Option.getOrElse(flags.interactive, () => true);
  const effectiveInteractive = interactive && tty.stdinIsTty && output.interactive;

  const name = Option.getOrElse(flags.name, () => "");
  const orgId = Option.getOrElse(flags.orgId, () => "");
  const region = Option.getOrUndefined(flags.region);
  const dbPassword = Option.getOrElse(flags.dbPassword, () => "");
  const size = Option.getOrUndefined(flags.size);
  const highAvailability = Option.getOrUndefined(flags.highAvailability);
  const releaseChannel = Option.getOrUndefined(flags.releaseChannel);
  const postgresEngine = Option.getOrUndefined(flags.postgresEngine);

  if (!effectiveInteractive) {
    const missing: Array<string> = [];
    if (name.length === 0) missing.push("project name");
    if (orgId.length === 0) missing.push("--org-id");
    if (dbPassword.length === 0) missing.push("--db-password");
    if (region === undefined) missing.push("--region");
    if (missing.length > 0) {
      return yield* new ProjectsCreateMissingArgError({
        message: `non-interactive mode requires the following to be set: ${missing.join(", ")}`,
      });
    }
  }

  const { ref, created, projectUrl, projectHost } = yield* projectCreateCore({
    name,
    orgId,
    dbPassword,
    region,
    size,
    highAvailability,
    releaseChannel,
    postgresEngine,
    templateUrl: undefined,
  });
  if (ref.length > 0) yield* (yield* CommandProject).register(ref);
  const nextSteps =
    ref.length > 0 && (yield* agentDetected)
      ? emitNudge(renderProjectCreateNextSteps(ref, projectHost)).pipe(
          Effect.provideService(Output, output),
        )
      : Effect.void;
  return {
    output: {
      ...(typeof created === "object" && created !== null ? created : {}),
      message: "Created project",
    },
    hookData: { created, projectUrl, nextSteps },
  };
});
