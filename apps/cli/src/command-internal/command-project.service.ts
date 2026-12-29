import { Context, Effect, Layer, type Option, type Redacted, Ref } from "effect";

import { LinkedProjectCache } from "../telemetry/linked-project-cache.service.ts";

interface CacheOverrides {
  readonly apiUrl: string;
  /** None skips the lookup. Never send the default credentials to another host. */
  readonly accessToken: Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
}

/** Registers a project discovered inside a handler for cache completion. */
export class CommandProject extends Context.Service<
  CommandProject,
  {
    /** Last registration wins. Omit overrides to use the configured host and credentials. */
    readonly register: (ref: string, overrides?: CacheOverrides) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("supabase/CommandProject") {}

export const commandProjectLayer = Layer.effect(
  CommandProject,
  Effect.gen(function* () {
    const cache = yield* LinkedProjectCache;
    const pending = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    return {
      register: (ref, overrides) =>
        Ref.set(
          pending,
          overrides === undefined
            ? Effect.suspend(() => cache.cache(ref))
            : Effect.flatMap(overrides.accessToken, (token) =>
                cache.cache(ref, undefined, overrides.apiUrl, token),
              ),
        ),
      drain: Effect.flatten(Ref.getAndSet(pending, Effect.void)),
    };
  }),
).pipe(Layer.fresh);
