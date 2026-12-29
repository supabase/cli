import { Console, Effect } from "effect";
import { operationDefinitions } from "./effect.ts";
import { structs } from "./operation-schema-tracker.ts";

const operation = operationDefinitions.v1CreateAProject;
const method = operation.method;
const before = structs.length;
const first = operation.inputSchema;
const after = structs.length;
const second = operation.inputSchema;

Effect.runSync(
  Console.log(
    JSON.stringify({
      method,
      createdOnFirstRead: structs.slice(before, after).includes(first),
      cached: first === second && structs.length === after,
    }),
  ),
);
