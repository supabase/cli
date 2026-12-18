import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Platform from "../../shared/runtime/platform.ts";
import { Effect, FileSystem } from "effect";

import { type CompletionShell, generateCompletionScript } from "./completion-scripts.ts";

const fixturesDir = fileURLToPath(new URL("./__fixtures__", import.meta.url));
const pwsh = Bun.which("pwsh");

const readFixture = (shell: CompletionShell, variant: "desc" | "nodesc") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(`${fixturesDir}/${shell}.${variant}.txt`);
  }).pipe(Effect.provide(Platform.layer));

describe("generateCompletionScript", () => {
  describe("bash", () => {
    it("contains the bash completion V2 header", () => {
      const script = generateCompletionScript("bash", { noDescriptions: false });
      expect(script).toContain("# bash completion V2 for supabase");
    });

    it("calls back into __complete by default and never mentions __completeNoDesc", () => {
      const script = generateCompletionScript("bash", { noDescriptions: false });
      expect(script).toContain("__complete");
      expect(script).not.toContain("__completeNoDesc");
    });

    it("calls back into __completeNoDesc when noDescriptions is true", () => {
      const script = generateCompletionScript("bash", { noDescriptions: true });
      expect(script).toContain("__completeNoDesc");
    });

    it("differs from the with-descriptions variant only by the __complete/__completeNoDesc token", () => {
      const withDescriptions = generateCompletionScript("bash", { noDescriptions: false });
      const noDescriptions = generateCompletionScript("bash", { noDescriptions: true });
      expect(noDescriptions.replaceAll("__completeNoDesc", "__complete")).toBe(withDescriptions);
    });
  });

  describe("zsh", () => {
    it("contains the #compdef header and the trailing compdef invocation", () => {
      const script = generateCompletionScript("zsh", { noDescriptions: false });
      expect(script).toContain("#compdef supabase");
      expect(script).toContain("compdef _supabase supabase");
    });

    it("calls back into __complete by default and never mentions __completeNoDesc", () => {
      const script = generateCompletionScript("zsh", { noDescriptions: false });
      expect(script).toContain("__complete");
      expect(script).not.toContain("__completeNoDesc");
    });

    it("calls back into __completeNoDesc when noDescriptions is true", () => {
      const script = generateCompletionScript("zsh", { noDescriptions: true });
      expect(script).toContain("__completeNoDesc");
    });

    it("differs from the with-descriptions variant only by the __complete/__completeNoDesc token", () => {
      const withDescriptions = generateCompletionScript("zsh", { noDescriptions: false });
      const noDescriptions = generateCompletionScript("zsh", { noDescriptions: true });
      expect(noDescriptions.replaceAll("__completeNoDesc", "__complete")).toBe(withDescriptions);
    });
  });

  describe("fish", () => {
    it("contains the fish completion header and disables activeHelp via SUPABASE_ACTIVE_HELP=0", () => {
      const script = generateCompletionScript("fish", { noDescriptions: false });
      expect(script).toContain("# fish completion for supabase");
      expect(script).toContain("SUPABASE_ACTIVE_HELP=0");
    });

    it("calls back into __complete by default and never mentions __completeNoDesc", () => {
      const script = generateCompletionScript("fish", { noDescriptions: false });
      expect(script).toContain("__complete");
      expect(script).not.toContain("__completeNoDesc");
    });

    it("calls back into __completeNoDesc when noDescriptions is true", () => {
      const script = generateCompletionScript("fish", { noDescriptions: true });
      expect(script).toContain("__completeNoDesc");
    });

    it("differs from the with-descriptions variant only by the __complete/__completeNoDesc token", () => {
      const withDescriptions = generateCompletionScript("fish", { noDescriptions: false });
      const noDescriptions = generateCompletionScript("fish", { noDescriptions: true });
      expect(noDescriptions.replaceAll("__completeNoDesc", "__complete")).toBe(withDescriptions);
    });
  });

  describe("powershell", () => {
    it("registers the argument completer for the supabase command", () => {
      const script = generateCompletionScript("powershell", { noDescriptions: false });
      expect(script).toContain("Register-ArgumentCompleter -CommandName 'supabase'");
    });

    it.skipIf(pwsh === null)(
      "completes short equals, long equals, and separate values in pwsh",
      () => {
        const script = generateCompletionScript("powershell", { noDescriptions: false });
        const result = Bun.spawnSync([
          pwsh ?? "pwsh",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${script}
$ErrorActionPreference = 'Stop'
function Get-PSReadLineKeyHandler { }
function supabase {
    switch ($args -join ' ') {
        '__complete db query -o=j' { 'json' }
        '__complete db query --output=j' { 'json' }
        '__complete db query -o c' { 'csv' }
        default { throw "Unexpected completion request: $args" }
    }
    ':4'
}
foreach ($line in @('supabase db query -o=j', 'supabase db query --output=j', 'supabase db query -o c')) {
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$null, [ref]$null)
    $command = $ast.EndBlock.Statements[0].PipelineElements[0]
    $word = $command.CommandElements[-1].Extent.Text
    (& \${__supabaseCompleterBlock} $word $command $line.Length).CompletionText
}
`,
        ]);
        expect(result.stderr.toString()).toBe("");
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString().trimEnd().split(/\r?\n/)).toEqual([
          "-o=json",
          "--output=json",
          "csv",
        ]);
      },
    );

    it("calls back into __complete by default and never mentions __completeNoDesc", () => {
      const script = generateCompletionScript("powershell", { noDescriptions: false });
      expect(script).toContain("__complete");
      expect(script).not.toContain("__completeNoDesc");
    });

    it("calls back into __completeNoDesc when noDescriptions is true", () => {
      const script = generateCompletionScript("powershell", { noDescriptions: true });
      expect(script).toContain("__completeNoDesc");
    });

    it("differs from the with-descriptions variant only by the __complete/__completeNoDesc token", () => {
      const withDescriptions = generateCompletionScript("powershell", {
        noDescriptions: false,
      });
      const noDescriptions = generateCompletionScript("powershell", {
        noDescriptions: true,
      });
      expect(noDescriptions.replaceAll("__completeNoDesc", "__complete")).toBe(withDescriptions);
    });
  });

  // Fixtures are the literal stdout of `supabase completion <shell> [--no-descriptions]`,
  // captured once and checked in.
  describe("byte-exact match with the checked-in fixtures", () => {
    const shells: ReadonlyArray<CompletionShell> = ["bash", "zsh", "fish", "powershell"];

    for (const shell of shells) {
      it.effect(
        `matches the ${shell} completion script fixture byte-for-byte (with descriptions)`,
        () =>
          Effect.gen(function* () {
            const generated = generateCompletionScript(shell, { noDescriptions: false });
            expect(generated).toBe(yield* readFixture(shell, "desc"));
          }),
      );

      it.effect(
        `matches the ${shell} completion script fixture byte-for-byte (--no-descriptions)`,
        () =>
          Effect.gen(function* () {
            const generated = generateCompletionScript(shell, { noDescriptions: true });
            expect(generated).toBe(yield* readFixture(shell, "nodesc"));
          }),
      );
    }
  });
});
