import {
  markSupabaseApiInputErrorAsUserInput,
  operationDefinitions,
  SupabaseApiInputError,
  type ApiClient,
} from "@supabase/api/effect";
import { Effect } from "effect";
import * as HttpClientError from "effect/http/HttpClientError";
import { requireHostedMutationConsent } from "../../command-internal/hosted-consent/hosted-consent.ts";
import {
  DeleteFunctionNetworkError,
  DeleteFunctionUnexpectedStatusError,
  FunctionNotFoundError,
  InvalidFunctionSlugError,
} from "./delete.errors.ts";
import { invalidFunctionSlugDetail, validateFunctionSlugMessage } from "./functions.shared.ts";

export interface DeleteFunctionOptions {
  readonly slug: string;
}

export function validateDeleteSlug(slug: string): Effect.Effect<void, InvalidFunctionSlugError> {
  if (validateFunctionSlugMessage(slug) === undefined) {
    return Effect.void;
  }

  return Effect.fail(new InvalidFunctionSlugError({ message: invalidFunctionSlugDetail }));
}

export const deleteFunction = Effect.fn("functions.delete")(function* (
  flags: DeleteFunctionOptions,
  projectRef: string,
  api: ApiClient,
) {
  yield* requireHostedMutationConsent({ action: `Delete Function ${flags.slug}` });

  const response = yield* api
    .executeRaw(operationDefinitions.v1DeleteAFunction, {
      ref: projectRef,
      function_slug: flags.slug,
    })
    .pipe(
      Effect.mapError((error) => {
        if (error instanceof SupabaseApiInputError) {
          // This operation's complete input is the resolved ref and the
          // prevalidated slug, so a schema rejection is user-derived.
          return markSupabaseApiInputErrorAsUserInput(error);
        }
        if (HttpClientError.isHttpClientError(error)) {
          const description = error.reason.description ?? error.reason._tag;
          return new DeleteFunctionNetworkError({
            message: `failed to delete function: ${description}`,
          });
        }
        return new DeleteFunctionNetworkError({
          message: `failed to delete function: ${String(error)}`,
        });
      }),
    );

  switch (response.status) {
    case 200:
      break;
    case 404:
      return yield* new FunctionNotFoundError({
        message: `Function ${flags.slug} does not exist on the Supabase project: nothing to delete`,
      });
    default: {
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* new DeleteFunctionUnexpectedStatusError({
        status: response.status,
        message: `unexpected delete function status ${response.status}: ${body}`,
      });
    }
  }

  return {
    function_slug: flags.slug,
    project_ref: projectRef,
    message: "Deleted Edge Function.",
  } as const;
});
