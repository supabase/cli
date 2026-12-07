import { describe, expect, it } from "@effect/vitest";

import { renderCliConfigTemplate } from "../../shared/init/project-init.templates.ts";
import { sparkOptInConfig } from "./spark-opt-in.ts";

describe("sparkOptInConfig", () => {
  it.each([false, true])(
    "opts the config init writes into Spark with Studio off (experimental stack: %s)",
    (experimentalStack) => {
      const optedIn = sparkOptInConfig(renderCliConfigTemplate("demo", false, experimentalStack));

      expect(optedIn).toMatch(/^\[studio\]\nenabled = false$/mu);
      expect(optedIn).not.toMatch(/^\[studio\]\nenabled = true$/mu);
      expect(optedIn?.endsWith("\n[experimental.spark]\nenabled = true\n")).toBe(true);
    },
  );
});
