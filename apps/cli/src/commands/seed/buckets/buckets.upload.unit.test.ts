import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";

import { bucketObjectKey } from "./buckets.upload.ts";

const path = Effect.runSync(Effect.provide(Path.Path, Platform.pathLayer));
const posixPath = Effect.runSync(Effect.provide(Path.Path, Platform.posixPathLayer));
const win32Path = Effect.runSync(Effect.provide(Path.Path, Platform.win32PathLayer));

describe("bucketObjectKey", () => {
  it("maps a single-file objects_path to its basename", () => {
    expect(bucketObjectKey({ path, posixPath }, "assets/file.pdf", "assets/file.pdf")).toBe(
      "file.pdf",
    );
  });

  it("normalises win32 separators in the remote key", () => {
    expect(
      bucketObjectKey({ path: win32Path, posixPath }, "C:\\assets", "C:\\assets\\sub\\b.txt"),
    ).toBe("sub/b.txt");
  });

  it("maps a direct child to its name", () => {
    expect(bucketObjectKey({ path, posixPath }, "assets", "assets/a.txt")).toBe("a.txt");
  });

  it("maps a nested file to its relative posix path", () => {
    expect(bucketObjectKey({ path, posixPath }, "assets", "assets/sub/dir/b.txt")).toBe(
      "sub/dir/b.txt",
    );
  });

  it("normalises a leading ./ in objects_path", () => {
    expect(bucketObjectKey({ path, posixPath }, "./assets", "assets/a.txt")).toBe("a.txt");
  });
});
