import { Context, Effect, Layer, Ref } from "effect";

import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";

/** Registers a project discovered inside a handler for cache completion. */
export class CommandProject extends Context.Service<
  CommandProject,
  {
    readonly register: (ref: string) => Effect.Effect<void>;
    readonly take: Effect.Effect<string | undefined>;
    readonly cache: LinkedProjectCache["Service"]["cache"];
  }
>()("supabase/CommandProject") {}

export const commandProjectLayer = Layer.effect(
  CommandProject,
  Effect.gen(function* () {
    const cache = yield* LinkedProjectCache;
    const registered = yield* Ref.make<string | undefined>(undefined);
    return {
      register: (ref) => Ref.set(registered, ref),
      take: Ref.getAndSet(registered, undefined),
      cache: cache.cache,
    };
  }),
).pipe(Layer.fresh);
