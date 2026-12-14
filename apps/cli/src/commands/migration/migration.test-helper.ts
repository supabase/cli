import type { Param } from "effect/cli";
import { Effect, Layer, type Schema } from "effect";

import { mockAnalytics, mockProcessControl } from "../../../tests/helpers/mocks.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
  type ResultReadyContext,
} from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";

export const testMigration =
  <
    Flags extends Record<string, unknown>,
    S extends Schema.Codec<unknown, unknown>,
    A extends { readonly output: S["Type"] },
    E,
    R,
  >(
    name: string,
    declaration: {
      readonly config: Readonly<Record<string, Param.Any>>;
      readonly output: S;
      readonly handler: (flags: Flags) => Effect.Effect<A, E, R>;
      readonly hooks?: {
        readonly onResultReady?: (result: A, context: ResultReadyContext) => Effect.Effect<void>;
      };
    },
  ) =>
  (flags: Flags) =>
    CommandExecutor.use((executor) =>
      executor.run({ ...declaration, owner: "executor" }, flags, Layer.empty),
    ).pipe(
      Effect.provide([
        commandExecutorLayer,
        commandProjectLayer,
        commandRuntimeLayer(["migration", name]),
        mockAnalytics().layer,
        mockProcessControl().layer,
      ]),
    );
