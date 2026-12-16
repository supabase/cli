# 0036. CLI colour system

**Status**: proposed
**Date**: 2026-11-11

## Problem Statement

`apps/cli/src/command-internal/colors.ts` exports helpers named after terminal colours (`aqua`,
`yellow`, `gray`, …) and each command picks from them by taste, so one colour means different
things in different commands. Terminal themes also redefine the basic colours, so fixed choices
can become unreadable.

## Decision

The next look asks for a tone, not a colour. Tones come from the terminal UI theme
(`TerminalTheme` in `@supabase/ui-terminal`), and the chosen colour set decides how each one is
drawn. Text with tones is built with `apps/cli/src/ui/text.ts`:

| Tone        | Use for                                          | Default rendering |
| ----------- | ------------------------------------------------ | ----------------- |
| `accent`    | A complete command or flag to type next          | Cyan              |
| bold        | The primary outcome, or a name inside a sentence | Bold              |
| `info`      | Table headers                                    | Bold blue         |
| `muted`     | Optional metadata, such as secondary columns     | Gray              |
| `highlight` | Setting names in a diff                          | Magenta           |
| `success`   | A finished step or a healthy state               | Green             |
| `warning`   | Needs attention, did not stop the command        | Yellow            |
| `danger`    | A failure                                        | Red               |

Rules:

- Tones use the terminal's own 16 colours so they follow the user's theme. No background colours.
- Wording carries the meaning; output reads correctly with colour removed.
- IDs, refs, URLs, paths and data cells stay plain so they copy cleanly.
- `muted` is never used for consequences, choices or recovery steps.
- Colour reaches only terminals: it is off when piped, in CI, and under `NO_COLOR`.
- On a terminal, tables are borderless with an `info` header row. Piped tables keep the established
  `|`-separated format so scripts keep working.

Output in the current look keeps the raw helpers in `colors.ts` unchanged.

## Consequences

- One place to change how a tone looks, and the same kind of output looks the same everywhere.
- The two looks colour text in two ways until the current look is retired.
- Terminal and piped tables differ; scripts should use `-o json`.

## Alternatives Considered

1. **Keep raw colour helpers**: drift continues.
2. **Fixed RGB for every role**: matches brand colours but ignores the user's theme.
3. **Colour IDs**: easier to spot, but harder to copy and confusable with status colours.

## Related Decisions

- ADR 0001: CLI DX Architecture: The 7 Pillars
