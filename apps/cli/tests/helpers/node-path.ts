import { delimiter } from "node:path";

/** `bun --bun` puts a `node` that runs Bun first on `PATH`; drop it so a spawned `node` is the real Node. */
export const withoutBunNodeShim = (path: string): string =>
  path
    .split(delimiter)
    .filter((entry) => !entry.includes("bun-node"))
    .join(delimiter);
