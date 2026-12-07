import { offStrategy } from "../off.ts";
import type { SurfaceStrategy } from "../strategy.ts";

// TODO: the inplace surface; until then the build behaves as `off`.
export const inplaceStrategy: SurfaceStrategy = offStrategy;
