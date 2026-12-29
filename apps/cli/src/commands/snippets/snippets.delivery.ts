import { V1GetASnippetOutput, V1ListAllSnippetsOutput } from "@supabase/api/effect";
import { Effect, Predicate, Schema } from "effect";
import type { V3ResultEncodeContext } from "../../command-internal/command-executor.ts";
import { encodeSortedJson } from "../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
  shapeBool,
  shapeFloat32,
  shapeNullable,
  shapePtr,
  shapeSlice,
  shapeString,
  shapeStruct,
} from "../../command-internal/struct-output.encoders.ts";
import { SnippetsTomlEncodeError } from "./snippets.errors.ts";
import { renderSnippetsTable } from "./snippets.format.ts";

const user = shapeStruct([
  ["id", shapeFloat32],
  ["username", shapeString],
]);
const listShape = shapeStruct([
  ["cursor", shapePtr(shapeString)],
  [
    "data",
    shapeSlice(
      shapeStruct([
        // Legacy YAML uses boolean keys for nullable descriptions. TOML rejects non-string keys.
        ["description", shapeNullable(shapeString)],
        ["favorite", shapeBool],
        ["id", shapeString],
        ["inserted_at", shapeString],
        ["name", shapeString],
        ["owner", user],
        [
          "project",
          shapeStruct([
            ["id", shapeFloat32],
            ["name", shapeString],
          ]),
        ],
        ["type", shapeString],
        ["updated_at", shapeString],
        ["updated_by", user],
        ["visibility", shapeString],
      ]),
    ),
  ],
]);

export const encodeListToml = (raw: unknown) =>
  Effect.try({
    try: () => encodeStructToml(raw, listShape),
    catch: (cause) =>
      new SnippetsTomlEncodeError({
        message: `failed to output toml: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

// Preserve unknown fields and API key order. Encoding the generated structs would drop both.
export const snippetResult = (raw: unknown): Record<string, unknown> =>
  Predicate.isObjectOrArray(raw) ? { ...raw, message: "" } : { message: "" };

const ordered = (shape: Schema.Constraint) =>
  Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((value) => value.message === "" && Schema.is(shape)(value)),
  );

type ListData = {
  raw: unknown;
  parsed: typeof V1ListAllSnippetsOutput.Type;
  toml: string | undefined;
};
export const listDelivery = {
  output: ordered(V1ListAllSnippetsOutput),
  hooks: {
    onV3ResultEncode: (
      { hookData }: { hookData: ListData },
      { outputFlag, format }: V3ResultEncodeContext,
    ) => {
      const { raw, parsed, toml } = hookData;
      if (outputFlag === "json") return encodeSortedJson(raw);
      if (outputFlag === "yaml") return encodeStructYaml(raw, listShape);
      if (outputFlag === "toml") return toml;
      if (format !== "text") return undefined;
      return renderSnippetsTable(
        parsed.data.map((snippet) => ({
          ...snippet,
          owner: { username: snippet.owner?.username ?? "" },
        })),
      );
    },
  },
};

export const downloadDelivery = {
  output: ordered(V1GetASnippetOutput),
  hooks: {
    onV3ResultEncode: ({ hookData }: { hookData: string }, { format }: V3ResultEncodeContext) =>
      format === "text" ? hookData + "\n" : undefined,
  },
};
