// CLI telemetry catalog: canonical event and property-key constants sent to PostHog.

export const EventCommandExecuted = "cli_command_executed";
export const EventProjectLinked = "cli_project_linked";
export const EventLoginCompleted = "cli_login_completed";
export const EventStackStarted = "cli_stack_started";
export const EventUpgradeSuggested = "cli_upgrade_suggested";
export const EventFeatureFlagCalled = "$feature_flag_called";

export const PropFeatureKey = "feature_key";
export const PropOrgSlug = "org_slug";
export const PropFixKind = "fix_kind";

// `link` also accepts a branch name/UUID in addition to a project ref; these two properties
// distinguish a branch-name link from a plain ref link.
export const PropLinkedVia = "linked_via";
export const PropParentProjectRef = "parent_project_ref";

export const PropPlatform = "platform";
export const PropSchemaVersion = "schema_version";
export const PropDeviceId = "device_id";
export const PropSessionId = "$session_id";
export const PropIsFirstRun = "is_first_run";
export const PropIsTty = "is_tty";
export const PropIsCi = "is_ci";
export const PropIsAgent = "is_agent";
export const PropIsEval = "is_eval";
export const PropAgentName = "agent_name";
export const PropOs = "os";
export const PropArch = "arch";
export const PropCliVersion = "cli_version";
export const PropEnvSignals = "env_signals";
export const PropCommandRunId = "command_run_id";
export const PropCommand = "command";
export const PropExitCode = "exit_code";
export const PropDurationMs = "duration_ms";
export const PropOutputFormat = "output_format";
export const PropErrorKind = "error_kind";
export const PropErrorCategory = "error_category";
export const PropErrorFingerprint = "error_fingerprint";
export const PropHasSuggestion = "has_suggestion";
export const PropSuggestionType = "suggestion_type";
export const PropSuggestedCommand = "suggested_command";
// Set only for commands routed by `experimental.stack.enabled`.
export const PropStackBackend = "stack_backend";
// Set only once a command resolves local database config.
export const PropOrioleDb = "orioledb";
// Set only once a stack-backend command resolves its stack's runtime.
export const PropStackRuntime = "stack_runtime";
// Set only on failures classified `invalid_config` whose config key is known.
export const PropConfigKey = "config_key";
// Set only once a command reads its project's config file.
export const PropConfigFormat = "config_format";
// Set only once `config convert` knows its target: at once with `--to toml`, otherwise after the read.
export const PropConvertTarget = "convert_target";
// Set only when `config convert --to toml` is given a reason by flag or prompt.
export const PropConvertReason = "convert_reason";
// Set only after `config convert` renders a conversion.
export const PropConvertMovedCommentCount = "convert_moved_comment_count";
// Set only once `functions serve` on the Docker runtime reaches its final outcome.
export const PropServeEndReason = "serve_end_reason";
// Set only when the Edge Runtime container's exit code is known at that outcome.
export const PropEdgeRuntimeExitCode = "edge_runtime_exit_code";
// Set only when skill display resolves a known topic.
export const PropSkillTopic = "skill_topic";
// Set only once `help search` has ranked commands: how many matches it returned.
export const PropSearchResultCount = "search_result_count";
// Set alongside `search_result_count`: whether the search was confident of its first match.
export const PropSearchConfident = "search_confident";
export const PropLoginMethod = "login_method";
export const PropRelayLoginArm = "relay_login_arm";
export const PropLoginSessionId = "login_session_id";
export const PropFeatureFlag = "$feature_flag";
export const PropFeatureFlagResponse = "$feature_flag_response";
export const PropFlagSource = "source";
export const PropEntryPoint = "entry_point";
// Reserved for a closed workflow label; nothing emits it until a closed
// vocabulary is agreed (tests assert its absence on failure events).
export const PropWorkflow = "workflow";

export const GroupOrganization = "organization";
export const GroupProject = "project";

export const MaxEnvSignalValueLength = 80;

// Env vars whose presence (any non-empty value) is recorded as `true` in env_signals.
export const EnvSignalPresenceKeys: ReadonlyArray<string> = [
  // AI tools signals
  "CURSOR_AGENT",
  "CURSOR_TRACE_ID",
  "GEMINI_CLI",
  "CODEX_SANDBOX",
  "CODEX_CI",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_AGENT",
  "AUGMENT_AGENT",
  "OPENCODE_CLIENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "REPL_ID",
  "COPILOT_MODEL",
  "COPILOT_ALLOW_ALL",
  "COPILOT_GITHUB_TOKEN",
  // CI signals
  "CI",
  "GITHUB_ACTIONS",
  "BUILDKITE",
  "TF_BUILD",
  "JENKINS_URL",
  "GITLAB_CI",
  // Extra signals
  "GITHUB_TOKEN",
  "GITHUB_HEAD_REF",
  "BITBUCKET_CLONE_DIR",
  // Supabase environment signals
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_HOME",
  "SYSTEMROOT",
  "SUPABASE_SSL_DEBUG",
  "SUPABASE_CA_SKIP_VERIFY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NPM_CONFIG_REGISTRY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PROJECT_ID",
  "SUPABASE_POSTGRES_URL",
  "SUPABASE_ENV",
];

// Env vars whose trimmed values are recorded in env_signals, capped at
// MaxEnvSignalValueLength chars.
export const EnvSignalValueKeys: ReadonlyArray<string> = [
  "AI_AGENT",
  "CURSOR_EXTENSION_HOST_ROLE",
  "SUPABASE_API_MAX_RETRIES",
  "TERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERM_COLOR_MODE",
];

// Env vars recorded as "true", "false" or "invalid", parsed the way config booleans are.
export const EnvSignalBooleanKeys: ReadonlyArray<string> = [
  "SUPABASE_EXPERIMENTAL_STACK_ENABLED",
  "SUPABASE_EXPERIMENTAL_STACK",
];
