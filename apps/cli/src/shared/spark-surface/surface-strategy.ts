import { offStrategy } from "./off.ts";
import type { SurfaceStrategy } from "./strategy.ts";
import { SPARK_SURFACE, type SparkSurface } from "./surface.ts";
import { flagStrategy } from "./surfaces/flag.ts";
import { inplaceStrategy } from "./surfaces/inplace.ts";
import { namespaceStrategy } from "./surfaces/namespace.ts";

export const strategyFor = (surface: SparkSurface): SurfaceStrategy => {
  switch (surface) {
    case "off":
      return offStrategy;
    case "inplace":
      return inplaceStrategy;
    case "ns-full":
      return namespaceStrategy({ agnostic: "subtree", rootCommand: "redirect" });
    case "ns-partial":
      return namespaceStrategy({ agnostic: "root", rootCommand: "redirect" });
    case "ns-proxy":
      return namespaceStrategy({ agnostic: "subtree", rootCommand: "proxy" });
    case "flag":
      return flagStrategy;
  }
};

/** The strategy of this build's `SPARK_SURFACE`. */
export const surfaceStrategy: SurfaceStrategy = strategyFor(SPARK_SURFACE);
