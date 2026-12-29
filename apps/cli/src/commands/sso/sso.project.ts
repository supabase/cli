import { ConfigProvider, Context, Effect, FileSystem, Option, Path } from "effect";

import { accessTokenForProfile } from "../../auth/command-credentials.layer.ts";
import { CommandProject } from "../../command-internal/command-project.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { DebugLogger } from "../../shared/output/debug-logger.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";

/** Share one lazy profile lookup between the mutation and executor-owned cache fill. */
export const registerSsoProject = Effect.fnUntraced(function* (
  ref: string,
  profile: Option.Option<{ readonly name: string; readonly apiUrl: string }>,
) {
  const project = yield* CommandProject;
  if (Option.isNone(profile)) {
    yield* project.register(ref);
    return undefined;
  }

  const token = yield* Effect.cached(accessTokenForProfile(profile.value.name));
  // Completion outlives the handler's API client. Retain only credential dependencies.
  const services = yield* Effect.context<Effect.Services<typeof token>>();
  const credentials = Context.pick(
    FileSystem.FileSystem,
    Path.Path,
    RuntimeInfo,
    CommandSettings,
    ConfigProvider.ConfigProvider,
    Output,
    DebugLogger,
  )(services);
  yield* project.register(ref, {
    apiUrl: profile.value.apiUrl,
    accessToken: token.pipe(
      Effect.provideContext(credentials),
      Effect.interruptible,
      Effect.orElseSucceed(() => Option.none()),
    ),
  });
  return { apiUrl: profile.value.apiUrl, token };
});
