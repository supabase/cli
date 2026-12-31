import { Context } from "effect";

export interface CliArgsShape {
  /**
   * The parsed argv, with a bare `--remote <word>` joined where that is the only reading and
   * `db query`'s SQL behind `--` when it starts with a comment.
   */
  readonly args: ReadonlyArray<string>;
  readonly bareRemoteOperand?: string | undefined;
  readonly remoteConflict?: boolean;
}

export class CliArgs extends Context.Service<CliArgs, CliArgsShape>()("supabase/cli/CliArgs") {}
