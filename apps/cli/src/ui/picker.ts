import { UiSchema } from "@effect/ui";
import { Effect, Schema } from "effect";

import {
  Terminal,
  TerminalCommand,
  TerminalHost,
  TerminalSubscription,
} from "@supabase/ui-terminal";

const PickerOption = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
});

/** Props of `Picker`; `searchable` lets typing filter the list, and `glyphs` are the chosen set's. */
const PickerProps = Schema.Struct({
  message: Schema.String,
  options: Schema.Array(PickerOption),
  searchable: Schema.Boolean,
  maxItems: Schema.Finite,
  glyphs: Schema.Struct({ prompt: Schema.String, pointer: Schema.String }),
});
type PickerProps = typeof PickerProps.Type;

const PickerModel = Schema.Struct({
  query: Schema.String,
  cursor: Schema.Finite,
  start: Schema.Finite,
  outcome: Schema.Literals(["open", "chosen", "cancelled"]),
  chosen: Schema.NullOr(Schema.String),
});

const PickerMessage = UiSchema.TaggedEnum({
  Typed: { text: Schema.String },
  Erased: {},
  Moved: { by: Schema.Finite },
  Chose: {},
  Cancelled: {},
});

/**
 * Moves a list window only when the cursor reaches the row next to an edge, so the cursor travels
 * freely through the visible rows and the list scrolls one row at a time beyond them.
 */
function scrollWindow(start: number, cursor: number, total: number, size: number): number {
  if (total <= size) return 0;
  const lead = size > 2 ? 1 : 0;
  let next = start;
  if (cursor < next + lead) next = cursor - lead;
  if (cursor > next + size - 1 - lead) next = cursor - size + 1 + lead;
  return Math.min(Math.max(next, 0), total - size);
}

/** The options whose label, detail, hint or value contain the query, ignoring case. */
const matching = (props: PickerProps, query: string): ReadonlyArray<typeof PickerOption.Type> => {
  const needle = query.toLowerCase();
  return props.options.filter((option) =>
    [option.label, option.detail ?? "", option.hint ?? "", option.value].some((field) =>
      field.toLowerCase().includes(needle),
    ),
  );
};

const searched = (query: string) => ({
  query,
  cursor: 0,
  start: 0,
});

/** A list chosen from with the arrow keys and Enter; typing filters it when `searchable`. */
const Picker = Terminal.component({
  name: "Picker",
  props: PickerProps,
  model: PickerModel,
  message: PickerMessage,
}).make({
  init: () => ({ query: "", cursor: 0, start: 0, outcome: "open" as const, chosen: null }),
  update: {
    Typed: ($, { text }) => $.evolve(searched(`${$.model.query}${text}`)),
    Erased: ($) => $.evolve(searched($.model.query.slice(0, -1))),
    Moved: ($, { by }) => {
      const total = matching($.props, $.model.query).length;
      if (total === 0) return $.model;
      const cursor = ((($.model.cursor + by) % total) + total) % total;
      const size = Math.min($.props.maxItems, total);
      return $.evolve({ cursor, start: scrollWindow($.model.start, cursor, total, size) });
    },
    Chose: ($) => {
      const chosen = matching($.props, $.model.query)[$.model.cursor];
      return chosen === undefined
        ? $.model
        : $.evolve({ outcome: "chosen", chosen: chosen.value }).run(TerminalCommand.finish());
    },
    Cancelled: ($) => $.evolve({ outcome: "cancelled" }).run(TerminalCommand.finish()),
  },
  subscriptions: ({ model, props }) => [
    model.outcome === "open" &&
      TerminalSubscription.onKeyPress((key) => {
        if (key.ctrl || key.meta || key.option) return undefined;
        switch (key.key) {
          case "up":
            return PickerMessage.Moved({ by: -1 });
          case "down":
            return PickerMessage.Moved({ by: 1 });
          case "return":
            return PickerMessage.Chose();
          case "escape":
            return PickerMessage.Cancelled();
          case "backspace":
            return props.searchable ? PickerMessage.Erased() : undefined;
        }
        return props.searchable && key.sequence.length === 1 && key.sequence >= " "
          ? PickerMessage.Typed({ text: key.sequence })
          : undefined;
      }),
  ],
  view: (h, model) => {
    const { message, glyphs, searchable, maxItems } = h.props;
    const question = (...answer: ReadonlyArray<ReturnType<typeof h.text.children>>) =>
      h.box
        .style({ flexDirection: "row", gap: 1 })
        .children(
          h.text.style({ tone: "muted", width: 1 }).children(glyphs.prompt),
          h.text.style({ flexShrink: 1 }).children(message),
          ...answer,
        );
    if (model.outcome !== "open") {
      const chosen = h.props.options.find((option) => option.value === model.chosen);
      return model.outcome === "chosen"
        ? question(h.text.style({ tone: "accent" }).children(chosen?.label ?? ""))
        : question(h.text.style({ tone: "muted" }).children("cancelled"));
    }
    const options = matching(h.props, model.query);
    const size = Math.min(maxItems, options.length);
    const visible = options.slice(model.start, model.start + size);
    const labelWidth = Math.max(0, ...visible.map((option) => option.label.length));
    const below = options.length - model.start - size;
    const note = (text: string) =>
      h.box.style({ paddingLeft: 2 }).children(h.text.style({ tone: "muted" }).children(text));
    return h.box.style({ flexDirection: "column" }).children(
      searchable
        ? question(
            model.query === ""
              ? h.text.style({ tone: "muted" }).children("type to search")
              : h.text.style({ tone: "accent" }).children(model.query),
          )
        : question(),
      options.length === 0 ? note("No matches") : null,
      model.start > 0 ? note(`↑ ${model.start} more`) : null,
      visible.map((option, offset) => {
        const focused = model.start + offset === model.cursor;
        return h.box.style({ flexDirection: "row", gap: 1 }).children(
          h.text.style({ tone: "accent", width: 1 }).children(focused ? glyphs.pointer : " "),
          h.text
            .style({
              ...(focused ? { tone: "accent" as const } : {}),
              ...(option.detail === undefined ? {} : { width: labelWidth }),
              flexShrink: 0,
            })
            .children(option.label),
          option.detail === undefined
            ? null
            : h.text.style({ tone: "muted", flexShrink: 1 }).children(` ${option.detail}`),
          focused && option.hint !== undefined
            ? h.text.style({ tone: "muted", flexShrink: 1 }).children(` ${option.hint}`)
            : null,
        );
      }),
      below > 0 ? note(`↓ ${below} more`) : null,
      note(
        searchable
          ? "↑/↓ to move · Enter to choose · type to search"
          : "↑/↓ to move · Enter to choose",
      ),
    );
  },
});

/** Shows `Picker` inline below the prompt and resolves with the chosen value, or `undefined` when cancelled. */
export const pick = Effect.fn("Ui.pick")(function* (props: PickerProps) {
  const final = yield* TerminalHost.run(Picker, props);
  return final?.outcome === "chosen" && final.chosen !== null ? final.chosen : undefined;
});
