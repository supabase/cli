import { Effect, Schema } from "effect";
import { liftSync } from "../../../shared/lift-sync.ts";
import { validateCliConfig as validate } from "./validate.ts";

/** The Effect form of `validateCliConfig`: a `SchemaError` fails typed, anything else is a defect. */
export const validateCliConfig = Effect.fn("CliConfig.validate")((value: unknown) =>
  liftSync(() => validate(value), Schema.isSchemaError),
);
