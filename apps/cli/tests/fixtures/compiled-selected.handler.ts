import { Effect } from "effect";
import { evaluations } from "./compiled-handler-evaluations.ts";

evaluations.push("selected");

export const selected = (value: string) => Effect.succeed(`selected ${value}`);
