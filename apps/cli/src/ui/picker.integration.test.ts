import { describe, expect, it } from "@effect/vitest";
import { TerminalTest } from "@supabase/ui-terminal/testing";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { pick } from "./picker.ts";

const projects = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    value: `ref-${index + 1}`,
    label: `project-${index + 1}`,
  }));

const props = {
  message: "Which project?",
  options: projects(3),
  searchable: true,
  maxItems: 10,
  glyphs: { prompt: "?", pointer: "▸" },
};

const showing = (text: string) => (rows: ReadonlyArray<string>) =>
  rows.some((row) => row.includes(text));

describe("ui picker", () => {
  it.effect("filters the list as the person types and resolves with the chosen value", () =>
    TerminalTest.withTestTerminal({ columns: 60, rows: 12 }, (t) =>
      Effect.gen(function* () {
        const fiber = yield* TerminalTest.startOn(t, pick(props));
        yield* t.untilScreen(showing("▸ project-1"));

        yield* t.type("3");
        const filtered = yield* t.untilScreen(showing("▸ project-3"));
        expect(filtered.some((row) => row.includes("project-1"))).toBe(false);
        yield* t.type("\r");

        expect(yield* Fiber.join(fiber)).toBe("ref-3");
        expect((yield* t.scrollback)[0]).toBe("? Which project? project-3");
      }),
    ),
  );

  it.effect("resolves with nothing when the person presses Escape", () =>
    TerminalTest.withTestTerminal({ columns: 60, rows: 12 }, (t) =>
      Effect.gen(function* () {
        const fiber = yield* TerminalTest.startOn(t, pick(props));
        yield* t.untilScreen(showing("▸ project-1"));
        yield* t.type("\u001b");
        // A lone ESC is held until the escape timeout, in case a key sequence follows.
        yield* TestClock.adjust("50 millis");

        expect(yield* Fiber.join(fiber)).toBeUndefined();
        expect((yield* t.scrollback)[0]).toBe("? Which project? cancelled");
      }),
    ),
  );

  it.effect("scrolls a long list and counts the rows outside it", () =>
    TerminalTest.withTestTerminal({ columns: 60, rows: 12 }, (t) =>
      Effect.gen(function* () {
        const fiber = yield* TerminalTest.startOn(
          t,
          pick({ ...props, options: projects(8), maxItems: 3 }),
        );
        yield* t.untilScreen(showing("↓ 5 more"));

        yield* t.type("\u001b[B\u001b[B\u001b[B");
        const scrolled = yield* t.untilScreen(showing("▸ project-4"));
        expect(scrolled.some((row) => row.includes("↑ 2 more"))).toBe(true);
        yield* t.type("\r");

        expect(yield* Fiber.join(fiber)).toBe("ref-4");
      }),
    ),
  );
});
