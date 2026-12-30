import { Effect, Layer, Option, Schema } from "effect";
import { OutputFlag, OutputFormatFlag } from "../../command-internal/global-flags.ts";
import {
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
import type {
  ResultReadyContext,
  V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { managementApiRuntime } from "../../command-internal/management-api-runtime.layer.ts";
import { quietProgressTextOutputLayer } from "../../output/quiet-progress-text-output.layer.ts";
import { machineErrorContextLayer } from "../../shared/output/machine-error-context.layer.ts";
import { outputLayerFor } from "../../shared/output/output.layer.ts";
import { Output } from "../../shared/output/output.service.ts";
import { NotebooksEnvNotSupportedError } from "./notebooks.errors.ts";

export const notebooksMachineOutputRequested = Effect.fnUntraced(function* () {
  const flag = Option.getOrUndefined(yield* OutputFlag);
  return flag === "json" || flag === "yaml" || flag === "toml" || flag === "env";
});

export const rejectNotebooksEnvOutput = Effect.fnUntraced(function* () {
  if (Option.getOrUndefined(yield* OutputFlag) === "env") {
    return yield* new NotebooksEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
});

// With both flags, v3 ran the operation with quiet text but reported failures through
// the outer machine layer, without the operation's target. Keep those scopes separate.
export function notebooksRuntime(leaf: "pull" | "push") {
  const runtime = managementApiRuntime(["notebooks", leaf]);
  const mixed = Effect.gen(function* () {
    const format = Option.getOrUndefined(yield* OutputFormatFlag);
    return format && format !== "text" && (yield* notebooksMachineOutputRequested())
      ? format
      : undefined;
  });
  return {
    required: runtime.required.pipe(
      Layer.provideMerge(
        Layer.unwrap(
          Effect.map(mixed, (format) =>
            format
              ? Layer.merge(machineErrorContextLayer, quietProgressTextOutputLayer)
              : Layer.empty,
          ),
        ),
      ),
    ),
    completion: Layer.merge(
      commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
      Layer.unwrap(Effect.map(mixed, (format) => (format ? outputLayerFor(format) : Layer.empty))),
    ),
  };
}

const common = { project_ref: Schema.String, notebooks_dir: Schema.String };
const names = Schema.Array(Schema.String);
const pull = Schema.Struct({
  ...common,
  pulled: names,
  preserved_locally: names,
  created: names,
  deleted_locally: names,
  skipped: Schema.Finite,
  message: Schema.String,
});
const push = Schema.Struct({
  ...common,
  created: names,
  updated: names,
  deleted: names,
  pulled: names,
  message: Schema.String,
});

export const notebookResult = Effect.fnUntraced(function* <T extends Record<string, unknown>>(
  payload: T,
) {
  const text = (yield* Output).format === "text" && !(yield* notebooksMachineOutputRequested());
  return { output: { ...payload, message: "" }, hookData: { payload, text } };
});

function onV3ResultEncode(
  { hookData: { payload: hookData } }: { hookData: { payload: Record<string, unknown> } },
  { outputFlag }: V3ResultEncodeContext,
) {
  if (outputFlag === "json") return encodeSortedJson(hookData);
  if (outputFlag === "yaml") return encodeYaml(hookData);
  if (outputFlag === "toml") return encodeToml(hookData);
  return undefined;
}

export const notebooksPullOutput = {
  output: pull,
  hooks: {
    onV3ResultEncode,
    onResultReady: Effect.fnUntraced(function* (
      { output, hookData }: { output: typeof pull.Type; hookData: { text: boolean } },
      { ux }: ResultReadyContext,
    ) {
      if (!hookData.text) return;
      const {
        pulled,
        notebooks_dir: dir,
        skipped,
        preserved_locally: preserved,
        deleted_locally: deleted,
        created,
      } = output;
      yield* ux.writeStdoutLine(
        pulled.length === 0
          ? "No notebooks to pull."
          : `Pulled ${pulled.length} notebook(s) into ${dir}`,
      );
      if (skipped > 0)
        yield* ux.writeStderrLine(
          `Skipped ${skipped} notebook(s) whose name cannot be a file name.`,
        );
      if (preserved.length)
        yield* ux.writeStdoutLine(`Kept ${preserved.length} existing local notebook(s) unchanged.`);
      if (deleted.length) yield* ux.writeStdoutLine(`Deleted ${deleted.length} local notebook(s).`);
      if (created.length)
        yield* ux.writeStdoutLine(`Created ${created.length} notebook(s) in the project.`);
    }),
  },
};

export const notebooksPushOutput = {
  output: push,
  hooks: {
    onV3ResultEncode,
    onResultReady: Effect.fnUntraced(function* (
      { output, hookData }: { output: typeof push.Type; hookData: { text: boolean } },
      { ux }: ResultReadyContext,
    ) {
      if (!hookData.text) return;
      const { created, updated, deleted, pulled, project_ref: ref, notebooks_dir: dir } = output;
      const count = created.length + updated.length;
      yield* ux.writeStdoutLine(
        count === 0
          ? `No notebooks in ${dir} to push.`
          : `Pushed ${count} notebook(s) to ${ref} (${created.length} created, ${updated.length} updated)`,
      );
      if (deleted.length)
        yield* ux.writeStdoutLine(`Deleted ${deleted.length} notebook(s) from the project.`);
      if (pulled.length)
        yield* ux.writeStdoutLine(
          `Wrote ${pulled.length} notebook(s) into the notebooks directory.`,
        );
    }),
  },
};
