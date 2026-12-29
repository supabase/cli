import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { resolveAgentOutputFormatFromArgs } from "../shared/cli/agent-output.ts";
import { cliEntrypointForFeatures } from "./root.ts";
import { rootDescription } from "./root-help.ts";

describe("rootDescription", () => {
  it("leaves stable releases unlabeled", () => {
    expect(rootDescription("3.0.0")).toBe("Supabase CLI.");
  });

  it.each([
    ["3.0.0-beta.12", "Supabase CLI (beta channel)."],
    ["3.0.0-next.4", "Supabase CLI (next channel)."],
    ["0.0.0-pr.1234", "Supabase CLI (preview build)."],
    ["0.0.0-dev", "Supabase CLI (development build)."],
    ["0.0.0-automated", "Supabase CLI (development build)."],
  ])("labels %j as %j", (version, expected) => {
    expect(rootDescription(version)).toBe(expected);
  });
});

describe("cliEntrypointForFeatures agent default", () => {
  it.each([
    [["skill", "display", "overview"], "text"],
    [["--debug", "skill", "display", "--workdir", "/tmp/app"], "text"],
    [["skill", "list"], "json"],
    [["db", "push"], "json"],
  ] as const)("resolves %j to %s", (args, expected) => {
    expect(cliEntrypointForFeatures({}, args).agentDefaultOutputFormat).toBe(expected);
  });
});

describe("help search for a detected agent", () => {
  it.each([
    ["help", "search", "create", "a", "preview", "branch"],
    ["help", "search", "--limit", "2", "show", "help", "for", "db"],
  ])("defaults %j to JSON, since it is a command and not a help request", (...args) => {
    const { agentDefaultOutputFormat } = cliEntrypointForFeatures({}, args);
    expect(
      resolveAgentOutputFormatFromArgs(args, Option.some("claude-code"), agentDefaultOutputFormat),
    ).toBe("json");
  });

  it("keeps text for help search --help", () => {
    const args = ["help", "search", "--help"];
    expect(resolveAgentOutputFormatFromArgs(args, Option.some("claude-code"))).toBe("text");
  });
});
