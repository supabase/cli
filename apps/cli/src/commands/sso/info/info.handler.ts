import { Effect, Option } from "effect";

import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import {
  encodeEnv,
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../../command-internal/output.encoders.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { buildInfoPayload, renderInfoMarkdown } from "../sso.format.ts";
import type { SsoInfoFlags } from "./info.command.ts";

export const ssoInfo = Effect.fn("sso.info")(function* (flags: SsoInfoFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const linkedProjectCache = yield* LinkedProjectCache;
  const telemetryState = yield* TelemetryState;
  const { projectHost } = yield* CommandSettings;

  yield* Effect.gen(function* () {
    const ref = yield* resolveProjectTarget(flags);

    yield* Effect.gen(function* () {
      const payload = buildInfoPayload(ref, projectHost);
      const outputFlagFormat = Option.getOrUndefined(outputFlag);

      if (outputFlagFormat === "env") {
        yield* output.raw(encodeEnv(payload) + "\n");
        return;
      }
      if (outputFlagFormat === "json") {
        yield* output.raw(encodeSortedJson(payload));
        return;
      }
      if (outputFlagFormat === "yaml") {
        yield* output.raw(encodeYaml(payload));
        return;
      }
      if (outputFlagFormat === "toml") {
        yield* output.raw(encodeToml(payload) + "\n");
        return;
      }

      if (output.format === "json" || output.format === "stream-json") {
        yield* output.success("", { ...payload });
        return;
      }

      yield* output.raw(renderInfoMarkdown(ref, projectHost));
    }).pipe(Effect.ensuring(linkedProjectCache.cache(ref)));
  }).pipe(Effect.ensuring(telemetryState.flush));
});
