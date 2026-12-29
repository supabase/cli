import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { type Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import {
  AdvisorLintSchema,
  encodeAdvisorLints,
} from "../../../command-internal/advisors/advisors.format.ts";
import { dbAdvisors } from "./advisors.handler.ts";
import { dbAdvisorsRuntime } from "./advisors.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import {
  STACK_SELECTOR_FLAGS,
  STACK_SELECTOR_FLAG_NAMES,
} from "../../../command-internal/stack-target.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  type: Flag.Literals("type", ["all", "security", "performance"] as const).pipe(
    Flag.withDescription("Type of advisors to check: all, security, performance."),
    Flag.annotate(FlagDocumentation, { defaultValue: "all" }),
    Flag.optional,
  ),
  level: Flag.Literals("level", ["info", "warn", "error"] as const).pipe(
    Flag.withDescription("Minimum issue level to display: info, warn, error."),
    Flag.annotate(FlagDocumentation, { defaultValue: "warn" }),
    Flag.optional,
  ),
  failOn: Flag.Literals("fail-on", ["none", "info", "warn", "error"] as const).pipe(
    withFlagSearchHints({
      intents: ["fail the CI build when issues are found"],
      keywords: ["ci", "exit code"],
    }),
    Flag.withDescription("Issue level to exit with non-zero status: none, info, warn, error."),
    Flag.annotate(FlagDocumentation, { defaultValue: "none" }),
    Flag.optional,
  ),
} as const;

export type DbAdvisorsFlags = CliCommand.Command.Config.Infer<typeof config>;

type DbAdvisorsReport = Effect.Success<ReturnType<typeof dbAdvisors>>;

export const dbAdvisorsDeclaration = {
  config,
  output: Schema.Struct({
    results: Schema.Array(AdvisorLintSchema),
    message: Schema.Literal("db advisors"),
  }),
  handler: dbAdvisors,
  hooks: {
    onResultReady: ({ output: { results } }: DbAdvisorsReport, { ux }: ResultReadyContext) => {
      if (results.length === 0) return ux.writeStderrLine("No issues found");
      return ux.writeStdout(() => encodeAdvisorLints(results));
    },
  },
};

export const dbAdvisorsCommand = Command.make("advisors", config).pipe(
  withSearchHints({
    intents: [
      "check my database for security and performance problems",
      "find missing row level security or indexes",
      "list advisor findings by level",
    ],
    keywords: ["rls", "audit", "index"],
  }),
  withManagedHandler({ ...dbAdvisorsDeclaration, runtime: dbAdvisorsRuntime }),
  withSidebar({ title: "Check database for security and performance issues" }),
  Command.withDescription("Checks database for security and performance issues."),
  Command.withShortDescription("Checks database for security and performance issues"),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "its transaction is always rolled back",
  }),
  withImpact("read"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-get-security-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", oneOf: ["all", "security"] }],
          },
          {
            operationId: "v1-get-security-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", present: false }],
          },
          {
            operationId: "v1-get-performance-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", oneOf: ["all", "performance"] }],
          },
          {
            operationId: "v1-get-performance-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", present: false }],
          },
        ],
        noApiEffectFlags: ["level", "fail-on", ...STACK_SELECTOR_FLAG_NAMES],
      },
      withCondition(projectRefPicker, { dbTarget: ["linked"] }),
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
