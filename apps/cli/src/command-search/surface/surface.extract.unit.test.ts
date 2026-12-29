import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import { withApiOperation } from "../../command-internal/api-operation.ts";
import { withDeprecated } from "../../command-internal/command-access-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { ExperimentalFlag } from "../../command-internal/global-flags.ts";
import { withFlagSearchHints, withSearchHints } from "../../command-internal/search-hints.ts";
import { STACK_SELECTOR_FLAGS } from "../../command-internal/stack-target.ts";
import { targetFlags } from "../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import {
  extractSearchSurface,
  SurfaceExtractionError,
  type SurfaceInput,
  type SurfaceRoot,
} from "./surface.extract.ts";
import type { SearchEntry } from "./surface.schema.ts";

const hints = withSearchHints({ intents: ["do the thing", "get it done"] });
const local = withTargetPolicy({ group: "local-only", consent: "none" });

const leaf = <const Config extends Record<string, Flag.Flag<any>>>(
  name: string,
  config: Config = {} as Config,
) => Command.make(name, config).pipe(hints, local, withImpact("read"));

const group = (name: string, children: ReadonlyArray<Command.Command.Any>) =>
  Command.make(name).pipe(Command.withSubcommands(children as never), hints);

const rootOf = (children: ReadonlyArray<Command.Command.Any>) =>
  Command.make("supabase").pipe(
    Command.withSubcommands(children as never),
    Command.withGlobalFlags([ExperimentalFlag]),
  );

const input = (roots: ReadonlyArray<SurfaceRoot>): SurfaceInput => ({ roots });

const single = (children: ReadonlyArray<Command.Command.Any>): SurfaceInput =>
  input([{ selection: "legacy", root: rootOf(children), gates: [] }]);

const extract = (surface: SurfaceInput) => Effect.runSync(extractSearchSurface(surface));

const entriesOf = (surface: SurfaceInput): ReadonlyArray<SearchEntry> =>
  extract(surface).flatMap(({ entries }) => entries);

const entryAt = (entries: ReadonlyArray<SearchEntry>, path: string, selection?: string) =>
  entries.find(
    (entry) => entry.path.join(" ") === path && entry.selection === (selection ?? entry.selection),
  );

