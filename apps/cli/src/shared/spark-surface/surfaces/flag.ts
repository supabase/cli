import { offStrategy } from "../off.ts";
import type { SurfaceStrategy } from "../strategy.ts";

// TODO: the flag surface; until then the build behaves as `off`.
export const flagStrategy: SurfaceStrategy = offStrategy;
