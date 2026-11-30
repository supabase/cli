import { Effect, Option } from "effect";

import {
  formatLinkedStateBlock,
  linkedStateJsonField,
  resolveLinkedState,
} from "../../command-internal/linked-state.ts";
import { MachineErrorContext } from "../../shared/output/machine-error-context.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import type { StackStatusFlags } from "../experimental/stack/status/status.command.ts";
import {
  stackStatus,
  validateStackStatusFlags,
} from "../experimental/stack/status/status.handler.ts";

/** Stack-mode `status`: surfaces the linked project, then runs the stack status handler. */
export const stackModeStatus = Effect.fn("status.stack")(function* (flags: StackStatusFlags) {
  const telemetryState = yield* TelemetryState;
  const linkedProject = yield* Effect.gen(function* () {
    yield* validateStackStatusFlags(flags);
    if (flags.env) return undefined;

    const output = yield* Output;
    const linkedState = yield* resolveLinkedState();
    if (output.format === "text") {
      yield* output.raw(formatLinkedStateBlock(linkedState));
      return undefined;
    }
    const linkedProject = linkedStateJsonField(linkedState);
    const machineErrorContext = yield* Effect.serviceOption(MachineErrorContext);
    if (Option.isSome(machineErrorContext)) {
      yield* machineErrorContext.value.set({ linked_project: linkedProject });
    }
    return linkedProject;
  }).pipe(Effect.ensuring(telemetryState.flush));
  return yield* stackStatus(flags, linkedProject);
});