describe("extractSearchSurface", () => {
  it("leaves out unlisted commands, deprecated commands and hidden flags", () => {
    const entries = entriesOf(
      single([
        group("db", [
          leaf("push", {
            shown: Flag.String("shown"),
            secret: Flag.String("secret").pipe(Flag.withHidden),
          }),
          leaf("internal").pipe(Command.unlisted),
          leaf("old").pipe(withDeprecated),
        ]),
      ]),
    );

    expect(entries.map(({ path }) => path.join(" "))).toEqual(["db", "db push"]);
    expect(entryAt(entries, "db push")?.flags?.map(({ name }) => name)).toEqual(["shown"]);
  });

  it("leaves out global flags and the target flags a command declares", () => {
    const entries = entriesOf(
      single([
        leaf("dump", {
          ...targetFlags({ subject: "database", dbUrl: false }),
          schema: Flag.String("schema"),
        }),
      ]),
    );

    expect(entryAt(entries, "dump")?.flags?.map(({ name }) => name)).toEqual(["schema"]);
  });

  it("lists the flags a group shares or declares global, and lets a local flag hide an inherited one", () => {
    const parent = Command.make("schema").pipe(
      Command.withSharedFlags({ plain: Flag.String("plain") }),
      Command.withGlobalFlags([ExperimentalFlag]),
      Command.withSubcommands([
        leaf("sync", { experimental: Flag.Boolean("experimental").pipe(Flag.withHidden) }),
        leaf("status"),
      ] as never),
      hints,
    );
    const entries = entriesOf(single([parent]));

    expect(entryAt(entries, "schema sync")?.flags?.map(({ name }) => name)).toEqual(["plain"]);
    expect(entryAt(entries, "schema status")?.flags?.map(({ name }) => name)).toEqual([
      "experimental",
      "plain",
    ]);
    expect(entryAt(entries, "schema")).not.toHaveProperty("flags");
  });

  it("carries flag hints, choices and aliases, and leaves out empty fields", () => {
    const entries = entriesOf(
      single([
        leaf("gen", {
          lang: Flag.Literals("lang", ["go", "ts"]).pipe(
            Flag.withAlias("l"),
            Flag.withDescription("Output **language**."),
            withFlagSearchHints({ intents: ["pick the output language"] }),
          ),
        }),
      ]),
    );

    expect(entryAt(entries, "gen")?.flags).toEqual([
      {
        name: "lang",
        aliases: ["l"],
        description: "Output language.",
        choices: ["go", "ts"],
        hints: { intents: ["pick the output language"], keywords: [] },
      },
    ]);
    expect(entryAt(entries, "gen")).not.toHaveProperty("examples");
  });

  it("shows plain text and drops the first description line when it is the summary", () => {
    const command = leaf("push").pipe(
      Command.withDescription("Push `local` changes.\n\nSecond **paragraph**."),
    );
    const [entry] = entriesOf(single([command]));

    expect(entry).toMatchObject({
      summary: "Push local changes.",
      description: "Second paragraph.",
    });
  });

  it("shows example descriptions as plain text and keeps the command verbatim", () => {
    const command = leaf("push").pipe(
      Command.withExamples([
        { command: "supabase push `--dry-run`", description: "Skip `pg_temp` and **all** locks." },
      ]),
    );
    const [entry] = entriesOf(single([command]));

    expect(entry?.examples).toEqual([
      { command: "supabase push `--dry-run`", description: "Skip pg_temp and all locks." },
    ]);
  });

  it("leaves the target off a group that is not runnable", () => {
    const grouped = group("db", [leaf("push")]).pipe(local);
    const entries = entriesOf(single([grouped]));

    expect(entryAt(entries, "db")).not.toHaveProperty("target");
    expect(entryAt(entries, "db push")).toMatchObject({ target: "local-only" });
  });

  it("carries the impact a command declares, in its order, and none for a group", () => {
    const when = [
      { flag: "dry-run", impact: "read" },
      { flag: "all", impact: "destructive" },
    ] as const;
    const entries = entriesOf(
      single([
        group("db", [leaf("show"), leaf("drop").pipe(withImpact({ default: "write", when }))]),
      ]),
    );

    expect(entryAt(entries, "db")).not.toHaveProperty("impact");
    expect(entryAt(entries, "db show")?.impact).toEqual({ default: "read" });
    expect(entryAt(entries, "db drop")?.impact).toEqual({ default: "write", when });
  });

  it("keeps the long description when a short description is set", () => {
    const command = leaf("push").pipe(
      Command.withShortDescription("Push changes"),
      Command.withDescription("Push every local change to the remote."),
    );

    expect(entriesOf(single([command]))[0]).toMatchObject({
      summary: "Push changes",
      description: "Push every local change to the remote.",
    });
  });

  it("gives each command the sidebar category of its top-level command", () => {
    const shards = extract(
      single([group("db", [leaf("push")]).pipe(withSidebar({ category: "database" }))]),
    );

    expect(shards[0]?.category).toBe("Database");
  });

  it("records the opt-in gate of an experimental family once per shard with its enable text", () => {
    const withCompute = rootOf([leaf("push"), group("compute", [leaf("new")])]);
    const without = rootOf([leaf("push")]);
    const shards = extract(
      input([
        {
          selection: "legacy",
          root: withCompute,
          gates: [{ feature: "compute", enable: "Set compute on.", without }],
        },
      ]),
    );
    const compute = shards.find(({ noun }) => noun === "compute");

    expect(compute?.gates).toEqual([{ feature: "compute", enable: "Set compute on." }]);
    expect(compute?.entries.map(({ gate, stability }) => [gate, stability])).toEqual([
      ["compute", "experimental"],
      ["compute", "experimental"],
    ]);
    expect(shards.find(({ noun }) => noun === "push")?.entries[0]).toMatchObject({
      stability: "stable",
    });
    expect(shards.find(({ noun }) => noun === "push")).not.toHaveProperty("gates");
  });

  it("stores a path once as all when every selection shows it the same", () => {
    const entries = entriesOf(
      input([
        { selection: "legacy", root: rootOf([leaf("push")]), gates: [] },
        { selection: "stack", root: rootOf([leaf("push")]), gates: [] },
      ]),
    );

    expect(entries.map(({ path, selection }) => [path.join(" "), selection])).toEqual([
      ["push", "all"],
    ]);
  });

  it("keeps one entry per selection where the variants differ, and marks what the stack gate adds as all", () => {
    const entries = entriesOf(
      input([
        {
          selection: "legacy",
          root: rootOf([leaf("start").pipe(Command.withShortDescription("Start Docker"))]),
          gates: [],
        },
        {
          selection: "stack",
          root: rootOf([
            leaf("start").pipe(Command.withShortDescription("Start a stack")),
            group("stack", [leaf("destroy")]),
          ]),
          gates: [{ feature: "stack", enable: "Set stack on.", without: rootOf([leaf("start")]) }],
        },
      ]),
    );

    expect(entries.map(({ path, selection }) => [path.join(" "), selection])).toEqual([
      ["stack", "all"],
      ["stack destroy", "all"],
      ["start", "legacy"],
      ["start", "stack"],
    ]);
    expect(entries.filter(({ path }) => path[0] === "start").map(({ gate }) => gate)).toEqual([
      undefined,
      undefined,
    ]);
    expect(
      entries.filter(({ path }) => path[0] === "start").map(({ stability }) => stability),
    ).toEqual(["stable", "experimental"]);
  });

  it("leaves the stack selector out as a global flag but keeps a command's own flag of that name", () => {
    const entries = entriesOf(
      single([
        leaf("dump").pipe(Command.withGlobalFlags([...STACK_SELECTOR_FLAGS])),
        leaf("logs", { stack: Flag.String("stack") }),
      ]),
    );

    expect(entryAt(entries, "dump")).not.toHaveProperty("flags");
    expect(entryAt(entries, "logs")?.flags?.map(({ name }) => name)).toEqual(["stack"]);
  });

  it("marks a generated API command with its operation id", () => {
    const entries = entriesOf(
      single([leaf("push"), leaf("pull").pipe(withApiOperation("v1-pull"))]),
    );

    expect(entryAt(entries, "pull")?.api).toEqual({ operationId: "v1-pull" });
    expect(entryAt(entries, "push")).not.toHaveProperty("api");
  });

  it("orders shards and entries the same whatever order they are declared in", () => {
    const declared = (names: ReadonlyArray<string>) =>
      extract(single(names.map((name) => group(name, [leaf("b"), leaf("a")]))));

    expect(declared(["zeta", "alpha"])).toEqual(declared(["alpha", "zeta"]));
    expect(declared(["zeta", "alpha"]).map(({ noun }) => noun)).toEqual(["alpha", "zeta"]);
    expect(declared(["alpha"])[0]?.entries.map(({ path }) => path.join(" "))).toEqual([
      "alpha",
      "alpha a",
      "alpha b",
    ]);
  });

  describe("failures name every problem", () => {
    const problemsOf = (surface: SurfaceInput) => {
      const failure = Effect.runSync(Effect.flip(extractSearchSurface(surface)));
      expect(failure).toBeInstanceOf(SurfaceExtractionError);
      return failure.problems;
    };

    it("fails on a runnable command without a target", () => {
      const problems = problemsOf(single([Command.make("push").pipe(hints, withImpact("write"))]));

      expect(problems).toEqual([
        "push (legacy): runnable command declares no target; add withTargetPolicy",
      ]);
    });

    it("fails on a runnable command without an impact", () => {
      const problems = problemsOf(single([Command.make("push").pipe(hints, local)]));

      expect(problems).toEqual([
        "push (legacy): runnable command declares no impact; add withImpact",
      ]);
    });

    it("fails on a visible command without hints, group or leaf", () => {
      const problems = problemsOf(
        single([
          Command.make("db").pipe(
            Command.withSubcommands([
              Command.make("push").pipe(local, withImpact("write")),
            ] as never),
          ),
        ]),
      );

      expect(problems).toEqual([
        "db (legacy): no search hints; add withSearchHints",
        "db push (legacy): no search hints; add withSearchHints",
      ]);
    });

    it("fails when a command is gated by two features", () => {
      const full = rootOf([leaf("push"), leaf("both")]);
      const only = rootOf([leaf("push")]);
      const problems = problemsOf(
        input([
          {
            selection: "legacy",
            root: full,
            gates: [
              { feature: "compute", enable: "x", without: only },
              { feature: "traces", enable: "y", without: only },
            ],
          },
        ]),
      );

      expect(problems).toEqual(["both (legacy): gated by more than one feature (compute, traces)"]);
    });

    it("fails on a removed command that is still listed", () => {
      const removed = Command.make("branch").pipe(
        hints,
        withTargetPolicy({ group: "removed", consent: "none" }),
        withImpact("read"),
      );

      expect(problemsOf(single([removed]))).toEqual([
        "branch (legacy): a removed command is still listed in help",
      ]);
    });

    it("fails when the selections disagree on how to enable a feature", () => {
      const full = rootOf([leaf("push"), leaf("both")]);
      const only = rootOf([leaf("push")]);
      const probe = (enable: string) => [{ feature: "compute" as const, enable, without: only }];

      expect(
        problemsOf(
          input([
            { selection: "legacy", root: full, gates: probe("one") },
            { selection: "stack", root: full, gates: probe("two") },
          ]),
        ),
      ).toEqual(["compute: the selections give different enable advice"]);
    });

    it("fails when the selections disagree on a command's sidebar category", () => {
      const sidebarRoot = (category: "database" | "branches") =>
        rootOf([group("db", [leaf("push")]).pipe(withSidebar({ category }))]);

      expect(
        problemsOf(
          input([
            { selection: "legacy", root: sidebarRoot("database"), gates: [] },
            { selection: "stack", root: sidebarRoot("branches"), gates: [] },
          ]),
        ),
      ).toEqual(["db: the selections give different sidebar categories"]);
    });

    it("fails when turning a feature off changes nothing", () => {
      const root = rootOf([leaf("push")]);
      const problems = problemsOf(
        input([
          { selection: "legacy", root, gates: [{ feature: "traces", enable: "x", without: root }] },
        ]),
      );

      expect(problems).toEqual([
        "legacy: turning off traces removes no command, so its gate is not wired to the tree",
      ]);
    });
  });
});
