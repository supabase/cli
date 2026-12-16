import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { TelemetryRuntime } from "../shared/telemetry/runtime.service.ts";
import { envValue } from "../shared/config/env-option.ts";
import { LOOKS, type Look, setLook } from "../shared/output/look.ts";
import { preparePrinter, setUiSets } from "../ui/active.ts";
import { COLOR_SETS, GLYPH_SETS, PICKER_SETS, SPINNER_SETS, type UiSets } from "../ui/sets.ts";
import { UiFlag } from "./global-flags.ts";

const LookFile = Schema.fromJsonString(Schema.Struct({ look: Schema.Literals(LOOKS) }));
const decodeLookFile = Schema.decodeUnknownEffect(LookFile);
const encodeLookFile = Schema.encodeEffect(LookFile);

const isLook = (value: string): value is Look => (LOOKS as ReadonlyArray<string>).includes(value);

const lookFileIn = (home: string) =>
  Path.Path.use((path) => Effect.succeed(path.join(home, "ui.json")));

/** The look saved with `supabase ui`; none when unset or unreadable. */
export const readSavedLook = Effect.fn("Look.readSaved")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* Effect.serviceOption(TelemetryRuntime);
    if (Option.isNone(runtime)) return Option.none<Look>();
    const file = yield* lookFileIn(runtime.value.configDir);
    if (!(yield* fs.exists(file))) return Option.none<Look>();
    const saved = yield* decodeLookFile(yield* fs.readFileString(file));
    return Option.some(saved.look);
  },
  Effect.orElseSucceed(Option.none<Look>),
);

/** Saves `look` as the default for every later run. */
export const saveLook = Effect.fn("Look.save")(function* (look: Look) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* lookFileIn((yield* TelemetryRuntime).configDir);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(file, `${yield* encodeLookFile({ look })}\n`);
  return file;
});

/**
 * The look for this run: `--ui`, then `SUPABASE_UI`, then the saved setting, then `current`. An
 * unknown `SUPABASE_UI` value falls through, so a typo never changes the output.
 */
const resolveLookWith = Effect.fn("Look.resolve")(function* (flag: Option.Option<Look>) {
  if (Option.isSome(flag)) return flag.value;
  const env = (yield* envValue("SUPABASE_UI"))?.trim();
  if (env !== undefined && isLook(env)) return env;
  return Option.getOrElse(yield* readSavedLook(), (): Look => "current");
});

/** {@link resolveLookWith} from the parsed `--ui` flag. */
export const resolveLook = Effect.gen(function* () {
  return yield* resolveLookWith(yield* UiFlag);
});

/** The last `--ui` value in argv before a bare `--`, for code that runs before the parser. */
const lookFlagFromArgs = (args: ReadonlyArray<string>): Option.Option<Look> => {
  let found: string | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break;
    if (arg.startsWith("--ui=")) found = arg.slice("--ui=".length);
    else if (arg === "--ui") found = args[index + 1];
  }
  return found !== undefined && isLook(found) ? Option.some(found) : Option.none();
};

/** {@link resolveLookWith} from raw argv, so output built before parsing uses the same look. */
export const resolveLookFromArgs = (args: ReadonlyArray<string>) =>
  resolveLookWith(lookFlagFromArgs(args));

const setFromEnv = <const Names extends ReadonlyArray<string>>(name: string, names: Names) =>
  Effect.map(envValue(name), (raw): Names[number] => {
    const value = raw?.trim();
    return value !== undefined && names.includes(value) ? value : (names[0] as Names[number]);
  });

/**
 * The parts of the next look for this run, each from its own variable so they can be mixed:
 * `SUPABASE_UI_GLYPHS`, `SUPABASE_UI_COLORS`, `SUPABASE_UI_SPINNER` and `SUPABASE_UI_PICKER`.
 * An unset or unknown value keeps the first set.
 */
const resolveUiSets = Effect.gen(function* () {
  return {
    glyphs: yield* setFromEnv("SUPABASE_UI_GLYPHS", GLYPH_SETS),
    colors: yield* setFromEnv("SUPABASE_UI_COLORS", COLOR_SETS),
    spinner: yield* setFromEnv("SUPABASE_UI_SPINNER", SPINNER_SETS),
    picker: yield* setFromEnv("SUPABASE_UI_PICKER", PICKER_SETS),
  } satisfies UiSets;
});

/** Applies `look` for this run: its sets and, for the next look, the printer it draws with. */
export const applyLook = Effect.fn("Look.apply")(function* (look: Look) {
  setLook(look);
  setUiSets(yield* resolveUiSets);
  if (look === "next") yield* preparePrinter();
});
