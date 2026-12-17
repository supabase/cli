import { Context, Option } from "effect";
import { Command } from "effect/cli";

class ApiOperationAnnotation extends Context.Service<ApiOperationAnnotation, string>()(
  "supabase/ApiOperationAnnotation",
) {}

/** Marks a command as the generated wrapper of one Management API operation. */
export const withApiOperation = (operationId: string) =>
  Command.annotate(ApiOperationAnnotation, operationId);

/** Reads the operation id from a command's annotations. Hand-written commands carry none. */
export const readApiOperation = (annotations: Context.Context<never>): Option.Option<string> =>
  Context.getOption(annotations, ApiOperationAnnotation);
