import {
  decodeMergedCliConfig,
  mergeParsedCliConfig,
  parseCliConfigDocumentFile,
} from "@supabase/config/internal";
import { Effect } from "effect";

import { collectEnvReferences } from "./cli-config-document.ts";
import { CliConfigLoadError } from "../shared/config/cli-config-load.errors.ts";

export const loadLiteralCliConfig = Effect.fn("CliConfig.loadLiteral")(function* (workdir: string) {
  const parsed = yield* parseCliConfigDocumentFile(workdir, { search: false });
  if (parsed === null) {
    return yield* new CliConfigLoadError({
      message: "A Supabase configuration file is required.",
    });
  }
  const references = new Set<string>();
  collectEnvReferences(parsed.rawDocument, references);
  if (references.size > 0) {
    return yield* new CliConfigLoadError({
      message: "Configuration must use literal values instead of env() references.",
    });
  }
  const merged = yield* mergeParsedCliConfig(parsed, { selectRemote: () => undefined });
  return yield* decodeMergedCliConfig(merged, { envValues: {}, cliCompat: true });
});
