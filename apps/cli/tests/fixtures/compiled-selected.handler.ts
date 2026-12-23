import { Effect } from "effect";
import { evaluations } from "./compiled-handler-evaluations.ts";

declare const SUPABASE_CLI_VERSION: string | undefined;
if (typeof SUPABASE_CLI_VERSION === "undefined")
  throw new Error("The build host evaluated the selected handler");

evaluations.push("selected");

export const selected = (value: string) => Effect.succeed(`selected ${value}`);
