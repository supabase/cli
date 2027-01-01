import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  readSeedTargetFlags,
  type TargetFlagValues,
} from "../../../command-internal/target/target-flags.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { storagePermissions } from "../../../command-internal/storage-permissions.ts";
import { storageGatewayRuntimeLayer } from "../../../command-internal/storage-runtime.layer.ts";
import { seedBuckets } from "./buckets.handler.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

export type BucketsFlags = TargetFlagValues;

const names = Schema.Array(Schema.String);
export const bucketsDelivery = {
  config: {},
  output: Schema.Struct({
    buckets_created: names,
    buckets_updated: names,
    buckets_skipped: names,
    vector_created: names,
    vector_pruned: names,
    vector_skipped: Schema.Boolean,
    objects_uploaded: names,
    analytics_created: names,
    analytics_pruned: names,
    message: Schema.String,
  }),
  handler: () => Effect.flatMap(readSeedTargetFlags(), seedBuckets),
};

export const bucketsCommand = Command.make("buckets").pipe(
  withSearchHints({
    intents: [
      "create storage buckets from my config file",
      "set up file storage buckets declared in config",
      "populate storage buckets defined in config.toml",
    ],
    keywords: ["storage", "bucket"],
  }),
  withSidebar({ title: "Seed storage buckets from config file" }),
  Command.withDescription("Seed buckets declared in storage.buckets."),
  Command.withShortDescription("Seed buckets declared in storage.buckets"),
  withPermissions(storagePermissions([])),
  withManagedHandler({
    ...bucketsDelivery,
    runtime: {
      required: Layer.empty,
      completion: commandProjectLayer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(storageGatewayRuntimeLayer(["seed", "buckets"]), stdinLayer),
        ),
      ),
    },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags({}),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
);
