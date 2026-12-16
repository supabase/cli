import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import { Command, Flag } from "effect/cli";
import { helpDocFor } from "../../shared/cli/subcommand-flag-suggestions.ts";
import { textCliOutputFormatter } from "../../shared/output/text-formatter.ts";
import { allFeaturesRoot, hintedCommands, type StackBackend } from "./hint-tree.ts";
import {
  readSearchHints,
  withFlagSearchHints,
  withSearchHints,
  type SearchHints,
} from "./search-hints.ts";

const BACKENDS: ReadonlyArray<StackBackend> = ["legacy", "stack"];
const MAX_COMMAND_INTENTS = 6;
const MIN_COMMAND_INTENTS = 2;
const MAX_COMMAND_KEYWORDS = 8;
const MAX_FLAG_INTENTS = 3;
const MAX_FLAG_KEYWORDS = 5;
const MAX_INTENT_LENGTH = 80;

const repeated = (texts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  return texts.filter((text) => {
    const key = text.toLowerCase();
    const isRepeat = seen.has(key);
    seen.add(key);
    return isRepeat;
  });
};

const hintsOf = (hints: Option.Option<SearchHints>): SearchHints =>
  Option.getOrElse(hints, () => ({ intents: [], keywords: [] }));

describe.each(BACKENDS)("search hints on the %s backend tree", (backend) => {
  const commands = hintedCommands(allFeaturesRoot(backend));

  it("covers every visible command and group", () => {
    const unhinted = commands.filter(({ hints }) => Option.isNone(hints)).map(({ path }) => path);

    expect(commands.length).toBeGreaterThan(150);
    expect(unhinted).toEqual([]);
  });

  it("keeps every command and group within the per-command budget", () => {
    const problems = commands.flatMap(({ path, hints }) => {
      const { intents, keywords } = hintsOf(hints);
      return [
        ...(intents.length < MIN_COMMAND_INTENTS || intents.length > MAX_COMMAND_INTENTS
          ? [`${path}: ${intents.length} intents`]
          : []),
        ...(keywords.length > MAX_COMMAND_KEYWORDS ? [`${path}: ${keywords.length} keywords`] : []),
        ...intents
          .filter((intent) => intent.length > MAX_INTENT_LENGTH)
          .map((intent) => `${path}: intent over ${MAX_INTENT_LENGTH} characters: ${intent}`),
        ...[...intents, ...keywords]
          .filter((text) => text.trim() !== text || text === "")
          .map((text) => `${path}: blank or untrimmed hint "${text}"`),
        ...repeated(intents).map((text) => `${path}: repeated intent "${text}"`),
        ...repeated(keywords).map((text) => `${path}: repeated keyword "${text}"`),
      ];
    });

    expect(problems).toEqual([]);
  });

  it("keeps every flag hint within the per-flag budget", () => {
    const problems = commands.flatMap(({ path, flags }) =>
      flags.flatMap(({ name, hints }) => {
        const { intents, keywords } = hintsOf(hints);
        return [
          ...(Option.isSome(hints) && intents.length === 0
            ? [`${path} --${name}: no intents`]
            : []),
          ...(intents.length > MAX_FLAG_INTENTS
            ? [`${path} --${name}: ${intents.length} intents`]
            : []),
          ...(keywords.length > MAX_FLAG_KEYWORDS
            ? [`${path} --${name}: ${keywords.length} keywords`]
            : []),
          ...intents
            .filter((intent) => intent.length > MAX_INTENT_LENGTH)
            .map(
              (intent) =>
                `${path} --${name}: intent over ${MAX_INTENT_LENGTH} characters: ${intent}`,
            ),
          ...repeated(intents).map((text) => `${path} --${name}: repeated intent "${text}"`),
          ...repeated(keywords).map((text) => `${path} --${name}: repeated keyword "${text}"`),
        ];
      }),
    );

    expect(problems).toEqual([]);
  });
});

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
  const helpOf = (root: ReturnType<typeof build>) => {
    const dump = root.subcommands.flatMap((group) => group.commands)[0];
    if (dump === undefined) throw new Error("no dump command");
    const doc = helpDocFor(dump, ["supabase", "dump"]);
    if (doc === undefined) throw new Error("no help doc");
    return textCliOutputFormatter({ rootCommand: root, args: [] }).formatHelpDoc(doc);
  };

  it("leaves command and flag help unchanged", () => {
    const hinted = build(true);

    expect(helpOf(hinted)).toBe(helpOf(build(false)));
    expect(helpOf(hinted)).not.toContain("pg_dump");
  });

  it("reads back what it attached, with keywords defaulting to none", () => {
    const [command] = hintedCommands(build(true));
    const flag = command?.flags[0];

    expect(command?.hints).toEqual(
      Option.some({ intents: ["export my database"], keywords: ["pg_dump"] }),
    );
    expect(flag?.hints).toEqual(
      Option.some({ intents: ["export rows without definitions"], keywords: [] }),
    );
    expect(readSearchHints(build(false).annotations)).toEqual(Option.none());
  });
});
