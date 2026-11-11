# 0035. CLI colour system

**Status**: proposed
**Date**: 2026-11-11

## Problem Statement

`apps/cli/src/command-internal/colors.ts` exports helpers named after terminal colours (`aqua`,
`yellow`, `gray`, …) and each command picks from them by taste, so one colour means different
things in different commands. Terminal themes also redefine the basic colours, so fixed choices
can become unreadable.

## Decision

Code asks for a role, not a colour:

| Role       | Use for                                          | Rendering |
| ---------- | ------------------------------------------------ | --------- |
| `command`  | A complete command or flag to type next          | Cyan      |
| `emphasis` | The primary outcome, or a name inside a sentence | Bold      |
| `heading`  | Table headers and help headings                  | Bold blue |
| `muted`    | Optional metadata, such as secondary columns     | Gray      |
| `property` | Setting names in a diff                          | Magenta   |
| `success`  | A finished step or a healthy state               | Green     |
| `warning`  | Needs attention, did not stop the command        | Yellow    |
| `error`    | A failure                                        | Red       |

Rules:

- Roles use the terminal's own 16 colours so they follow the user's theme. No background colours.
- Wording carries the meaning; output reads correctly with colour removed.
- IDs, refs, URLs, paths and data cells stay plain so they copy cleanly.
- `muted` is never used for consequences, choices or recovery steps.
- Colour reaches only terminals: it is off when piped, in CI, and under `NO_COLOR`.
- On a terminal, tables are borderless with a `heading` row. Piped tables keep the established
  `|`-separated format so scripts keep working.

New and changed code imports roles; the raw helpers go once existing call sites move.

## Consequences

- One place to change how a role looks, and the same kind of output looks the same everywhere.
- Until migration finishes there are two ways to colour text.
- Terminal and piped tables differ; scripts should use `-o json`.

## Alternatives Considered

1. **Keep raw colour helpers**: drift continues.
2. **Fixed RGB for every role**: matches brand colours but ignores the user's theme.
3. **Colour IDs**: easier to spot, but harder to copy and confusable with status colours.

## Related Decisions

- ADR 0001: CLI DX Architecture: The 7 Pillars
