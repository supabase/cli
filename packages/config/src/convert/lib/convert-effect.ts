import { Effect } from "effect";
import {
  CliConfigConvertError,
  convertCliConfigTomlToJsonc as tomlToJsonc,
} from "./toml-to-jsonc.ts";
import { convertCliConfigJsoncToToml as jsoncToToml } from "./jsonc-to-toml.ts";
import { liftSync } from "../../shared/lift-sync.ts";

const isConvertError = (error: unknown): error is CliConfigConvertError =>
  error instanceof CliConfigConvertError;

const lift = <A>(name: string, convert: (source: string) => A) =>
  Effect.fn(name)((source: string): Effect.Effect<A, CliConfigConvertError> =>
    liftSync(() => convert(source), isConvertError),
  );

/** The Effect form of the TOML-to-JSONC converter: a refusal fails typed, anything else is a defect. */
export const convertCliConfigTomlToJsonc = lift("CliConfig.convertTomlToJsonc", tomlToJsonc);

/** The Effect form of the JSONC-to-TOML converter: a refusal fails typed, anything else is a defect. */
export const convertCliConfigJsoncToToml = lift("CliConfig.convertJsoncToToml", jsoncToToml);
