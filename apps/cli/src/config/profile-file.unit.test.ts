import { describe, expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";

import * as Platform from "../shared/runtime/platform.ts";
import { profileValueToSave } from "./profile-file.ts";

describe("profileValueToSave", () => {
  it.effect("keeps a built-in name as given", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(profileValueToSave(path, "/work", "supabase-staging", true)).toBe("supabase-staging");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("joins a relative path to the working directory without collapsing ..", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      if (path.sep !== "/") return;
      expect(profileValueToSave(path, "/work", "../profiles/dev.yaml", false)).toBe(
        "/work/../profiles/dev.yaml",
      );
      expect(profileValueToSave(path, "/work", "/abs/dev.yaml", false)).toBe("/abs/dev.yaml");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("fully qualifies Windows drive-relative and drive-rooted paths", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(profileValueToSave(path, "C:\\work", "C:profiles\\dev.yaml", false)).toBe(
        "C:\\work\\profiles\\dev.yaml",
      );
      expect(profileValueToSave(path, "C:\\work", "\\profiles\\dev.yaml", false)).toBe(
        "C:\\profiles\\dev.yaml",
      );
      expect(profileValueToSave(path, "C:\\work", "D:\\profiles\\dev.yaml", false)).toBe(
        "D:\\profiles\\dev.yaml",
      );
      expect(profileValueToSave(path, "C:\\work", "\\\\server\\share\\dev.yaml", false)).toBe(
        "\\\\server\\share\\dev.yaml",
      );
      expect(profileValueToSave(path, "C:\\work", "profiles\\dev.yaml", false)).toBe(
        "C:\\work\\profiles\\dev.yaml",
      );
    }).pipe(Effect.provide(Platform.win32PathLayer)),
  );
});
