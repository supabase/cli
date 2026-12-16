import { Effect, Layer, Option, Ref, Schema } from "effect";

import {
  CommandTarget,
  CommandTargetJson,
  type RenderedTarget,
  type TargetView,
} from "./command-target.service.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../../auth/command-platform-api-factory.service.ts";
import { MachineErrorContext } from "./machine-error-context.service.ts";
import { Output } from "./output.service.ts";
import { detailRows } from "./gutter.ts";
import { nextLookOn } from "./look.ts";
import { uiGlyph } from "../../ui/active.ts";
import * as Tone from "../../ui/text.ts";
import type { Rich, Text } from "../../ui/text.ts";

interface AnnouncedTargets {
  readonly texts: ReadonlyArray<string>;
  readonly first: Option.Option<CommandTargetJson>;
}

const encodeTargetJson = Schema.encodeEffect(CommandTargetJson);

/**
 * A target for people: the name, then the ID dim, then the branch, with production marked in
 * amber. Falls back to the announced text for targets without a view.
 */
const targetRow = (rendered: RenderedTarget, localHint: string | undefined): Text => {
  const view = rendered.view;
  if (view === undefined) return rendered.text;
  const hint = rendered.json.kind === "local" ? localHint : undefined;
  return viewRow(view, hint);
};

const viewRow = (view: TargetView, hint?: string): Rich => {
  const parts = [
    view.name ?? view.id,
    view.name === undefined || view.id === undefined ? undefined : Tone.muted(view.id),
    view.branch === undefined ? undefined : `branch ${view.branch}`,
    view.production === true ? Tone.warning(`${uiGlyph("environment")} Production`) : undefined,
    view.preview === true ? Tone.warning(`${uiGlyph("environment")} Preview`) : undefined,
    view.note === undefined ? undefined : Tone.muted(view.note),
    hint === undefined ? undefined : Tone.muted(hint),
  ].filter((part) => part !== undefined);
  return Tone.rich(...parts.flatMap((part, index) => (index === 0 ? [part] : ["  ", part])));
};

/** The command's Management API client, built through the lazy factory when it is not provided. */
const platformApi = Effect.gen(function* () {
  const api = yield* Effect.serviceOption(CommandPlatformApi);
  if (Option.isSome(api)) return api;
  const factory = yield* Effect.serviceOption(CommandPlatformApiFactory);
  if (Option.isNone(factory)) return Option.none();
  return yield* factory.value.make.pipe(Effect.option);
});

/**
 * Fills in where an unverified hosted target points, from its project's branches: the default
 * branch or a project without branching is production, any other branch is a preview. Leaves the
 * view as it is when the API is unavailable or the answer does not name the ref.
 */
const withEnvironment = Effect.fn("CommandTarget.lookupEnvironment")(function* (
  rendered: RenderedTarget,
) {
  const view = rendered.view;
  if (view === undefined || rendered.json.kind !== "linked") return view;
  if (rendered.json.environment !== "unverified") return view;
  const api = yield* platformApi;
  if (Option.isNone(api)) return view;
  const ref = rendered.json.project_ref;
  const branches = yield* api.value.v1
    .listAllBranches({ ref })
    .pipe(Effect.timeout("2 seconds"), Effect.option);
  if (Option.isNone(branches)) {
    yield* Effect.annotateCurrentSpan("target.environment", "unknown");
    return view;
  }
  const own = branches.value.find((branch) => branch.project_ref === ref);
  const production = branches.value.length === 0 || own?.is_default === true;
  yield* Effect.annotateCurrentSpan(
    "target.environment",
    production ? "production" : own === undefined ? "unknown" : "preview",
  );
  if (production) return { ...view, production: true };
  if (own === undefined) return view;
  return {
    ...view,
    id: own.parent_project_ref,
    branch: own.name,
    preview: true,
  };
});

export const commandTargetLayer = Layer.effect(
  CommandTarget,
  Effect.gen(function* () {
    const output = yield* Output;
    const state = yield* Ref.make<AnnouncedTargets>({ texts: [], first: Option.none() });
    const localHint = yield* Ref.make(Option.none<string>());
    // A parent held back for a terminal, printed under the subject or, failing that, at the end.
    const holding = yield* Ref.make(false);
    const heldParent = yield* Ref.make(Option.none<RenderedTarget>());
    const terminal = () => output.format === "text" && nextLookOn(process.stderr);
    const printHeld = (label: string) =>
      Ref.getAndSet(heldParent, Option.none()).pipe(
        Effect.flatMap((held) =>
          Option.isNone(held)
            ? Effect.void
            : output.raw(
                detailRows(
                  [
                    [
                      label,
                      viewRow({
                        ...(held.value.view ?? { id: held.value.text }),
                        production: false,
                      }),
                    ],
                  ],
                  process.stderr,
                ),
                "stderr",
              ),
        ),
      );
    yield* Effect.addFinalizer(() => printHeld("Target"));

    return CommandTarget.of({
      announce: (rendered: RenderedTarget) =>
        Effect.gen(function* () {
          const hint = yield* Ref.get(localHint);
          const text =
            rendered.json.kind === "local" && Option.isSome(hint)
              ? `${rendered.text} · ${hint.value}`
              : rendered.text;
          const json = yield* encodeTargetJson(rendered.json).pipe(Effect.orDie);
          const outcome = yield* Ref.modify(
            state,
            (current): readonly ["repeat" | "first" | "additional", AnnouncedTargets] =>
              current.texts.includes(text)
                ? ["repeat", current]
                : [
                    Option.isNone(current.first) ? "first" : "additional",
                    {
                      texts: [...current.texts, text],
                      first: Option.isNone(current.first) ? Option.some(json) : current.first,
                    },
                  ],
          );
          if (outcome === "repeat") return;
          if (outcome === "first") {
            // Read at call time so a command that shadows the root cell receives the target.
            const context = yield* Effect.serviceOption(MachineErrorContext);
            if (Option.isSome(context)) {
              const recorded = yield* context.value.get;
              if (recorded.target === undefined) {
                yield* context.value.set({ target: json });
              }
            }
          }
          if (
            terminal() &&
            (yield* Ref.get(holding)) &&
            Option.isNone(yield* Ref.get(heldParent))
          ) {
            yield* Ref.set(heldParent, Option.some(rendered));
            return;
          }
          // A person at a terminal reads it as a context row; everyone else gets the established line.
          if (!terminal()) {
            yield* output.raw(`Target: ${text}\n`, "stderr");
            return;
          }
          const view = yield* withEnvironment(rendered);
          yield* output.raw(
            detailRows(
              [
                [
                  "Target",
                  targetRow(
                    view === undefined ? rendered : { ...rendered, view },
                    Option.getOrUndefined(hint),
                  ),
                ],
              ],
              process.stderr,
            ),
            "stderr",
          );
        }),
      holdAsParent: Ref.set(holding, true),
      announceSubject: (view: TargetView) =>
        terminal()
          ? output
              .raw(detailRows([["Target", viewRow(view)]], process.stderr), "stderr")
              .pipe(Effect.andThen(printHeld("Project")))
          : Effect.void,
      hintLocal: (hint: string) => Ref.set(localHint, Option.some(hint)),
      json: Ref.get(state).pipe(Effect.map((current) => current.first)),
      text: Ref.get(state).pipe(Effect.map((current) => Option.fromNullishOr(current.texts[0]))),
    });
  }),
);
