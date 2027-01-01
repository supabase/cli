import { Effect } from "effect";
import { evaluations } from "./compiled-handler-evaluations.ts";

evaluations.push("unselected");

export const unselected = (value: string) => Effect.succeed(`unselected ${value}`);
