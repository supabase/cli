import { describe, expect, it } from "@effect/vitest";
import { Option, Record as Rec } from "effect";
import { Command } from "effect/cli";
import { operationDefinitions } from "@supabase/api/effect";

import { commandTreeFor } from "../../tests/helpers/command-flags.ts";
import type { TreeNode } from "../../tests/helpers/command-flags.ts";
import { legacyFeatures, optInGates, type SelectedFeatures } from "../cli/feature-gates.ts";
import type { ApiCommandEntry } from "../commands/api/api-command.model.ts";
import { apiCommands } from "../commands/api/generated.ts";
import { readApiOperation } from "./api-operation.ts";
import { readImpact, withImpact } from "./command-impact.ts";
import { readTargetPolicy, withTargetPolicy } from "./target/target-policy.ts";

describe("withImpact", () => {
  const leaf = Command.make("run");

  it("reads back a level as a default with no conditions", () => {
    expect(readImpact(leaf.pipe(withImpact("write")))).toEqual(
      Option.some({ default: "write", when: [] }),
    );
  });

  it("reads back the default and the flag conditions", () => {
    const impact = leaf.pipe(
      withImpact({
        default: "destructive",
        when: [{ flag: "dry-run", impact: "read" }],
      }),
    );

    expect(readImpact(impact)).toEqual(
      Option.some({ default: "destructive", when: [{ flag: "dry-run", impact: "read" }] }),
    );
  });

  it("reads nothing from a command that declares no impact", () => {
    expect(readImpact(leaf)).toEqual(Option.none());
  });

  it("keeps the command's other annotations", () => {
    const command = leaf.pipe(
      withTargetPolicy({ group: "local-only", consent: "none" }),
      withImpact("read"),
    );

    expect(readTargetPolicy(command)).toEqual(
      Option.some({ group: "local-only", consent: "none" }),
    );
    expect(readImpact(command)).toEqual(Option.some({ default: "read", when: [] }));
  });
});

/** Every opt-in feature on, so one tree holds every command a user can reach on that backend. */
const allOn = Rec.keys(optInGates).reduce<SelectedFeatures>(
  (features, feature) => optInGates[feature].optIn(features),
  legacyFeatures,
);

const ROOTS = [
  { name: "legacy root", features: optInGates.stack.optOut(allOn) },
  { name: "stack root", features: optInGates.stack.optIn(allOn) },
] as const;

interface RunnableCommand {
  readonly path: string;
  readonly node: TreeNode;
}

/** The commands help lists, below no unlisted group, that run when invoked. */
const visibleRunnable = (tree: ReadonlyMap<string, TreeNode>): ReadonlyArray<RunnableCommand> =>
  [...tree]
    .filter(([path, node]) => {
      const words = path.split(" ");
      return (
        node.isExecutable &&
        words.every(
          (_word, index) =>
            tree.get(words.slice(0, index + 1).join(" "))?.command.unlisted !== true,
        )
      );
    })
    .map(([path, node]) => ({ path, node }));

describe.each(ROOTS)("command impact tree guards ($name)", ({ features }) => {
  const runnable = visibleRunnable(commandTreeFor(features));

  it("covers the commands of the tree", () => {
    expect(runnable.length).toBeGreaterThan(100);
  });

  it("declares an impact on every visible runnable command", () => {
    const missing = runnable
      .filter(({ node }) => Option.isNone(readImpact(node.command)))
      .map(({ path }) => path);

    expect(missing).toEqual([]);
  });

  it("lists dry-run first as read on a command with --dry-run that has other conditions or writes", () => {
    const offenders = runnable
      .filter(({ node }) => node.flags.has("dry-run"))
      .filter(({ node }) =>
        Option.exists(readImpact(node.command), ({ default: level, when }) => {
          const needsCondition = level !== "read" || when.some(({ flag }) => flag !== "dry-run");
          const first = when[0];
          return needsCondition && !(first?.flag === "dry-run" && first.impact === "read");
        }),
      )
      .map(({ path }) => path);

    expect(offenders).toEqual([]);
  });

  it("leaves a group that only holds subcommands without an impact", () => {
    const groups = [...commandTreeFor(features)]
      .filter(([, node]) => !node.isExecutable && Option.isSome(readImpact(node.command)))
      .map(([path]) => path);

    expect(groups).toEqual([]);
  });

  it("only lets a condition name a flag the command accepts and change its impact", () => {
    const offenders = runnable.flatMap(({ path, node }) =>
      Option.match(readImpact(node.command), {
        onNone: () => [],
        onSome: ({ default: level, when }) =>
          when.flatMap(({ flag, impact }) => [
            ...(node.flags.has(flag) ? [] : [`${path} --${flag}: no such flag`]),
            ...(impact === level && flag !== "dry-run"
              ? [`${path} --${flag}: repeats the default ${level}`]
              : []),
            ...(when.filter((other) => other.flag === flag).length > 1
              ? [`${path} --${flag}: listed more than once`]
              : []),
          ]),
      }),
    );

    expect(offenders).toEqual([]);
  });

  it("derives a generated command's impact from its operation", () => {
    const generated = runnable.flatMap(({ path, node }) => {
      const operationId = Option.getOrUndefined(readApiOperation(node.command.annotations));
      const entry = (apiCommands as ReadonlyArray<ApiCommandEntry>).find(
        (candidate) => candidate.operationId === operationId,
      );
      return entry === undefined ? [] : [{ path, node, entry }];
    });
    expect(generated.length).toBeGreaterThan(0);

    const offenders = generated.flatMap(({ path, node, entry }) => {
      const impact = Option.getOrUndefined(readImpact(node.command));
      const method = operationDefinitions[entry.definition].method;
      const expected = entry.readOnly ? "read" : method === "DELETE" ? "destructive" : "write";
      return entry.impact !== undefined || impact?.default === expected
        ? []
        : [`${path}: ${impact?.default} for ${method}`];
    });

    expect(offenders).toEqual([]);
  });

  it("lets an operation's policy replace the impact its HTTP method implies", () => {
    const disable = runnable.find(({ path }) => path === "warehouse disable");

    expect(disable && readImpact(disable.node.command)).toEqual(
      Option.some({
        default: "write",
        when: [
          { flag: "dry-run", impact: "read" },
          { flag: "delete-data", impact: "destructive" },
        ],
      }),
    );
  });
});
