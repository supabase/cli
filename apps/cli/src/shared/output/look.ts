/**
 * The terminal look a run uses: `current` keeps the established output, `next` opts in to the
 * redesigned layout that becomes the default in v4. Machine formats and piped output are the same
 * in both.
 */
export const LOOKS = ["current", "next"] as const;

export type Look = (typeof LOOKS)[number];

/** The same output written for each look; output helpers pick one. */
export interface ByLook<A> {
  readonly current: A;
  readonly next: A;
}

// Resolved once per run in `cli/root.ts`, before any output is written.
let active: Look = "current";

/** Sets the look for this run. */
export function setLook(look: Look): void {
  active = look;
}

/** The look chosen for this run. */
export function activeLook(): Look {
  return active;
}

/** True when the next look is on and a person reads `stream` on a terminal. */
export function nextLookOn(stream: { readonly isTTY?: boolean | undefined }): boolean {
  return active === "next" && stream.isTTY === true;
}

/** Picks the `next` value when the next look is on for `stream`, otherwise the `current` one. */
export function byLook<A>(
  values: ByLook<A>,
  stream: { readonly isTTY?: boolean | undefined } = process.stderr,
): A {
  return nextLookOn(stream) ? values.next : values.current;
}
