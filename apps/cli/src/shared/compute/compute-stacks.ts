import {
  readComputeStacks,
  type ComputeStack,
} from "./compute-stacks.macro.ts" with { type: "macro" };
import type { ComputeRuntime, ComputeTemplate } from "./compute-runtimes.ts";

const stacks = await readComputeStacks();

/**
 * The starter files `supabase compute new` writes, per runtime — the contents of
 * `./stacks/<runtime>/`, keyed by the name each is scaffolded as. Discovered by reading the
 * directory, as ordinary files rather than string literals, so a new runtime is just a new
 * directory. See `compute-stacks.macro.ts` for how this survives compilation.
 */
export const COMPUTE_STACKS: Record<ComputeRuntime, ComputeStack> = stacks.runtimes;

/**
 * The starter files of each named template, the contents of `./stacks/<template>/`. A template is
 * scaffolded in place of its runtime's starter, when a command asks for it by name.
 */
export const COMPUTE_TEMPLATE_STACKS: Record<ComputeTemplate, ComputeStack> = stacks.templates;
