import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { browserLayer } from "../../shared/runtime/browser.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { issueBug, issueDocs, issueFeature } from "./issue.handler.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";
import { issueFoundHowChoices, issueImpactChoices } from "../../shared/issue/issue-url.ts";

const issueNoBrowserFlag = Flag.Boolean("no-browser").pipe(
  Flag.withDescription("Print the issue form URL without opening a browser."),
  Flag.withDefault(false),
);

const issueOptionalTextFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const issueCommonContextFlag = issueOptionalTextFlag(
  "additional-context",
  "Extra context to prefill on the issue form.",
);

export const issueBugConfig = {
  area: issueOptionalTextFlag("area", "Affected CLI area."),
  command: issueOptionalTextFlag("command", "Command that failed."),
  actualOutput: issueOptionalTextFlag("actual-output", "Actual output or error text."),
  expectedBehavior: issueOptionalTextFlag("expected-behavior", "Expected behavior."),
  reproduce: issueOptionalTextFlag("reproduce", "Steps to reproduce."),
  impact: Flag.ChoiceWithValue("impact", issueImpactChoices).pipe(
    Flag.withDescription("How much the bug affects your work."),
    Flag.optional,
  ),
  foundHow: Flag.ChoiceWithValue("found-how", issueFoundHowChoices).pipe(
    Flag.withDescription("How you found the bug."),
    Flag.optional,
  ),
  crashReportId: issueOptionalTextFlag(
    "crash-report-id",
    "Crash report or support ticket ID, if you have one.",
  ),
  dockerServices: issueOptionalTextFlag(
    "docker-services",
    "Relevant Docker service status or logs.",
  ),
  additionalContext: issueCommonContextFlag,
  noBrowser: issueNoBrowserFlag,
} as const;

const issueFeatureConfig = {
  existingIssues: Flag.Boolean("existing-issues").pipe(
    Flag.withDescription("Prefill the existing issues checklist."),
    Flag.withDefault(false),
  ),
  area: issueOptionalTextFlag("area", "Affected CLI area."),
  problem: issueOptionalTextFlag("problem", "Problem the feature should solve."),
  proposedSolution: issueOptionalTextFlag("proposed-solution", "Proposed solution."),
  alternatives: issueOptionalTextFlag("alternatives", "Alternatives considered."),
  additionalContext: issueCommonContextFlag,
  noBrowser: issueNoBrowserFlag,
} as const;

const issueDocsConfig = {
  link: issueOptionalTextFlag("link", "Relevant documentation link."),
  issueType: issueOptionalTextFlag("issue-type", "Documentation issue type."),
  problem: issueOptionalTextFlag("problem", "What is confusing, missing, or incorrect."),
  improvement: issueOptionalTextFlag("improvement", "Suggested documentation improvement."),
  additionalContext: issueCommonContextFlag,
  noBrowser: issueNoBrowserFlag,
} as const;

export type IssueBugFlags = CliCommand.Command.Config.Infer<typeof issueBugConfig>;
export type IssueFeatureFlags = CliCommand.Command.Config.Infer<typeof issueFeatureConfig>;
export type IssueDocsFlags = CliCommand.Command.Config.Infer<typeof issueDocsConfig>;

const issueBugCommand = Command.make("bug", issueBugConfig).pipe(
  withSearchHints({
    intents: [
      "the CLI crashed or behaves wrongly and I want to report it",
      "file a bug report with my version and OS prefilled",
    ],
    keywords: ["crash", "bug report"],
  }),
  Command.withDescription("Open a GitHub bug report with local CLI details prefilled."),
  Command.withShortDescription("Open a bug report"),
  Command.withExamples([
    {
      command:
        'supabase issue bug --command "supabase start" --actual-output "database failed to start"',
      description: "Open a prefilled bug report for a failing command",
    },
    {
      command: 'supabase issue bug --crash-report-id "abc123" --no-browser',
      description: "Print a prefilled issue URL with a crash report ID",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "area",
      "command",
      "actual-output",
      "expected-behavior",
      "reproduce",
      "impact",
      "found-how",
      "crash-report-id",
      "docker-services",
      "additional-context",
      "no-browser",
    ],
  }),
  Command.withHandler((flags) =>
    issueBug(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["issue", "bug"])),
  Command.provide(browserLayer),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);

const issueFeatureCommand = Command.make("feature", issueFeatureConfig).pipe(
  withSearchHints({
    intents: [
      "ask for a new CLI feature",
      "suggest an improvement to the CLI",
      "request a missing command or flag",
    ],
    keywords: ["feature request", "enhancement"],
  }),
  Command.withDescription("Open a GitHub feature request with useful context prefilled."),
  Command.withShortDescription("Open a feature request"),
  Command.withExamples([
    {
      command:
        'supabase issue feature --existing-issues --problem "I need to rotate local secrets" --proposed-solution "Add a secrets rotate command"',
      description: "Open a prefilled feature request",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "existing-issues",
      "area",
      "problem",
      "proposed-solution",
      "alternatives",
      "additional-context",
      "no-browser",
    ],
  }),
  Command.withHandler((flags) =>
    issueFeature(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["issue", "feature"])),
  Command.provide(browserLayer),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);

const issueDocsCommand = Command.make("docs", issueDocsConfig).pipe(
  withSearchHints({
    intents: ["report unclear or wrong CLI documentation", "docs are missing or outdated"],
    keywords: ["typo", "documentation bug"],
  }),
  Command.withDescription("Open a GitHub documentation issue with useful context prefilled."),
  Command.withShortDescription("Open a documentation issue"),
  Command.withExamples([
    {
      command:
        'supabase issue docs --link "https://supabase.com/docs/guides/cli" --problem "The flag description is outdated"',
      description: "Open a prefilled documentation issue",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "link",
      "issue-type",
      "problem",
      "improvement",
      "additional-context",
      "no-browser",
    ],
  }),
  Command.withHandler((flags) =>
    issueDocs(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["issue", "docs"])),
  Command.provide(browserLayer),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);

export const issueCommand = Command.make("issue").pipe(
  withSearchHints({
    intents: [
      "report a problem with the CLI on GitHub",
      "file a bug, feature request or docs issue about the CLI",
      "open a GitHub issue form",
    ],
    keywords: ["github", "report a bug", "bug report", "feature request"],
  }),
  withSidebar({ category: "feedback" }),
  Command.withDescription("Open Supabase CLI GitHub issue forms."),
  Command.withShortDescription("Open GitHub issue forms"),
  Command.withSubcommands([issueBugCommand, issueFeatureCommand, issueDocsCommand]),
);
