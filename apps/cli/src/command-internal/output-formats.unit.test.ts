import { describe, expect, it } from "@effect/vitest";
import { stackCommand } from "../commands/experimental/stack/stack.command.ts";
import {
  QUERY_OUTPUT_FORMATS,
  RESOURCE_OUTPUT_FORMATS,
  acceptedOutputFormats,
  invalidOutputFormatMessage,
  outputFormatEnumMessage,
  unsupportedOutputFlagMessage,
} from "./output-formats.ts";

describe("output-formats", () => {
  it("joins the allowed set with the ` | ` bracket format", () => {
    expect(outputFormatEnumMessage(RESOURCE_OUTPUT_FORMATS)).toBe(
      "must be one of [ env | pretty | json | toml | yaml ]",
    );
    expect(outputFormatEnumMessage(QUERY_OUTPUT_FORMATS)).toBe(
      "must be one of [ json | table | csv ]",
    );
  });

  it("formats the rejection message with the shorthand-prefixed flag name", () => {
    expect(invalidOutputFormatMessage("table", RESOURCE_OUTPUT_FORMATS)).toBe(
      'invalid argument "table" for "-o, --output" flag: must be one of [ env | pretty | json | toml | yaml ]',
    );
    expect(invalidOutputFormatMessage("yaml", QUERY_OUTPUT_FORMATS)).toBe(
      'invalid argument "yaml" for "-o, --output" flag: must be one of [ json | table | csv ]',
    );
  });

  it("marks every stack leaf as rejecting -o", () => {
    const leaves = stackCommand.subcommands.flatMap((group) => group.commands);
    expect(leaves.length).toBeGreaterThan(0);
    const accepting = leaves.filter(
      (leaf) => acceptedOutputFormats(["stack", leaf.name], leaf.annotations).length > 0,
    );
    expect(accepting.map((leaf) => leaf.name)).toEqual([]);
  });

  it("directs unsupported commands to --output-format", () => {
    expect(unsupportedOutputFlagMessage("whoami")).toBe(
      "the -o/--output flag is not supported by whoami; use --output-format json|stream-json instead.",
    );
    expect(unsupportedOutputFlagMessage("pull")).toBe(
      "the -o/--output flag is not supported by pull; use --output-format json|stream-json instead.",
    );
    expect(unsupportedOutputFlagMessage("config diff")).toBe(
      "the -o/--output flag is not supported by config diff; use --output-format json|stream-json instead.",
    );
    expect(unsupportedOutputFlagMessage("config pull")).toBe(
      "the -o/--output flag is not supported by config pull; use --output-format json|stream-json instead.",
    );
  });
});
