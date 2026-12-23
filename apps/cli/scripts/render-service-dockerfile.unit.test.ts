import { expect, test } from "vitest";

import {
  TS_DOCKERFILE_PATH,
  TS_DOCKERFILE_TEMPLATE_PATH,
  renderDockerfile,
} from "./render-service-dockerfile.ts";

/* Decoded as UTF-8 with a leading byte order mark kept (`.text()` would drop it). */
const readUtf8 = (path: string) =>
  Bun.file(path)
    .bytes()
    .then((bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));

test("the committed Dockerfile is its template rendered with the catalog's tags", async () => {
  const template = await readUtf8(TS_DOCKERFILE_TEMPLATE_PATH);
  expect(await readUtf8(TS_DOCKERFILE_PATH)).toBe(renderDockerfile(template));
});
