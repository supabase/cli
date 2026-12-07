export type SparkSurface = "off" | "inplace" | "ns-full" | "ns-partial" | "ns-proxy" | "flag";

/** The surface this build exposes; each eval arm's build changes only this line. */
export const SPARK_SURFACE: SparkSurface = "ns-partial";
