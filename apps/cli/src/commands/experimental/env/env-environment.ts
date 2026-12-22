import { Flag } from "effect/cli";

/** The environments the Management API accepts. */
export const ENVIRONMENT_NAMES = ["production", "development"] as const;

/** `--environment`, worded for what the command does with it, for example "to write to". */
export const environmentFlag = (purpose: string) =>
  Flag.Literals("environment", ENVIRONMENT_NAMES).pipe(
    Flag.withDescription(
      `Environment ${purpose}. The default branch uses \`production\`; every other branch uses \`development\`.`,
    ),
  );
