import { Effect } from "effect";
import type { ByteStreamAdapter } from "../../../command-internal/command-executor.ts";

export const dbDumpByteStream: ByteStreamAdapter = ({ format, deliver }) => {
  switch (format) {
    // Machine modes keep the same unframed payload as text mode.
    case "text":
    case "json":
    case "stream-json":
      return Effect.succeed({ write: deliver });
  }
};
