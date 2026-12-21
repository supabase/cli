import type { ComputeRuntime } from "./compute-runtimes.ts";
import { computeStacks } from "./compute-stacks.generated.ts";

/** The files a scaffolded compute is made of, keyed by the name each is written as. */
type ComputeStack = Readonly<Record<string, string>>;

/**
 * The starter files `supabase compute new` writes, per runtime — the contents of
 * `./stacks/<runtime>/`, keyed by the name each is scaffolded as. Generated into
 * `compute-stacks.generated.ts` by `scripts/generate-embedded-content.ts`, so a new runtime is a
 * new directory plus a `COMPUTE_RUNTIMES` entry.
 */
export const COMPUTE_STACKS: Record<ComputeRuntime, ComputeStack> = computeStacks;
