import { V1GetSslEnforcementConfigOutput } from "@supabase/api/effect";
import { Schema } from "effect";
import { type V3ResultEncodeContext } from "../../command-internal/command-executor.ts";
import { encodeEnv, encodeSortedJson } from "../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
} from "../../command-internal/struct-output.encoders.ts";
import { printSslStatus } from "./ssl-enforcement.format.ts";
import { SSL_ENFORCEMENT_RESPONSE_SHAPE } from "./ssl-enforcement.response-shape.ts";

const output = Schema.Struct({
  ...V1GetSslEnforcementConfigOutput.fields,
  message: Schema.Literal(""),
});
type Result = { output: typeof output.Type };
export const sslDelivery = {
  output,
  hooks: {
    onV3ResultEncode: (
      { output: { currentConfig, appliedSuccessfully } }: Result,
      { outputFlag, format }: V3ResultEncodeContext,
    ) => {
      const response = { currentConfig, appliedSuccessfully };
      switch (outputFlag) {
        case "json":
          return encodeSortedJson(response);
        case "yaml":
          return encodeStructYaml(response, SSL_ENFORCEMENT_RESPONSE_SHAPE);
        case "toml":
          return encodeStructToml(response, SSL_ENFORCEMENT_RESPONSE_SHAPE);
        case "env":
          return encodeEnv(response) + "\n";
      }
      return format === "text" ? printSslStatus(response) : undefined;
    },
  },
};
