import { Effect } from "effect";

import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import {
  AUTHENTICATION_FAILED_STATUS_MESSAGE,
  mapHttpError,
} from "../../command-internal/http-errors.ts";
import { Output } from "../../shared/output/output.service.ts";
import { WhoamiNetworkError, WhoamiUnexpectedStatusError } from "./whoami.errors.ts";
import type { WhoamiFlags } from "./whoami.command.ts";

const mapProfileError = mapHttpError({
  networkError: WhoamiNetworkError,
  statusError: WhoamiUnexpectedStatusError,
  networkMessage: (cause) => `failed to fetch user profile: ${cause}`,
  statusMessage: (status, body) =>
    status === 401
      ? AUTHENTICATION_FAILED_STATUS_MESSAGE
      : `unexpected get profile status ${status}: ${body}`,
});

export const whoami = Effect.fn("whoami")(function* (_flags: WhoamiFlags) {
  const output = yield* Output;
  const api = yield* CommandPlatformApi;

  const fetching =
    output.format === "text" ? yield* output.task("Fetching user profile...") : undefined;
  const profile = yield* api.v1.getProfile().pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapProfileError),
  );
  yield* fetching?.clear ?? Effect.void;

  return {
    output: { id: profile.gotrue_id, email: profile.primary_email, username: profile.username },
    profile,
  };
});
