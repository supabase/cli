import * as Schema from "effect/Schema";

export * from "effect/Schema";
export const structs: Array<unknown> = [];

export const Struct = (...args: Parameters<typeof Schema.Struct>) => {
  const schema = Schema.Struct(...args);
  structs.push(schema);
  return schema;
};
