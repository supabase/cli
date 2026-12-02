import {
  readFunctionsGateway,
  type ComputeStack,
} from "./compute-stacks.macro.ts" with { type: "macro" };

/**
 * The Deno entrypoint `compute new --experimental-migrate-from-functions` writes: it serves every
 * function under `functions/` from one instance. Read from `./functions-gateway/` as ordinary files.
 */
export const FUNCTIONS_GATEWAY_FILES: ComputeStack = await readFunctionsGateway();
