export interface CliProjectPaths {
  readonly projectRoot: string;
  readonly supabaseDir: string;
  readonly configPath: string;
  readonly envPath: string;
  readonly envLocalPath: string;
}

export interface FindCliProjectPathsOptions {
  /**
   * When `false`, only `cwd` itself is checked — no ancestor climb. Pass `false` when the
   * caller already holds an authoritative project root, to avoid picking up an unrelated
   * ancestor's config. Defaults to `true`.
   */
  readonly search?: boolean;
}

export interface CliProjectEnvironment {
  readonly paths: CliProjectPaths;
  readonly values: Readonly<Record<string, string>>;
  readonly loadedPaths: ReadonlyArray<string>;
  readonly sources: Readonly<Record<string, "ambient" | ".env" | ".env.local">>;
}

export interface LoadCliProjectEnvironmentOptions {
  readonly cwd: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** See {@link FindCliProjectPathsOptions.search}. */
  readonly search?: boolean;
  /**
   * Skip reading/parsing `paths.envLocalPath` (`supabase/.env.local`) entirely, so a
   * malformed or intentionally non-test `.env.local` cannot fail config loading. Defaults
   * to `false`.
   */
  readonly skipEnvLocal?: boolean;
}
