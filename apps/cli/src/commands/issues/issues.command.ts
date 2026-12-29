import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { FlagDocumentation } from "../../command-internal/flag-documentation.ts";
import {
  STACK_SELECTOR_FLAGS,
  STACK_SELECTOR_FLAG_NAMES,
} from "../../command-internal/stack-target.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { issues } from "./issues.handler.ts";
import { advisorChecksRuntimeLayer } from "../../command-internal/advisors/advisors.layers.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withFlagSearchHints, withSearchHints } from "../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  type: Flag.Literals("type", ["all", "security", "performance", "health"] as const).pipe(
    withFlagSearchHints({
      intents: ["only check security or performance"],
      keywords: ["advisor type"],
    }),
    Flag.withDescription("Type of issues to check: all, security, performance, health."),
    Flag.annotate(FlagDocumentation, { defaultValue: "all" }),
    Flag.optional,
  ),
  severity: Flag.Literals("severity", ["info", "warning", "critical"] as const).pipe(
    withFlagSearchHints({ intents: ["hide minor warnings", "only show critical problems"] }),
    Flag.withDescription("Minimum issue severity to display: info, warning, critical."),
    Flag.annotate(FlagDocumentation, { defaultValue: "info" }),
    Flag.optional,
  ),
  failOn: Flag.Literals("fail-on", ["none", "info", "warning", "critical"] as const).pipe(
    withFlagSearchHints({
      intents: [
        "exit with an error in CI when problems are found",
        "break the build on critical warnings",
      ],
      keywords: ["ci", "exit code"],
    }),
    Flag.withDescription("Minimum displayed issue severity to exit with non-zero status."),
    Flag.annotate(FlagDocumentation, { defaultValue: "none" }),
    Flag.optional,
  ),
} as const;

export type IssuesFlags = CliCommand.Command.Config.Infer<typeof config>;

export const issuesCommand = Command.make("issues", config).pipe(
  withSearchHints({
    intents: [
      "check my project for security, performance or health problems",
      "see security and performance findings for my project",
      "is my database healthy or misconfigured",
      "fail CI when there are critical warnings",
    ],
    keywords: ["advisors", "audit", "health check"],
  }),
  withSidebar({ category: "projects", title: "Check project issues" }),
  Command.withDescription(
    "Checks security, performance, and health issues. Remote health checks cover elevated error rates for the Data API, Auth, Storage, and Edge Functions. Remote category failures preserve available findings, report unavailable coverage, and exit with status 1. Authentication and authorization failures are fatal.",
  ),
  Command.withShortDescription("Checks security, performance, and health issues"),
  Command.withHandler((flags) =>
    issues(flags).pipe(
      withCommandTelemetry({ flags, config, outputFormats: GLOBAL_OUTPUT_FORMATS }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(commandRuntimeLayer(["issues"])),
  Command.provide(advisorChecksRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "its transaction is always rolled back",
  }),
  withImpact("read"),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v2-run-project-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", oneOf: ["all", "health"] }],
          },
          {
            operationId: "v2-run-project-advisors",
            kind: "required",
            when: [{ dbTarget: ["linked"] }, { flag: "type", present: false }],
          },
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
        noApiEffectFlags: ["severity", "fail-on", ...STACK_SELECTOR_FLAG_NAMES],
      },
      withCondition(projectRefPicker, { dbTarget: ["linked"] }),
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
