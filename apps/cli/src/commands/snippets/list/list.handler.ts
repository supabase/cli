import { operationDefinitions } from "@supabase/api/effect";
import { Effect, Option, Schema } from "effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import {
  SnippetsEnvNotSupportedError,
  SnippetsListNetworkError,
  SnippetsListUnexpectedStatusError,
} from "../snippets.errors.ts";
import { encodeListToml, snippetResult } from "../snippets.delivery.ts";
import type { SnippetsListFlags } from "./list.command.ts";

const decodeSnippetsList = Schema.decodeUnknownEffect(
  operationDefinitions.v1ListAllSnippets.outputSchema,
);
const mapListError = mapHttpError({
  networkError: SnippetsListNetworkError,
  statusError: SnippetsListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list snippets: ${cause}`,
  statusMessage: (status, body) => `unexpected list snippets status ${status}: ${body}`,
});

export const snippetsList = Effect.fn("snippets.list")(function* (flags: SnippetsListFlags) {
  const ref = yield* resolveProjectTarget(flags);
  yield* CommandProject.use((project) => project.register(ref));
  const flag = Option.getOrUndefined(yield* OutputFlag);
  if (flag === "env") {
    return yield* new SnippetsEnvNotSupportedError({
      message: "--output env flag is not supported",
    });
  }
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const { raw, parsed } = yield* ux.task(
    "Fetching snippets...",
    Effect.gen(function* () {
      const response = yield* api
        .executeRaw(operationDefinitions.v1ListAllSnippets, { project_ref: ref })
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.catch(mapListError));
      const raw = yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new SnippetsListNetworkError({
              message: `failed to list snippets: ${String(cause)}`,
              decode: true,
            }),
        ),
      );
      const parsed = yield* decodeSnippetsList(raw).pipe(Effect.catch(mapListError));
      return { raw, parsed };
    }),
  );
  // The synchronous v3 hook can't raise a typed TOML error. Encode after clearing progress.
  const toml = flag === "toml" ? yield* encodeListToml(raw) : undefined;
  return {
    output: snippetResult(raw),
    hookData: { raw, parsed, toml },
  };
});
