import { Effect, Layer, Schema } from "effect";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../src/command-internal/command-executor.ts";
import { commandProjectLayer } from "../../src/command-internal/command-project.service.ts";
import {
  notebooksPullDelivery,
  type NotebooksPullFlags,
} from "../../src/commands/notebooks/pull/pull.command.ts";
import {
  notebooksPushDelivery,
  type NotebooksPushFlags,
} from "../../src/commands/notebooks/push/push.command.ts";

export const notebooksPullHandler = (flags: NotebooksPullFlags) =>
  CommandExecutor.use((executor) => executor.run(notebooksPullDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandProjectLayer]),
  );

export const notebooksPushHandler = (flags: NotebooksPushFlags) =>
  CommandExecutor.use((executor) => executor.run(notebooksPushDelivery, flags, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandProjectLayer]),
  );

export const decodeNotebookResult = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
