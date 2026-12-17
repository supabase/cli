import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import { Command, Flag } from "effect/cli";
import { helpDocFor } from "../shared/cli/subcommand-flag-suggestions.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { unwrapParam } from "./param-introspection.ts";
import {
  mergeSearchHints,
  readSearchHints,
  withFlagSearchHints,
  withSearchHints,
} from "./search-hints.ts";

describe("withSearchHints", () => {
  const plainFlag = Flag.Boolean("data-only").pipe(Flag.withDescription("Dumps only data."));
  const build = (hinted: boolean) => {
    const flag = hinted
      ? plainFlag.pipe(withFlagSearchHints({ intents: ["export rows without definitions"] }))
      : plainFlag;
    const dump = Command.make("dump", { dataOnly: flag }).pipe(
      Command.withDescription("Dumps data or schemas."),
      Command.withShortDescription("Dumps data"),
      Command.withExamples([{ command: "supabase db dump --data-only", description: "Data" }]),
    );
    const command = hinted
      ? dump.pipe(withSearchHints({ intents: ["export my database"], keywords: ["pg_dump"] }))
      : dump;
    return Command.make("supabase").pipe(Command.withSubcommands([command]));
  };
  const dumpOf = (root: ReturnType<typeof build>) => {
    const dump = root.subcommands.flatMap((group) => group.commands)[0];
    if (dump === undefined) throw new Error("no dump command");
    return dump;
  };
  const helpOf = (root: ReturnType<typeof build>) => {
    const doc = helpDocFor(dumpOf(root), ["supabase", "dump"]);
    if (doc === undefined) throw new Error("no help doc");
    return textCliOutputFormatter({ rootCommand: root, args: [] }).formatHelpDoc(doc);
  };
  const flagHints = (flag: Flag.Flag<unknown>) => {
    const single = unwrapParam(flag)?.single;
    return single === undefined ? Option.none() : readSearchHints(single.annotations);
  };

  it("leaves command and flag help unchanged", () => {
    const hinted = build(true);

    expect(helpOf(hinted)).toBe(helpOf(build(false)));
    expect(helpOf(hinted)).not.toContain("pg_dump");
  });

  it("reads back what it attached, with keywords defaulting to none", () => {
    expect(readSearchHints(dumpOf(build(true)).annotations)).toEqual(
      Option.some({ intents: ["export my database"], keywords: ["pg_dump"] }),
    );
    expect(flagHints(plainFlag.pipe(withFlagSearchHints({ intents: ["a goal"] })))).toEqual(
      Option.some({ intents: ["a goal"], keywords: [] }),
    );
    expect(readSearchHints(build(false).annotations)).toEqual(Option.none());
  });

  it.each([
    ["optional", (flag: Flag.Flag<boolean>) => Flag.optional(flag)],
    ["a default", (flag: Flag.Flag<boolean>) => Flag.withDefault(flag, false)],
  ])("keeps a flag's hints when the flag is wrapped as %s", (_wrapper, wrap) => {
    expect(flagHints(wrap(plainFlag.pipe(withFlagSearchHints({ intents: ["a goal"] }))))).toEqual(
      Option.some({ intents: ["a goal"], keywords: [] }),
    );
  });
});

describe("mergeSearchHints", () => {
  it("joins the sets in order and drops a phrase that repeats, ignoring case", () => {
    expect(
      mergeSearchHints(
        { intents: ["stop the stack", "Shut down"], keywords: ["halt"] },
        { intents: ["shut down", "keep my data"], keywords: ["Halt", "kill"] },
        { intents: ["stop the stack"] },
      ),
    ).toEqual({
      intents: ["stop the stack", "Shut down", "keep my data"],
      keywords: ["halt", "kill"],
    });
  });
});
