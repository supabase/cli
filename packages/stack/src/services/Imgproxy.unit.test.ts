import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSpec, type Creation } from "./Imgproxy.ts";
import { selection } from "../../tests/pins.ts";

const creation: Creation = { service: "imgproxy", pin: selection.imgproxy, config: {} };

it.effect("disables the conditional headers that imgproxy v4 turns on by default", () =>
  Effect.gen(function* () {
    const env = yield* makeSpec().env(creation, new Map(), true);
    expect(env).toMatchObject({
      IMGPROXY_USE_ETAG: "false",
      IMGPROXY_USE_LAST_MODIFIED: "false",
    });
  }),
);
