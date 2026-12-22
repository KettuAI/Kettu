// Agent supervision: detection, lazy start, one process per agent, idle stop, crash counting,
// sign-in state and the AgentStatus every port sees. A harness's detection, installs and updates
// are shared by its agents: its default agent and those added with folders of their own.

import { lstat, mkdir, readFile, readlink, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { supportsDiskDiscovery } from './session-import/config-dirs'
import type {
  AgentAccount,
  AgentAuthMethod,
  AgentDetails,
  AgentInstallMethod,
  AgentProvider,
  AgentProviderAction,
  AgentState,
  AgentStatus,
  AgentTask,
  AgentCliManual,
  AgentUpdate,
  AgyFolderProbe,
  AgyIsolationInfo,
  AutoCompactChange,
  AutoCompactSettings,
  ClaudeSettingChange,
  ClaudeSettings,
  CodebuddySettings,
  CodebuddySiteChange,
  HarnessReason,
  InstallOffer,
  InstalledCli,
  LimitsErrorAction,
  LimitsReason,
  McpStatus,
  ModelProvider,
  PlanLimit,
  PlanResets,
  ProgramMethod,
  ProviderBalance,
  ResetsError,
  ResetSpendCode,
  VersionMoveReason,
} from '@shared/agent-host'
import {
  formatGrokAccount,
  GROK_CACHED_SIGN_IN,
  GROK_READS_VERSION,
  grokSignInProvider,
  parseGrokAuthInfo,
  parseGrokBilling,
  parseGrokCliIdentity,
  parseGrokCliUsage,
  type GrokCliIdentity,
  type GrokCliUsageResult,
  type GrokSignIn,
} from './vendor-usage/grok'
import { parseMistralAccount } from './vendor-usage/mistral-vibe'
import { readCodebuddyAccountId } from './vendor-usage/codebuddy'
import {
  cursorPoolOf,
  KeychainRefused,
  parseCursorAbout,
  type CursorSignIn,
} from './vendor-usage/cursor'
import { readAuggieAccount } from './vendor-usage/auggie'
import { readCopilotStatus, sanitizeCopilotStderr } from './vendor-usage/copilot'
import { readKiloProfile } from './vendor-usage/kilo'
import { readQoderStatus } from './vendor-usage/qoder'
import { codexFatalRuntimeStderr } from './codex/fatal-stderr'
import { StdioRpcError } from './vendor-usage/stdio-rpc'
import { storedSignInReader } from './vendor-usage/readers'
import {
  readerOpen,
  SignInMissingError,
  UsageReadError,
  type StoredSignInReader,
} from './vendor-usage/stored-sign-in'
import {
  CODEX_RESETS_VERSION,
  readCodexResets,
  spendCodexReset,
  type CodexPlace,
  type CodexWhamUsage,
} from './vendor-usage/codex'
import {
  chatGptPlanLabel,
  configuredCodexAccount,
  isExhaustedPlanLimit,
  isIncludedPlanLimit,
  mergeCodexWhamSupplement,
  planName,
  pruneStaleCodexSpendLimits,
} from './codex/account'
import { classifyTurnError, limitsForModel } from '@shared/plan-limits'
import type { VendorUsage } from './vendor-usage/common'
import type { ToolListing } from './tool-gateway'
import {
  ANTIGRAVITY_ACP_USAGE_VERSION,
  ANTIGRAVITY_PLAN_SIGN_INS,
  ANTIGRAVITY_USAGE_VERSION,
  antigravityAuthStateFile,
  antigravityLimitsExpectMultipleModels,
  antigravityLimitsRead,
  antigravityQuotaGroupsChanged,
  antigravityQuotaGroupsShrank,
  antigravityQuotaSignature,
  antigravitySignIn,
  antigravitySignInMethod,
  antigravityTierMultiple,
  pruneFabricatedAntigravityLimits,
} from './vendor-usage/antigravity'
import { agyVersionSupportsFork, agyVersionSupportsForkAtMessage } from './acp/agy-fork'
import { cursorModelsConfigOption, parseCursorModelList } from './acp/cursor-config'
import { fingerprintHermesConfig, readHermesConfigOption } from './acp/hermes-config'
import {
  GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS,
  geminiOAuthAuthError,
  inspectGeminiSavedAuth,
  isGeminiOAuthPromptStderr,
} from './acp/gemini-auth'
import {
  hasEmptyAgyModelTable,
  isAgyPoisonedModelError,
  isSuspiciousAgyModelShrink,
  validAgyModelChoices,
} from './acp/agy-model'
import {
  antigravityAuthFailureKind,
  antigravityLimitsErrorAction,
  AntigravityRegionError,
  DEFAULT_AGY_USAGE_RETRY_DELAYS_MS,
  readAntigravityUsage,
  type AntigravityUsageResult,
} from './antigravity-usage'
import { savedGoogleSignIn } from './antigravity-sign-in'
import { AntigravityLoginManager } from './antigravity-login'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  AgyLocalSignInRemovalError,
  antigravityUsageProbeHome,
  isAgyTransientNetworkError,
  probeAntigravityFolder,
  readAgyHomeTokenSummary,
  readAgyLogIdentity,
  readDefaultAgyObservedIdentity,
  removeAgyLocalSignIn,
  sanitizeAgyIsolatedEnv,
  stripAgyFileTokenEnv,
  supportsAgyIsolation,
  type AgyObservedIdentity,
} from './antigravity-token'
import { ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import { signsInWithKeyOnly } from '@shared/agents'
import { takesAutoCompact } from '@shared/auto-compact'
import type { AgentProcess, NodeRuntime } from '@shared/host-control'
import { offersTerminalFollow } from '@shared/kettu-builtin'
import type { Platform } from '@shared/platform'
import {
  agentColor,
  piPermissionModesEnabled,
  resolveEffectiveAgentProxy,
  type AddedAgent,
  type EffectiveAgentProxy,
  type HostSettings,
} from '@shared/settings'
import {
  AUTO_AGENT_HARNESSES,
  harnessOf,
  type AgentId,
  type ConfigOption,
  type HarnessId,
} from '@shared/thread'
import { DELEGATED_SIGN_IN } from './acp/sign-in'
import {
  installAdapter,
  NPM_INSTALL_ARGS,
  OMIT_CLI_ARG,
  programFailure,
  readInstallFiles,
  removeInstall,
  removeStaleInstalls,
  removeTree,
  listInstalled,
  runNpm,
  runProgram,
  type InstalledAdapter,
  type InstallOptions,
  type ProgramOptions,
  type ProgramRun,
} from './adapter-install'
import {
  CLI_VERSION_SOURCES,
  configLocations,
  mcpLocation,
  readAgentDetails,
  readCliVersion,
} from './agent-details'
import {
  spawnAgent,
  spawnAgentWithRetry,
  type AgentRun,
  type ExitInfo,
  type SpawnedAgent,
  type SpawnRetryOptions,
  type StopTimings,
} from './agent-process'
import type { AgentTrees } from './agent-trees'
import {
  decideUpdate,
  fetchBrewLatest,
  fetchLatest,
  fetchProgramLatest,
  type LatestFound,
  type LatestOptions,
  type ProgramLatestOptions,
} from './agent-updates'
import {
  installArchive,
  listArchiveInstalls,
  programPath,
  removeStaleArchives,
  type ArchiveInstallOptions,
  type InstalledArchive,
} from './archive-install'
import { checkApiKey, clearCodebuddyKey, writeCodebuddyKey, type ApiKeyInput } from './api-key'
import {
  clearApiKey as clearDshKey,
  readAccountToken as readDshAccountToken,
  readApiKey as readDshKey,
  readProvider as readDshProvider,
  routeAccount,
  writeApiKey as writeDshKey,
  type Provider as DshRoute,
} from './dsh/credentials'
import {
  GLM_API_KEY_VAR,
  clearGlmKey,
  glmCredentialsFile,
  readGlmSignInState,
  writeGlmKey,
} from './glm/credentials'
import { hasModelOption } from './agent-options'
import {
  ZCODE_HTTP_PROXY_VAR,
  ZCODE_NO_PROXY_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
  applyZCodeEnvCompat,
  ensureZCodeIsolatedSecret,
  fingerprintZCodeProviderConfig,
  inspectZCodeSignIn,
  resolveZCodeConfigEnv,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
  zcodeProviderConfigFile,
} from './zcode/credentials'
import { zcodeAuthMethods } from './zcode/auth'
import { buildZCodeConfigOptions } from './zcode/connection'
import { supportsZCodeMcp } from './zcode/mcp-config'
import { PI_SIGN_IN_METHOD } from './pi/connection'
import { readAccountBalance, type AccountBalance } from './dsh/balance'
import {
  fingerprintClaudeProjectConfig,
  fingerprintClaudeUserConfig,
  type ClaudeConfigSnapshot,
} from './claude/config-fingerprint'
import { fileState } from './chosen-program'
import { claudeAuthMethods } from './claude/connection'
import { allowsBypassPermissions } from './claude/config'
import { claudeUpdateChannel, type ClaudeUpdateChannel } from './agents/claude-code'
import {
  readClaudeDefaultMode,
  readClaudeSettings,
  writeClaudeSetting,
  type ListedModel,
} from './claude/user-settings'
import { defaultMode as harnessDefaultMode, isRanked } from './started-mode'
import { clearCodebuddyLocalCredentials } from './codebuddy/credentials'
import {
  parseCodebuddyUserInfo,
  readCodebuddySite,
  shellOverrides,
  writeCodebuddySite,
} from './codebuddy/user-settings'
import { readAutoCompact, writeAutoCompact, type CompactPlace } from './auto-compact/settings'
import {
  fingerprintCodexCatalog,
  readCodexConfig,
  readCodexDefaultMode,
  resolveCodexHome,
  withCodexOriginator,
  type CodexCatalogSnapshot,
} from './codex/originator'
import type { CodexRequest } from './codex/rpc'
import { takesSkills } from './marketplace/skill-tools'
import {
  brewCaskOf,
  decodePnpmNativeShimTarget,
  installedFolder,
  installMethodOf,
  otherManagerOf,
  installPlans,
  isAppManagedBinaryPath,
  packageGlobalInstallOf,
  pnpmNativeShimSidecars,
  printedFailure,
  selfUpdatePlan,
  shellShimTarget,
  uninstallPlan,
  updatePlan,
  type ArchiveEntry,
  type GlobalInstall,
  type InstallPlan,
  type ProgramVersionCheck,
  type UpdatePlan,
} from './binary-install'
import {
  binaryProgramOf,
  carriesAgents,
  detectAgent,
  displayCommand,
  EXTENSIONS_FOLDER,
  folderEnvOf,
  hasBuild,
  noVersion,
  programRange,
  type AgentDefinition,
  type AgentProtocol,
  type CommandWords,
  type DetectContext,
  type Detection,
  userProgramFound,
  type LaunchSpec,
} from './catalog'
import {
  configuredClaudeAccount,
  hasClaudeAuthToken,
  hasClaudeOAuthToken,
  hasCustomClaudeBaseUrl,
  isOAuthTokenAuthStatus,
  mapAuthStatus,
  mergeClaudeSettings,
  OAUTH_ACCOUNT_LABEL,
} from './claude/reports'
import {
  AgentRequestError,
  type AgentConnection,
  type CollectedTurn,
  type AgentInit,
  type AuthMethodInfo,
  type ConnectionHooks,
} from './connection'
import { isDesktopAppBinary } from './desktop-app-binary'
import type { Diagnostics } from './diagnostics'
import type { AgentDriver, AgentTransport } from './driver'
import { driverOf, preferredProtocol, protocolFor, type DriverOverrides } from './drivers'
import {
  hasQuotaOrRateLimitJsonError,
  HostError,
  invalidParams,
  matchesQuotaOrRateLimitErrorData,
} from './errors'
import {
  deleteEnv,
  findCommand,
  getEnv,
  isExecutableFile,
  needsShell,
  type Env,
} from './find-command'
import {
  fetchManifest,
  inNpmRange,
  isBroken,
  MANIFEST_KEYS,
  parseManifest,
  ruleFor,
  usable,
  verifyManifest,
  type HarnessManifest,
  type HarnessRule,
  type ManifestFetchOptions,
} from './harness-manifest'
import {
  acceptsVersion,
  BUNDLED,
  bundledRelease,
  installsOwn,
  listedRelease,
  minimumOf,
  targetRelease,
  type BundledVersions,
  type TargetRelease,
  type VersionChoice,
} from './harness-versions'
import { HostedRun, type HostedRunHooks } from './hosted-run'
import { t } from './i18n'
import {
  installOffer,
  installsOnStart,
  npmConfigKeys,
  parseNpmConfig,
  type NpmConfig,
} from './install-offer'
import {
  CliVersions,
  shimTarget as cmdShimTarget,
  type CliProbe,
  type CliProbeOptions,
  type CliVersion,
} from './installed-cli'
import {
  installManifestBinary,
  manifestUpdateCommand,
  type InstalledManifestBinary,
  type ManifestBinaryInstallOptions,
} from './manifest-binary-update'
import { OpenCodeClient } from './opencode/client'
import {
  fingerprintOpenCodeProjectConfig,
  fingerprintOpenCodeUserConfig,
  openCodeUserWatchTargets,
  type OpenCodeConfigSnapshot,
} from './opencode/config-fingerprint'
import { OpenCodeFolders } from './opencode/folders'
import type { OpenCodeSessions } from './model-requests/opencode'
import { readProviderUsage, type ProviderUsage } from './opencode/provider-usage'
import { pathKey, samePath } from './paths'
import { claudeJsonPath, readClaudeProfile } from './plan-tier'
import { watchSettings } from './prepared'
import { QUIT_REASON, type ToolOptions } from './process-tree'
import { proxyFetch, type Fetch } from './proxy-fetch'
import { isTransientOrProxyNetworkError, type ProxyHealthMonitor } from './proxy-health'
import { isAgentAffectedByProxyOutage } from '@shared/proxy-health'
import { shellKindForPath } from '@shared/windows-shell'
import { formatCommand, formatCommandForShell, type CommandLine, type ShellKind } from './quote'
import {
  fetchRegistry,
  followsRegistry,
  listingEntries,
  parseRegistry,
  type RegistryAgents,
  type RegistryFetchOptions,
} from './registry'
import { QUIT_AGENT_STOP_MS } from './quit'
import { hasContextReport, limitsReport, runReport, type LimitsReport } from './reports'
import { TextRing } from './ring'
import {
  allowedLimit,
  coverWithExtraUsage,
  endExtraUsage,
  mergeReadLimits,
  planWindow,
} from './session-updates'
import { readSettings } from './settings-file'
import { withHome, type EnvironmentService, type NodeProbe } from './shell-env'
import {
  DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
  isSpawnRetryAbortedError,
  sleepWithAbort,
  SpawnRetryAbortedError,
  transientSpawnBusyCode,
  transientSpawnBusyFailureCode,
} from './spawn-retry'
import type {
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  RegistryListingFile,
  RememberedInit,
} from './storage'
import { readUvxVersion, uvxFetchArgs, writeUvxVersion } from './uvx-install'
import { neutralCodexCwd } from './codex/neutral-cwd'
import { compareVersions, normalizeVersion, versionAtLeast } from './versions'
import {
  resolveWindowsNvmProxyTarget,
  type ResolveWindowsNvmProxyOptions,
} from './windows-nvm-proxy'

/** The process a process driver speaks over. */
export interface LaunchedAgent extends AgentRun {
  readonly transport: AgentTransport
}

export interface LaunchOutput {
  stderr(text: string): void
  event(event: string, detail?: string): void
}

export interface AgentLauncher {
  launch(def: AgentDefinition, spec: LaunchSpec, env: Env, output: LaunchOutput): LaunchedAgent
  /** Optional async launch path supporting bounded startup retries (e.g. transient `spawn EBUSY`). */
  launchAsync?(
    def: AgentDefinition,
    spec: LaunchSpec,
    env: Env,
    output: LaunchOutput,
    signal?: AbortSignal,
  ): Promise<LaunchedAgent>
}

/**
 * Spawns real processes, in the home directory; each session's folder travels as `cwd`. Codebuddy
 * Code and Cursor read a folder's own settings, hooks and MCP servers from their process's folder,
 * so it must never be a session's.
 */
export function processLauncher(
  platform: Platform,
  timings?: StopTimings,
  retry?: Pick<SpawnRetryOptions, 'retryDelaysMs' | 'sleep' | 'spawnImpl'>,
): AgentLauncher {
  const cwdFor = (def: AgentDefinition): string =>
    def.protocol === 'codex-app-server' ? neutralCodexCwd() : os.homedir()
  return {
    launch: (def, spec, env, output) =>
      spawnAgent(spec, {
        platform,
        env,
        cwd: cwdFor(def),
        onStderr: output.stderr,
        onEvent: output.event,
        ...(timings ? { timings } : {}),
        ...(retry?.spawnImpl ? { spawnImpl: retry.spawnImpl } : {}),
      }),
    launchAsync: (def, spec, env, output, signal) =>
      spawnAgentWithRetry(spec, {
        platform,
        env,
        cwd: cwdFor(def),
        onStderr: output.stderr,
        onEvent: output.event,
        ...(timings ? { timings } : {}),
        ...(signal ? { signal } : {}),
        ...(retry ?? {}),
      }),
  }
}

export interface AgentTimings {
  idleMs: number
  initializeMs: number
  /**
   * How long one read of the account during a start may go unanswered before the agent is checked:
   * one that no longer answers is ended, one that does starts without its account.
   */
  accountReadMs: number
  /** How long an adapter install may take, download included. */
  installMs: number
  failureWindowMs: number
  maxFailures: number
  progressMs: number
  /** The shortest gap between two `/usage` reports. */
  limitsMs: number
  /** How often the plan limits of the agents with a live session are read in the background. */
  limitsBackgroundMs: number
  /** How long one read of the plan limits may take before later refreshes stop waiting for it. */
  limitsReadMs: number
  /** How long the hidden `session/new` that reads an agent's options may take. */
  optionsMs: number
  /** How old a non-running agent's cached options may be before refreshing on demand. */
  optionsStaleMs: number
  /** Cooldown before retrying a failed or empty stale-options refresh for the same binary. */
  optionsStaleRetryMs: number
  /** How long a read of a per-session agent's own waits for its sessions that are opening. */
  openingWaitMs: number
  /** How long one `npm view` of the update check may take. */
  updateViewMs: number
  /** How long after the host starts a due update check waits, so it stays out of startup. */
  updateDelayMs: number
  /** How often updates are checked with npm while the host runs. */
  updateIntervalMs: number
  /** How often the ACP Registry's listing is read while the host runs. */
  registryIntervalMs: number
  /**
   * How long a quit waits for the agents to stop before it kills what still runs, within the
   * limit of its stage in `QUIT_LIMITS`.
   */
  quitStopMs: number
  /** Bounded backoff delays (ms) when retrying transient `spawn EBUSY`/`ETXTBSY` startup errors. */
  spawnRetryDelaysMs: readonly number[]
  /** Bounded backoff delays (ms) when retrying transient Antigravity usage probe network errors. */
  antigravityUsageRetryDelaysMs: readonly number[]
}

export const AGENT_TIMINGS: AgentTimings = {
  idleMs: 5 * 60_000,
  initializeMs: 30_000,
  // A silent agent gets as long as it does for `initialize`, which it has just answered.
  accountReadMs: 30_000,
  installMs: 15 * 60_000,
  failureWindowMs: 5 * 60_000,
  maxFailures: 5,
  progressMs: 250,
  limitsMs: 60_000,
  limitsBackgroundMs: 5 * 60_000,
  limitsReadMs: 90_000,
  optionsMs: 30_000,
  optionsStaleMs: 6 * 60 * 60_000,
  optionsStaleRetryMs: 5 * 60_000,
  openingWaitMs: 30_000,
  updateViewMs: 20_000,
  updateDelayMs: 60_000,
  updateIntervalMs: 24 * 60 * 60_000,
  registryIntervalMs: 6 * 60 * 60_000,
  quitStopMs: QUIT_AGENT_STOP_MS,
  spawnRetryDelaysMs: DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
  antigravityUsageRetryDelaysMs: DEFAULT_AGY_USAGE_RETRY_DELAYS_MS,
}

export interface AgentRuntime {
  readonly agentId: AgentId
  readonly connection: AgentConnection
  readonly init: AgentInit
  /** Whether Kettu's MCP server is on for this process, from the settings as it started. */
  readonly kettu: boolean
  /** Counts what a hidden session of Kettu's own used, for a caller that does not itself. */
  used?(turn: CollectedTurn, sessionId: string): void
}

/** What the session layer tells the agents, and hears back. */
export interface AgentSessionHooks {
  liveSessions(agentId: AgentId): number
  /** Connected sessions excluding un-adopted prepared drafts; falls back to `liveSessions`. */
  activeSessions?(agentId: AgentId): number
  /**
   * Sessions of `agentId` currently running a turn, awaiting user input/approval, or holding
   * active background work (background commands, timers, or subagents).
   */
  busySessions?(agentId: AgentId): number
  /**
   * Sessions of `agentId` with an active/unfinished ACP conversation or turn activity (including
   * `waitingBackground`, running non-schedule background tasks, and working subagents), excluding
   * idle sessions that only hold scheduled timers/crons or post-turn non-blocking waiting cards;
   * falls back to `busySessions`.
   */
  activeTurnSessions?(agentId: AgentId): number
  agentExited(agentId: AgentId, info: ExitInfo): void
  signedIn(agentId: AgentId): void
  /** The agent's sign-in or account changed: release idle live sessions and defer busy ones. */
  accountChanged(agentId: AgentId): Promise<void> | void
  /** Whether New session knows the agent's config options already. */
  optionsKnown(agentId: AgentId): boolean
  /** Metadata about cached options for `agentId`, used to detect external config edits. */
  optionsMeta?(agentId: AgentId): {
    observedAt: number
    configFingerprint: string | null
    hasModelOption?: boolean
    config?: readonly ConfigOption[]
  } | null
  /** Persists the external config fingerprint reflected in `agentId`'s cached options. */
  optionsFingerprintSeen?(agentId: AgentId, fingerprint: string): void
  /** The config options of a hidden session in `folder`, at the agent's own values. */
  optionsSeen(
    agentId: AgentId,
    config: ConfigOption[],
    folder: string,
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
    options?: { allowAgyShrink?: boolean; externalConfigChanged?: boolean },
  ): void
  /** Drops un-adopted prepared draft sessions for `agentId` before restarting an idle runtime. */
  dropPrepared?(agentId: AgentId): Promise<void>
  /** The agent's configuration folder was changed in Settings; it applies from its next start. */
  configChanged(agentId: AgentId): void
}

/** The configuration folder an agent runs with, and the one picked in Settings, if any. */
export interface RunningConfig {
  folder: string
  chosen: string | null
}

export interface AgentManagerDeps extends DriverOverrides {
  catalog: readonly AgentDefinition[]
  platform: Platform
  nodeRuntime: NodeRuntime
  appVersion: string
  env: EnvironmentService
  diagnostics: Diagnostics
  /** Keeps an ACP agent's messages by session, for the Requests pane. */
  acpMessages?: { add(agentId: AgentId, direction: 'in' | 'out', message: unknown): void }
  /** Records what one of Kettu's own hidden sessions used, such as a commit message's. */
  hiddenUsage?(agentId: AgentId, turn: CollectedTurn, sessionId: string): void
  launcher: AgentLauncher
  settings(): HostSettings
  /** The folder hidden sessions run in: the reports' and the one that reads the options. */
  reportsDir: string
  /** `<userData>/agents`, where package agents are installed. */
  adaptersDir: string
  /** The session router a per-session agent launches through; null without one. */
  sessionRouterPath?: string | null
  /** The bundle of the process that runs Cline's SDK; null without one. */
  clineHostPath?: string | null
  /** Where Claude Code's flag settings are written for its processes. */
  claudeSettingsDir?: string
  /** Where the files of a session on a model provider are written, one folder per run. */
  providerRunsDir?: string
  /** Optional home directory override (used in tests; defaults to env HOME/USERPROFILE or os.homedir). */
  homeDir?: string
  detect?(def: AgentDefinition, ctx: DetectContext): Promise<Detection>
  install?(options: InstallOptions): Promise<InstalledAdapter>
  /** Downloads and extracts a binary agent's release archive. */
  installArchive?(options: ArchiveInstallOptions): Promise<InstalledArchive>
  /** Downloads and atomically replaces a single-binary CLI from its official release manifest. */
  installManifestBinary?(options: ManifestBinaryInstallOptions): Promise<InstalledManifestBinary>
  /** Asks npm for an adapter's newest version and the CLI it carries. */
  fetchLatest?(options: LatestOptions): Promise<LatestFound>
  /** Reads a vendor's official HTTP release version endpoint for standalone/script installs. */
  fetchProgramLatest?(options: ProgramLatestOptions): Promise<string>
  /** Reads the ACP Registry's listing, whose versions the harnesses Kettu installs follow. */
  fetchRegistry?(options: RegistryFetchOptions): Promise<RegistryAgents>
  /** Reads the body of Kettu's harness compatibility manifest from its download service. */
  fetchManifest?(options: ManifestFetchOptions): Promise<string>
  /** The keys the manifest's signature is checked against; the bundled ones by default. */
  manifestKeys?: readonly string[]
  /** What the manifest's requests say they are, which tells the service the app from the daemon. */
  userAgent?: string
  /** The versions this build bundles; tests give their own. */
  bundled?: BundledVersions
  /** Runs a binary agent's install route, and `npm prefix -g` after one. */
  runProgram?(options: ProgramOptions): Promise<ProgramRun>
  /** Asks the user's own Claude Code or Codex its version, in place of `cliVersions`. */
  probeCli?: CliProbe
  /** Identifies desktop GUI app binaries without spawning them; defaults to static file checks. */
  isDesktopApp?(file: string): Promise<boolean>
  /** Optional filesystem/registry overrides for Windows NVM 2.0 proxy resolution (used in tests). */
  windowsNvmProxy?: Pick<ResolveWindowsNvmProxyOptions, 'fs' | 'readRegistry'>
  /** Where the versions of the user's CLIs are asked and kept; one of its own by default. */
  cliVersions?: CliVersions
  timings?: Partial<AgentTimings>
  status(status: AgentStatus): void
  /** An added agent was removed from the settings, and its slot with it. */
  removed?(agentId: AgentId): void
  processes(processes: AgentProcess[]): void
  /** Notes each launch, and stops what an agent's process leaves behind once it exits. */
  trees?: AgentTrees
  authCommands(commands: string[]): void
  /** Keeps what the agents last reported about their accounts and plans, for the next run. */
  remember?(file: AgentsFile): void
  /** Keeps what the last update check found, for the next run. */
  rememberUpdates?(file: AgentUpdatesFile): void
  /** Keeps the Registry's listing as last read, for a start without the network. */
  rememberRegistry?(file: RegistryListingFile): void
  /** Keeps the manifest as last read, for a start without the network. */
  rememberManifest?(file: HarnessManifestFile): void
  /** The environment the agent's own process starts with, from the one it would have. */
  launchEnv?(agentId: AgentId, env: Env): Env
  envKeyIsSet?(agentId: AgentId, variable: string): boolean
  /** True when the agent's official/native source is disabled so background plan limit polls skip it. */
  isOfficialDisabled?(agentId: AgentId): boolean
  /** True when the agent has at least one routable bound Model API provider. */
  hasUsableBoundProvider?(agentId: AgentId): boolean
  /** Optional host-wide proxy reachability monitor guarding against false sign-out prompts. */
  proxyHealth?: ProxyHealthMonitor
}

/** Read-only cached usage/quota snapshot of one configured agent slot (never triggers network I/O). */
export interface CachedAgentUsageSnapshot {
  agentId: AgentId
  harnessId: HarnessId
  agentName: string
  harnessName: string
  registered: boolean
  disabled: boolean
  hasLimits: boolean
  limitsUnsupported: boolean
  limitsReason: LimitsReason | null
  signIn: AgentStatus['signIn']
  account: AgentAccount | null
  /** Raw account identity (e.g. email) used internally only to derive opaque hashes; never exposed. */
  accountIdentity: string | null
  limits: PlanLimit[]
  limitsReadAt: number | null
}

/** An install that was stopped on purpose, which leaves the agent as it was rather than failed. */
class InstallCancelled extends Error {}

interface UpdateCheck {
  checked: number
  /** Why each agent's check failed, in the user's terms. */
  failures: string[]
}

/** What a harness's agents share: its program and installs, and the updates found for them. */
class Harness {
  detection: Detection | null = null
  /** In-flight `detect(h)` call, awaited before reading `detection` for a new process. */
  detecting: Promise<void> | null = null
  /** Configured `binaryPath` setting that produced the current `detection`. */
  detectedBinaryPath: string | null | undefined = undefined
  /** An install on its own, from a reinstall; installs before a start run inside `starting`. */
  installing: Promise<unknown> | null = null
  installAbort: AbortController | null = null
  /** The package install a start runs, which a start of another agent of the harness waits for. */
  packageInstall: Promise<unknown> | null = null
  /** Says the agent runs an older version because the pinned one could not be installed. */
  adapterNote: string | null = null
  /** The install whose older siblings were last deleted, once it first initialized. */
  cleanedDir: string | null = null
  /** The version of Kettu's own install that last started and answered. */
  ran: string | null = null
  /** With automatic updates off, the version the user last moved to, which a start runs. */
  stay: string | null = null
  /** A new version that failed to start in place of the one before it, and why. */
  failed: { version: string; reason: string } | null = null
  /** The last move automatic updates made, and why, for the harness's page. */
  moved: Move | null = null
  /**
   * The user's CLI version the target's SDK needs, from npm, for a harness whose SDK pins its CLI;
   * null for none.
   */
  targetCli: { version: string; cli: string | null } | null = null
  /** The automatic update installing in the background, apart from the user's tasks. */
  autoRun: Promise<void> | null = null
  autoAbort: AbortController | null = null
  /** The reason an automatic update was last skipped or failed, logged once. */
  autoNote: string | null = null
  /** What the last update check found, and when it finished. */
  latest: AgentUpdate | null = null
  /** The newest version of the user's own CLI on npm, from the same check. */
  cliLatest: string | null = null
  /** The configured release channel used when checking/updating the user's CLI (e.g. Claude Code `stable`). */
  cliChannel: string | null = null
  checkedAt: number | null = null
  /** The update whose notice the user dismissed in the sidebar, until a newer one is found. */
  skipped: AgentUpdate | null = null
  /** The version of the user's own CLI whose notice the user dismissed. */
  cliSkipped: string | null = null
  /** When a check last ran for this harness, found or failed; the daily check waits from it. */
  attemptedAt: number | null = null
  rememberedUpdate = 'null'
  /** The CLI version of the install a start runs, read at detection. */
  installedCli: string | null = null
  /** How the user's CLI was installed, told by where it lives. */
  cliMethod: ProgramMethod | null = null
  /** The package manager's global install it lies in, and the folder its commands name. */
  cliGlobal: GlobalInstall | null = null
  /** The Homebrew cask token the user's CLI lives under in Caskroom (e.g. `claude-code@latest`). */
  cliBrewCask: string | null = null
  /**
   * True when the user's CLI lives inside an enclosing desktop app or store package (such as
   * Windows `WindowsApps` or a macOS `.app/Contents/` bundle) that owns its updates.
   */
  cliExternallyManaged = false
  /** The manager that installed the user's CLI when Kettu has no command for it, such as Volta. */
  cliOtherManager: string | null = null
  /** A binary agent's version, from its own `--version`, until it starts and reports its own. */
  binaryVersion: string | null = null
  /** The program `binaryVersion` was read from, so an answer for another one is dropped. */
  binaryProgram: string | null = null
  /** The `--version` question that fills `binaryVersion`, while or once it is asked. */
  binaryVersionAsked: Promise<void> | null = null
  /** The `--version` failure already logged, so a repeated detection logs it once. */
  binaryVersionFailure: string | null = null
  /** The program's install routes, found at detection. */
  installPlans: InstallPlan[] = []
  /** The size of each version of Kettu's own package, without its dependencies, as npm gave it. */
  sizes = new Map<string, number>()
  /** An install or update the user asked for, which runs beside the agents' own lifecycle. */
  task: Omit<AgentTask, 'progress'> | null = null
  taskRun: Promise<void> | null = null
  taskAbort: AbortController | null = null
  taskOutput = new TextRing(8 * 1024)

  constructor(readonly def: AgentDefinition) {}
}

const OPENCODE_WATCH_DEBOUNCE_MS = 400
const MAX_CONCURRENT_GENERIC_OPTIONS_REFRESH = 2

interface GenericOptionsCheck {
  fingerprint: string | null
  stale: boolean
}

interface ZCodeConfigCheck {
  file: string
  exists: boolean
  mtimeMs: number
  fingerprint: string
  stale: boolean
}

interface OpenCodeConfigCheck {
  user: OpenCodeConfigSnapshot
  project: OpenCodeConfigSnapshot | null
  folderKey: string | null
  projectFp: string | null
  userOptionsChanged: boolean
  projectOptionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

interface CodexConfigCheck {
  snapshot: CodexCatalogSnapshot
  optionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

/** Claude Code 外部配置文件变更检查结果，覆盖用户级与可选项目级 settings*.json。 */
interface ClaudeConfigCheck {
  user: ClaudeConfigSnapshot
  project: ClaudeConfigSnapshot | null
  folderKey: string | null
  projectFp: string | null
  userOptionsChanged: boolean
  projectOptionsChanged: boolean
  runtimeConfigDirChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
}

/** One agent: its process, sign-in, account and limits, on its harness's shared state. */
class Slot {
  state: AgentState = 'available'
  detail: string | null = null
  init: AgentInit | null = null
  runtime: AgentRuntime | null = null
  launched: AgentRun | null = null
  starting: Promise<AgentRuntime> | null = null
  stopping: Promise<void> | null = null
  /** What the running launch ran, which is the command shown while it runs. */
  launchSpec: LaunchSpec | null = null
  /** The harness's preferred interface, while the launch runs on it instead of its protocol. */
  protocol: AgentProtocol | null = null
  /** The version of the program whose preferred interface did not start, which runs without it. */
  preferredFailed: string | null = null
  /** The configuration folder the running launch got, for an agent whose folder can be chosen. */
  launchConfig: RunningConfig | null = null
  /** Cancels in-flight transient spawn retry backoff when the agent or host stops. */
  launchAbort: AbortController | null = null
  intentionalStop = false
  failures: number[] = []
  signIn: AgentStatus['signIn'] = 'unknown'
  /**
   * True after a live request (such as `session/prompt`) failed with 401/`auth_required`,
   * preventing local-only probes from falsely flipping `signIn` back to `'signed-in'`.
   */
  credentialExpired = false
  account: AgentAccount | null = null
  providers: AgentProvider[] = []
  providersError: string | null = null
  providersRun: Promise<void> | null = null
  providersReadAt = 0
  /** Earliest timestamp for the next non-forced provider/usage read (0 after usage errors). */
  providersNextReadAt = 0
  modelProviders: ModelProvider[] | null = null
  providerActionRun: Promise<void> | null = null
  /** DeepSeek Harness's balance at DeepSeek, on an API key or a DeepSeek account. */
  balance: ProviderUsage | null = null
  /** The DeepSeek Harness sign-in route the balance was read for. */
  balanceRoute: DshRoute | null = null
  balanceRun: Promise<void> | null = null
  balanceReadAt = 0
  limits = new Map<string, PlanLimit>()
  balances: ProviderBalance[] = []
  /** Kettu handed the harness an API key for this agent, which it never reads back. */
  apiKey = false
  /** The capabilities of the last `initialize`, from this run or an earlier one. */
  initRecord: RememberedInit | null = null
  /** The account, limits and capabilities as last remembered, so only a change is written. */
  remembered = ''
  limitsRun: Promise<void> | null = null
  /** The `agy usage` read in flight; `done` settles once its token copies are gone. */
  agyUsageRead: { abort: AbortController; done: Promise<void> } | null = null
  /** Whether the in-flight `limitsRun` already probes Antigravity's plan tier. */
  limitsRunProbesPlan = false
  limitsReadAt = 0
  /** Whether this Antigravity slot was busy on the previous activity check, to detect busy->idle flushes. */
  agyWasBusy = false
  /** Earliest timestamp for the next non-forced limits read after a transient failure. */
  limitsNextReadAt = 0
  /** 最近一次瞬时配额读取失败的时间戳，供已过期窗口按短间隔提前重试。 */
  limitsFailedAt = 0
  /** Consecutive non-permanent limits read failures for exponential backoff. */
  limitsFailures = 0
  /** Current auth mode cannot read plan limits (e.g. non-ChatGPT Codex provider). */
  limitsUnsupported = false
  /**
   * Whether a non-forced Antigravity limits read was deferred because sessions sharing this
   * account home were busy, so it should flush automatically once all of them become idle.
   */
  limitsDeferred = false
  /**
   * Cooldown deadline (epoch ms) after an in-process ACP `/usage` read returned no usable limits
   * during a busy period; prevents tight retry loops (#6661) without locking out quota refreshes
   * indefinitely across long multi-turn sessions (#7227).
   */
  limitsDeferredAfterAcpUntil = 0
  /** Timestamp of the last deferred-limits diagnostic event; 0 when not currently deferred. */
  limitsDeferredLoggedAt = 0
  claudeAuthStatusRun: Promise<void> | null = null
  claudeAuthStatusReadAt = 0
  /** Upgrades an in-flight `claude auth status` probe to report signed-out state when refreshAccount joins it. */
  claudeAuthStatusReportSignedOut = false
  /** True when the last `claude auth status` probe reported direct `oauth_token` authentication. */
  claudeAuthStatusOAuthToken = false
  /** True when `slot.account.email` was observed live from auth status or SDK, not restored from disk. */
  claudeTokenIdentityAuthoritative = false
  /** Why the last limits read failed; null once one succeeds. */
  limitsError: string | null = null
  /** Structured recovery details paired with `limitsError`, such as account verification. */
  limitsErrorAction: LimitsErrorAction | null = null
  /** 最近一次通过 `grok whoami` / `grok about` 补全的账号身份缓存。 */
  grokIdentityCache: { at: number; identity: GrokCliIdentity | null; failed: boolean } | null = null
  /** 在途的 `grok whoami` / `grok about` 探测请求，避免并发重复拉起子进程。 */
  grokIdentityRun: Promise<GrokCliIdentity | null> | null = null
  /** Codex's reset credits as last read; null while it holds none or none were read. */
  resets: PlanResets | null = null
  resetsError: ResetsError | null = null
  resetsRun: Promise<void> | null = null
  resetsReadAt = 0
  resetsRetry: ReturnType<typeof setTimeout> | null = null
  /** Last observed Codex credit coverage state from app-server or wham/usage. */
  codexCreditsState: 'unknown' | 'available' | 'unavailable' = 'unknown'
  codexCreditsObservedAt = 0
  /** True once wham/usage explicitly reported allowed=true with credits covering an exhausted window. */
  codexWhamAllowedObserved = false
  /** Timestamp of the latest official Codex turn that succeeded while an included window was exhausted. */
  codexExtraUsageConfirmedByTurnAt = 0
  /** Cooldown timestamp for background quota refreshes triggered by live Codex turn outcomes. */
  codexTurnRefreshAt = 0
  /** What Cursor's last read left to spend on demand; null when it did not tell. */
  cursorExtraLeft: number | null = null
  /**
   * Set once Cursor refused a turn for its limit, with what was left then: the same money left
   * proves nothing until a turn succeeds or more is there.
   */
  cursorRefused: { left: number | null } | null = null
  /** When each of Cursor's used-up windows was first read so. */
  cursorUsedUpSince = new Map<string, number>()
  /** The models Cursor's Auto pool counts, as last read. */
  cursorAutoModels: string[] | null = null
  optionsRun: Promise<void> | null = null
  /** Queued background options re-read when an account/plan transition occurs mid-start or mid-read. */
  optionsRefreshPending = false
  /** Deferred options refresh while an Antigravity home has active turns or subagents. */
  agyOptionsRefreshPending = false
  /** Allows the next deferred Antigravity options refresh to shrink cached models (e.g. downgrade). */
  agyOptionsAllowShrink = false
  /** True while `readInHiddenSession` is probing Antigravity options/plan so `readPlan` does not schedule a duplicate refresh. */
  agyProbingOptions = false
  /** Last Antigravity quota signature for which a background stale-catalog re-probe was attempted. */
  agyStaleCatalogProbedSignature: string | null = null
  firstOptionsRun: Promise<void> | null = null
  /** Last OpenCode user-config fingerprint reflected in cached options, or null before baseline. */
  openCodeOptionsFingerprint: string | null = null
  /** Last OpenCode project-config fingerprints reflected in cached options, by `pathKey(folder)`. */
  openCodeProjectFingerprints = new Map<string, string | null>()
  /** OpenCode user-config fingerprint captured right before `runtime` launched. */
  openCodeRuntimeFingerprint: string | null = null
  /** OpenCode project-config fingerprints associated with the running `runtime`, by `pathKey`. */
  openCodeRuntimeProjectFingerprints = new Map<string, string | null>()
  /** True when OpenCode config changed while active user sessions prevented restarting its runtime. */
  openCodeRestartPending = false
  /** True when OpenCode credentials changed via Kettu and cached options must be re-read. */
  openCodeOptionsDirty = false
  /** Config probe key already queried on the current runtime while active user sessions stayed open. */
  openCodeProbedFingerprint: string | null = null
  /** Pending idle restart/refresh flush scheduled after active OpenCode sessions end. */
  openCodeIdleFlush: Promise<void> | null = null
  /** Deferred process restart queued when effective proxy changed while sessions were busy. */
  proxyRestartPending = false
  /** Pending idle restart flush triggered once sessions become idle after a proxy change. */
  proxyIdleFlush: Promise<void> | null = null
  /** Monotonic sequence invalidating deferred proxy-guarded sign-out transitions after newer auth updates. */
  proxyAuthGuardSeq = 0
  /** True when an auth or limits failure was suppressed during a proxy outage and should silently refresh on recovery. */
  proxySuppressedAuth = false
  /** Deferred recycle queued when an unhealthy subprocess (e.g. empty-model agy) could not stop yet. */
  unhealthyRestartPending = false
  /** Pending idle recycle flush for an unhealthy subprocess. */
  unhealthyIdleFlush: Promise<void> | null = null
  /** 已反映在缓存模型列表中的 Codex 配置与 model_catalog_json 指纹。 */
  codexOptionsFingerprint: string | null = null
  /** 当前运行中的 Codex app-server 启动前捕获的配置与 model_catalog_json 指纹。 */
  codexRuntimeFingerprint: string | null = null
  /** 外部目录变更时因有运行中会话而延后重启 Codex app-server 的标记。 */
  codexRestartPending = false
  /** 标记 Codex 缓存模型列表已脏，需要在空闲重启后重新读取。 */
  codexOptionsDirty = false
  /** 忙碌期间已探测过的 Codex 指纹，避免在无法重启前重复触发无效刷新。 */
  codexProbedFingerprint: string | null = null
  /** 繁忙会话全部空闲后触发的 Codex 延迟重启与刷新任务。 */
  codexIdleFlush: Promise<void> | null = null
  /** 已反映在缓存模型列表中的 Claude Code 用户配置指纹，建立基线前为 null。 */
  claudeOptionsFingerprint: string | null = null
  /** 已反映在缓存模型列表中的 Claude Code 项目级配置指纹，按 `pathKey(folder)` 索引。 */
  claudeProjectFingerprints = new Map<string, string | null>()
  /** 当前运行中的 Claude Code 连接启动前捕获的用户配置指纹。 */
  claudeRuntimeFingerprint: string | null = null
  /** 当前运行中的 Claude Code 连接启动前解析出的用户配置目录。 */
  claudeRuntimeConfigDir: string | null = null
  /** 与当前运行中的 Claude Code 连接关联的项目级配置指纹，按 `pathKey(folder)` 索引。 */
  claudeRuntimeProjectFingerprints = new Map<string, string | null>()
  /** 外部配置变更时因存在忙碌会话而延后刷新 Claude Code 模型列表的标记。 */
  claudeRefreshPending = false
  /** 外部配置目录变更时因存在活跃会话而延后重启 Claude Code 连接的标记。 */
  claudeRestartPending = false
  /** 标记 Claude Code 缓存模型列表已脏，需要在空闲刷新时重新读取。 */
  claudeOptionsDirty = false
  /** 忙碌期间已处理过的 Claude Code 配置指纹，避免在无法刷新前重复触发探测。 */
  claudeProbedFingerprint: string | null = null
  /** 忙碌会话全部空闲后触发的 Claude Code 延迟刷新任务。 */
  claudeIdleFlush: Promise<void> | null = null
  /** Last observed Hermes `config.yaml` mtime/size fingerprint reflected in cached options. */
  hermesConfigFingerprint: string | null = null
  /** Last observed ZCode `provider_config.json` stat fingerprint reflected in cached options. */
  zcodeConfigFingerprint: string | null = null
  /** Last observed binary/version fingerprint reflected in cached options for generic agents. */
  genericOptionsFingerprint: string | null = null
  /** Timestamp of the last failed or empty stale-options probe for this generic agent. */
  genericOptionsProbedAt = 0
  /** Binary/version fingerprint active at `genericOptionsProbedAt`. */
  genericOptionsProbedFingerprint: string | null = null
  /** Binary/version fingerprint whose runtime reported `unpromptedSessions === false`. */
  genericOptionsUnsupportedFingerprint: string | null = null
  /** Its sessions opening now, each settled once its start has. */
  openings = new Set<Promise<void>>()
  /** The removal of the hidden session that read the options, once its `session/new` answered. */
  optionsRemoval: Promise<void> | null = null
  progress = new TextRing(8 * 1024)
  /** Stderr written during the agent's current or most recent run, reset on each launch. */
  runStderr = new TextRing(16 * 1024)
  /** Active hook invoked when stderr indicates interactive OAuth blocking during `initialize`. */
  onStartAuthPrompt: (() => void) | null = null
  /** Monotonic counter incremented on each launch so stale callbacks never affect a new process. */
  runGeneration = 0
  /** Process currently being force-terminated after a fatal runtime panic or failed liveness probe. */
  terminatingLaunched: AgentRun | null = null
  /** Diagnostic reason attached to the next unexpected exit triggered by unresponsive recovery. */
  unresponsiveReason: string | null = null
  /** Fails the start in progress, which then ends its process; null outside a start. */
  failStart: ((reason: string) => void) | null = null
  /** How many messages the agent's processes have sent. */
  heard = 0
  /** Single-flight liveness probe currently running for this slot's active process. */
  livenessCheck: Promise<boolean> | null = null
  /** Snapshot of the last unexpected agent exit, cleared on the next launch. */
  lastExit: { at: number; info: ExitInfo } | null = null
  /** Snapshot of the last unexpected hosted child exit (for per-session hosted drivers). */
  lastChildExit: { at: number; info: ExitInfo } | null = null
  /** Stops the sign-in in progress; the agent is not stopped for being idle while it runs. */
  signInAbort: AbortController | null = null
  /** The process whose refused sign-in was checked against the Google sign-in agy holds. */
  signInChecked: AgentRun | null = null
  signInCheck: Promise<void> | null = null
  /** The process signed in through Kettu or by its own account, which it may not have stored. */
  authenticatedRun: AgentRun | null = null
  /** The last read of the usage with the agent's stored sign-in found that there is none. */
  storedSignInMissing = false
  /** The key of its `keySignIn` changed, so its next start signs in with it. */
  keySignInPending = false
  /** The method a `sharesSignIn` agent is signed in with, as it and its files show; null unknown. */
  signInMethod: string | null = null
  /** The sign-in method the agent's last answer showed; null when it showed none, or none came. */
  answeredSignIn: string | null = null
  /** An answer of this run showed the agent's sign-in, or that it showed none. */
  signInAnswered = false
  /** The sign-in method the agent's own auth state file named when last read. */
  signInFile: string | null = null
  /** Whether an isolated Antigravity agent currently holds a usable file-backed OAuth token. */
  agyTokenPresent = false
  /** Whether the default Antigravity account uses file-based token storage with a usable local token file. */
  agyUsesFileStorage = false
  /** Observed Google account email for an Antigravity agent (from file token or read-only log). */
  agyEmail: string | null = null
  /** Latest observed local identity fingerprint for the default Antigravity agent. */
  agyIdentityKey: string | null = null
  /** Fingerprint captured on sign-out or before sign-in so pre-logout logs are not resurrected. */
  agyClearedIdentityKey: string | null = null
  /**
   * The Google account the user knows the default Antigravity agent runs on: the first one seen,
   * then each one they signed in to through Kettu or accepted. Null until one is seen.
   */
  agyAcceptedEmail: string | null = null
  /** True after an Antigravity account switch or sign-in until the new plan tier is probed. */
  agyPlanNeedsRefresh = false
  /**
   * Why Antigravity's `/usage` has no numbers for this account: only an administrator-managed
   * Workspace summary, or a refusal for its region. Background reads stop until it is cleared.
   */
  agyLimitsReason: 'administrator-managed' | 'region-unavailable' | null = null
  /** Monotonic epoch incremented on account transitions to drop stale in-flight log/token reads. */
  agyStateEpoch = 0
  /** It refused its account as one of its `movedAccounts`, until a sign-in or session succeeds. */
  accountRefused = false
  idleTimer: ReturnType<typeof setTimeout> | null = null
  progressTimer: ReturnType<typeof setTimeout> | null = null
  lastStatus = ''

  /** 默认智能体的自定义展示名；未设置时为 null，回退为 Harness 原名。 */
  customName: string | null = null

  constructor(
    readonly id: AgentId,
    readonly h: Harness,
    /** An added agent's name and folder; null for the harness's default agent. */
    public added: AddedAgent | null,
  ) {}

  get def(): AgentDefinition {
    return this.h.def
  }

  get name(): string {
    return this.added?.name ?? this.customName ?? this.h.def.name
  }
}

/** Whether the agent runs each session in a process of its own, through the session router. */
function runsPerSession(def: AgentDefinition): boolean {
  return (def.launch.kind === 'binary' || def.launch.kind === 'package') && !!def.launch.perSession
}

// For diagnostics, which stay in English.
function describeExit(info: ExitInfo): string {
  if (info.error) return info.error
  if (info.signal) return `was stopped by ${info.signal}`
  return `exited with code ${info.code}`
}

function exitText(agent: string, info: ExitInfo): string {
  if (info.closed) return t('agent.exit.closed', { agent })
  if (info.error) return t('agent.exit.error', { agent, error: info.error })
  if (info.signal) return t('agent.exit.signal', { agent, signal: info.signal })
  return t('agent.exit.code', { agent, code: String(info.code) })
}

// A signed-out account is not kept: whether it is still signed out shows once the agent runs.
function rememberedEntry(
  slot: Slot,
  officialDisabled = false,
): AgentsFile['agents'][AgentId] | null {
  const account = slot.account?.kind === 'none' ? null : slot.account
  const limits = officialDisabled ? [] : [...slot.limits.values()]
  const balances = officialDisabled ? [] : slot.balances
  const init = slot.initRecord
  const signIn = slot.answeredSignIn
  const acceptedEmail = slot.agyAcceptedEmail
  return account ||
    limits.length > 0 ||
    balances.length > 0 ||
    init ||
    slot.apiKey ||
    signIn ||
    acceptedEmail
    ? {
        account,
        limits,
        ...(balances.length > 0 ? { balances } : {}),
        ...(init ? { init } : {}),
        ...(slot.apiKey ? { apiKey: true } : {}),
        ...(signIn ? { signIn } : {}),
        ...(acceptedEmail ? { acceptedEmail } : {}),
      }
    : null
}

/**
 * The harness's program as its page names it, which one picked in Settings replaces: a binary
 * harness's command, the user's CLI an SDK runs, an npm package's command, which is looked for on
 * PATH, or the package Kettu runs, which is not.
 */
function programOf(def: AgentDefinition): AgentStatus['program'] {
  const { launch } = def
  if (def.cli) return { command: def.cli.command, onPath: true }
  switch (launch.kind) {
    case 'binary':
      return { command: launch.command, onPath: true }
    case 'package':
      return launch.command
        ? { command: launch.command, onPath: true }
        : { command: launch.package, onPath: false }
    case 'uvx':
      return { command: launch.package, onPath: false }
    case 'node-script':
      return null
  }
}

interface OpenCodeProviderSnapshot {
  id: string
  accounts: readonly AgentProvider['accounts'][number][]
}

interface AccountSnapshot {
  signIn: AgentStatus['signIn']
  kind: AgentAccount['kind'] | null
  email: string | null
  label: string | null
  signInMethod: string | null
  /** OpenCode 已连接服务商的结构化身份快照；本进程尚未完成首次读取或非 OpenCode 时为 null。 */
  openCodeProviders: readonly OpenCodeProviderSnapshot[] | null
  isOpenCode: boolean
}

/**
 * 判断两个 OpenCode 服务商账号列表是否代表同一组凭证。
 * `/api/credential` 瞬时失败或服务端跳过凭证表查询时会省略 `active`，缺失的 `active` 不视为账号切换。
 */
function sameOpenCodeAccounts(
  before: readonly AgentProvider['accounts'][number][],
  after: readonly AgentProvider['accounts'][number][],
): boolean {
  if (before.length !== after.length) return false
  return before.every((prev, index) => {
    const next = after[index]!
    if (prev.id !== next.id || prev.method !== next.method || prev.needsAuth !== next.needsAuth) {
      return false
    }
    // 环境变量凭证没有唯一 id，此时 label 即环境变量名；持久化凭证以 id 为准，允许显示名微调。
    if (prev.id === null && prev.label !== next.label) return false
    return prev.active === undefined || next.active === undefined || prev.active === next.active
  })
}

/**
 * 提取 OpenCode 已连接服务商的规范化快照：忽略未连接项及其外部列表顺序波动，按 id 稳定排序。
 */
function openCodeProviderSnapshot(slot: Slot): readonly OpenCodeProviderSnapshot[] | null {
  if (slot.def.id !== 'opencode' || slot.providersReadAt === 0) return null
  return slot.providers
    .map((provider) => ({
      id: provider.id,
      accounts: provider.accounts.filter((account) => !account.needsAuth),
    }))
    .filter((provider) => provider.accounts.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
}

function sameOpenCodeProviders(
  before: readonly OpenCodeProviderSnapshot[],
  after: readonly OpenCodeProviderSnapshot[],
): boolean {
  if (before.length !== after.length) return false
  return before.every((prev, index) => {
    const next = after[index]!
    return prev.id === next.id && sameOpenCodeAccounts(prev.accounts, next.accounts)
  })
}

function sameEmail(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function accountSnapshot(slot: Slot): AccountSnapshot {
  return {
    signIn: slot.signIn,
    kind: slot.account?.kind ?? null,
    email: slot.account?.email ?? null,
    label: slot.account?.label ?? null,
    signInMethod: slot.signInMethod,
    openCodeProviders: openCodeProviderSnapshot(slot),
    isOpenCode: slot.def.id === 'opencode',
  }
}

/**
 * Whether two snapshots represent a real sign-in or account switch rather than an initial
 * discovery or metadata enrichment (such as filling in an email, tier, or expiry).
 */
function accountIdentityChanged(before: AccountSnapshot, after: AccountSnapshot): boolean {
  if (before.signIn !== after.signIn) {
    if (
      (before.signIn === 'signed-in' && after.signIn === 'required') ||
      (before.signIn === 'required' && after.signIn === 'signed-in') ||
      (before.signIn === 'unknown' && after.signIn === 'required')
    ) {
      return true
    }
  }
  if (
    before.signInMethod !== null &&
    after.signInMethod !== null &&
    before.signInMethod !== after.signInMethod
  ) {
    return true
  }
  // OpenCode 统一按已连接服务商的结构化凭证快照判别账号切换，避免首次建基线或外部列表波动落入 external.label 误判。
  if (before.isOpenCode || after.isOpenCode) {
    if (before.openCodeProviders === null || after.openCodeProviders === null) {
      return false
    }
    return !sameOpenCodeProviders(before.openCodeProviders, after.openCodeProviders)
  }
  const beforeKind = before.kind === 'none' ? null : before.kind
  const afterKind = after.kind === 'none' ? null : after.kind
  if (beforeKind !== null && afterKind === null) return true
  if (beforeKind !== null && afterKind !== null && beforeKind !== afterKind) return true
  if (beforeKind !== null && afterKind !== null && beforeKind === afterKind) {
    if (before.email !== null && after.email !== null && before.email !== after.email) return true
    if (beforeKind === 'external' && before.label && after.label && before.label !== after.label) {
      return true
    }
    if (
      beforeKind === 'account' &&
      before.email === null &&
      after.email === null &&
      before.label &&
      after.label &&
      before.label !== OAUTH_ACCOUNT_LABEL &&
      after.label !== OAUTH_ACCOUNT_LABEL &&
      before.label !== after.label
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether a signed-in agent's account changed in a way that can unlock or change its available
 * models (subscription plan/tier change, auth kind switch, or account email switch). Initial
 * discovery (`before === null`), sign-out, and pure metadata enrichment (filling in a previously
 * unset email/tier or resolving a generic OAuth placeholder label) return false.
 */
function accountModelsMayHaveChanged(
  slot: Slot,
  before: AgentAccount | null,
  after: AgentAccount | null,
): boolean {
  if (!before || !after) return false
  if (before.kind === 'none' || after.kind === 'none') return false
  if (before.kind !== after.kind) return true
  if (
    before.label &&
    after.label &&
    before.label !== OAUTH_ACCOUNT_LABEL &&
    before.label !== after.label
  ) {
    return true
  }
  if (before.tier && after.tier && before.tier !== after.tier) return true
  if (
    slot.def.id === 'codex' &&
    before.email !== null &&
    after.email !== null &&
    before.email !== after.email
  ) {
    return true
  }
  return false
}

/**
 * The agent's models go through a gateway, which has no plan: a sign-in it keeps, such as Codex's
 * ChatGPT one under a provider of the user's own, still answers for a plan that holds nothing back.
 */
function throughGateway(slot: Slot): boolean {
  return slot.account?.kind === 'gateway'
}

/** Codex only exposes rate limits for ChatGPT subscriptions, never for API-key accounts. */
function codexWithoutChatGptAuth(slot: Slot): boolean {
  return slot.def.id === 'codex' && slot.account?.kind === 'api_key'
}

/** Claude Code 仅官方订阅账号拥有套餐配额；自定义网关、API key 和第三方云服务商均无套餐配额。 */
function claudeWithoutSubscription(slot: Slot): boolean {
  return (
    slot.def.id === 'claude-code' &&
    slot.account !== null &&
    slot.account.kind !== 'account' &&
    slot.account.kind !== 'none'
  )
}

/** Whether a limits-read error reflects an auth mode that cannot read plan limits until auth changes. */
function isPermanentLimitsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /chatgpt authentication required/i.test(message)
}

/** Whether two effective per-agent proxy decisions produce the same runtime proxy env. */
function sameEffectiveAgentProxy(a: EffectiveAgentProxy, b: EffectiveAgentProxy): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'custom' && b.kind === 'custom') {
    return a.url.trim() === b.url.trim() && a.noProxy.trim() === b.noProxy.trim()
  }
  return true
}

/** Removes inherited ZCode-specific proxy variables before applying an explicit per-agent override. */
function stripZCodeProxyEnv(env: Env, platform: Platform): Env {
  const out: Env = { ...env }
  deleteEnv(out, ZCODE_HTTP_PROXY_VAR, platform)
  deleteEnv(out, ZCODE_NO_PROXY_VAR, platform)
  if (platform !== 'win32') {
    deleteEnv(out, ZCODE_HTTP_PROXY_VAR.toLowerCase(), platform)
    deleteEnv(out, ZCODE_NO_PROXY_VAR.toLowerCase(), platform)
  }
  return out
}

/** A state detection gives a harness that cannot run, for the reason it found. */
function unavailable(state: AgentState): boolean {
  return state === 'not-installed' || state === 'node-missing' || state === 'node-outdated'
}

/**
 * The version that runs: the handshake's, else the program's, else the user's own CLI's or the
 * installed package's, since Grok names none in its handshake.
 */
function runningVersion(slot: Slot): string | null {
  const detection = slot.h.detection
  const available = detection?.state === 'available' ? detection : null
  const adapter = available?.adapter ?? null
  return (
    slot.init?.version ??
    slot.h.binaryVersion ??
    available?.cli?.version ??
    (adapter?.current ?? adapter?.fallback)?.version ??
    null
  )
}

/** 判断两个版本号文本是否指向同一版本（兼容前导 v/V 前缀与普通文本版本）。 */
function isSameVersionText(a: string, b: string): boolean {
  if (a === b) return true
  const na = normalizeVersion(a)
  const nb = normalizeVersion(b)
  return na !== null && nb !== null && na === nb
}

/**
 * 返回上一轮运行缓存的能力，供 Agent 尚未重新初始化时沿用：
 * - Agent 已禁用、已卸载或明确探测为不可用/未安装时，使旧缓存失效；
 * - 检测尚未完成、版本探测未完成/超时或暂时未知时，回退沿用历史 `initRecord` 能力缓存，避免导入列表闪烁；
 * - 仅当明确探测到与历史缓存不同的新版本号时，使旧缓存失效。
 */
function rememberedCapabilities(
  slot: Slot,
  options: { disabled: boolean; uninstalled: boolean },
): RememberedInit['capabilities'] | undefined {
  if (!slot.initRecord || options.disabled || options.uninstalled) return undefined
  const detection = slot.h.detection
  if (detection !== null && detection.state !== 'available') return undefined
  if (detection === null && unavailable(slot.state)) return undefined
  const available = detection?.state === 'available' ? detection : null
  const adapter = available?.adapter ?? null
  // 托管 npm adapter 尚未安装且无可用启动 spec 或用户 CLI 时，视为未安装，旧缓存失效。
  if (adapter && !adapter.current && !adapter.fallback && !available?.spec && !available?.cli) {
    return undefined
  }
  // 有托管 adapter 时以 adapter 版本为准；否则依次回退至已探测 CLI 版本、后台 binary `--version` 或发布版本。
  const version = adapter
    ? ((adapter.current ?? adapter.fallback)?.version ?? null)
    : (available?.cli?.version ?? slot.h.binaryVersion ?? available?.release?.version ?? null)
  if (!version) return slot.initRecord.capabilities
  return isSameVersionText(slot.initRecord.version, version)
    ? slot.initRecord.capabilities
    : undefined
}

function rememberedJson(slot: Slot, officialDisabled = false): string {
  return JSON.stringify(rememberedEntry(slot, officialDisabled))
}

function updateJson(h: Harness): string {
  return JSON.stringify(updateEntry(h))
}

function updateEntry(h: Harness): AgentUpdatesFile['agents'][AgentId] {
  const runs = {
    ...(h.ran ? { ran: h.ran } : {}),
    ...(h.stay ? { stay: h.stay } : {}),
    ...(h.failed ? { failed: h.failed } : {}),
    ...(h.moved ? { moved: h.moved } : {}),
  }
  if (h.attemptedAt === null && Object.keys(runs).length === 0) return undefined
  return {
    checkedAt: h.checkedAt,
    attemptedAt: h.attemptedAt,
    latest: h.latest,
    ...(h.cliLatest ? { cli: h.cliLatest } : {}),
    ...(h.skipped ? { skipped: h.skipped } : {}),
    ...(h.cliSkipped ? { skippedCli: h.cliSkipped } : {}),
    ...runs,
  }
}

type Move = NonNullable<NonNullable<AgentStatus['automatic']>['moved']>

const sameVersion = (a: string, b: string | null | undefined): boolean =>
  !!b && compareVersions(a, b) === 0

/** Whether `command` names the Node.js binary itself (bare name or full path). */
function isNodeBinary(command: string, platform: Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalized = p.basename(command.trim()).toLowerCase()
  return normalized === 'node' || normalized === 'nodejs' || normalized === 'node.exe'
}

/** Whether two executable or script paths normalize to the same path on `platform`. */
function sameCommandPath(a: string, b: string, platform: Platform): boolean {
  const trimmedA = a.trim()
  const trimmedB = b.trim()
  if (trimmedA === trimmedB) return true
  const p = platform === 'win32' ? path.win32 : path.posix
  const normA = p.isAbsolute(trimmedA) ? p.resolve(trimmedA) : p.normalize(trimmedA)
  const normB = p.isAbsolute(trimmedB) ? p.resolve(trimmedB) : p.normalize(trimmedB)
  return platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
}

/** Whether `arg` is already a script path or inline eval flag passed to Node.js. */
function isNodeScriptArg(arg: string, platform: Platform): boolean {
  const trimmed = arg.trim()
  if (trimmed === '-e' || trimmed === '--eval') return true
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.isAbsolute(trimmed) && /\.[cm]?js$/i.test(trimmed)
}

// npm's and pnpm's text shims are small (a few KB even in pnpm 12); a larger file is not one.
const SHIM_LIMIT = 64 * 1024

/**
 * The package file a shim at `file` starts: a pnpm 12 native shim / hard-link sidecar, a POSIX
 * shell script off Windows, or a `.cmd` / `.bat` on Windows. Null for any other file.
 */
async function shimTarget(file: string, platform: Platform): Promise<string | null> {
  // Check pnpm 12 native shim sidecars first: the executable itself is a pnpm binary (> SHIM_LIMIT)
  // or a hard-linked `.exe` on Windows paired with `.pnpm-exe-link-v1-<name>` and `<name>.cmd`.
  const sidecars = pnpmNativeShimSidecars(file, platform)
  if (sidecars) {
    const targetInfo = await stat(sidecars.targetSidecar).catch(() => null)
    if (targetInfo?.isFile() && targetInfo.size <= SHIM_LIMIT) {
      const bytes = await readFile(sidecars.targetSidecar).catch(() => null)
      if (bytes !== null) return decodePnpmNativeShimTarget(bytes, file, platform)
    }
    if (sidecars.exeLinkRecord && sidecars.cmdSibling) {
      const linkInfo = await stat(sidecars.exeLinkRecord).catch(() => null)
      if (linkInfo?.isFile()) {
        const cmdInfo = await stat(sidecars.cmdSibling).catch(() => null)
        if (cmdInfo?.isFile() && cmdInfo.size <= SHIM_LIMIT) {
          const text = await readFile(sidecars.cmdSibling, 'utf8').catch(() => null)
          if (text !== null) return cmdShimTarget(text, sidecars.cmdSibling)
        }
      }
    }
  }
  if (platform === 'win32' && !/\.(?:cmd|bat)$/i.test(file)) return null
  const info = await stat(file).catch(() => null)
  if (!info?.isFile() || info.size > SHIM_LIMIT) return null
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return platform === 'win32' ? cmdShimTarget(text, file) : shellShimTarget(text, file)
}

/**
 * Walks POSIX symlink hops from `found` looking for an intermediate pnpm/yarn/bun global store
 * path before `realpath` dereferences into a shared virtual store (such as pnpm's `store/v11/links`).
 */
async function symlinkGlobalRoute<T extends { global: GlobalInstall | null }>(
  found: string,
  routeOf: (file: string) => T | null,
): Promise<T | null> {
  let current = found
  const visited = new Set<string>()
  for (let hop = 0; hop < 16; hop++) {
    if (visited.has(current)) return null
    visited.add(current)
    const link = await readlink(current).catch(() => null)
    if (!link) return null
    const next = path.posix.resolve(path.posix.dirname(current), link)
    const route = routeOf(next)
    if (
      route?.global &&
      (route.global.manager === 'pnpm' ||
        route.global.manager === 'yarn' ||
        route.global.manager === 'bun')
    ) {
      return route
    }
    current = next
  }
  return null
}

/**
 * The route without its npm prefix when that folder is a project, told by the `package.json` a
 * prefix never has beside its `node_modules`: a global install there would not be the copy that
 * runs.
 */
async function outsideProject<T extends { global: GlobalInstall | null }>(
  route: T,
  platform: Platform,
): Promise<T> {
  const { global } = route
  if (global?.manager !== 'npm' || !global.dir) return route
  const p = platform === 'win32' ? path.win32 : path.posix
  const beside = p.join(global.dir, ...(platform === 'win32' ? [] : ['lib']), 'package.json')
  const project = (await stat(beside).catch(() => null))?.isFile() ?? false
  return project ? { ...route, global: { ...global, dir: null } } : route
}

/**
 * Whether `file` sits directly inside a legacy local npm wrapper folder (such as Claude Code's
 * `~/.claude/local/claude` alongside `package.json` or `node_modules/@anthropic-ai/claude-code`),
 * so version checks follow the npm channel instead of the standalone native binary channel.
 */
async function isLocalNpmWrapper(
  file: string,
  npmPackage: string,
  platform: Platform,
): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dir = p.dirname(file)
  const pkgJsonPath = p.join(dir, 'node_modules', ...npmPackage.split('/'), 'package.json')
  const pkgStat = await stat(pkgJsonPath).catch(() => null)
  if (pkgStat?.isFile()) return true
  const parentPkg = await readFile(p.join(dir, 'package.json'), 'utf8').catch(() => null)
  if (!parentPkg) return false
  try {
    const parsed = JSON.parse(parentPkg) as {
      dependencies?: Record<string, unknown>
      optionalDependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    return Boolean(
      parsed.dependencies?.[npmPackage] ??
      parsed.optionalDependencies?.[npmPackage] ??
      parsed.devDependencies?.[npmPackage],
    )
  } catch {
    return false
  }
}

/** Whether `file` resides inside Claude Code's legacy `~/.claude/local` wrapper directory. */
function isLegacyClaudeLocalPath(file: string, home: string, platform: Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.join(home, '.claude', 'local')
  const normFile = platform === 'win32' ? file.toLowerCase().replaceAll('\\', '/') : file
  const normBase = platform === 'win32' ? base.toLowerCase().replaceAll('\\', '/') : base
  return normFile.startsWith(normBase.endsWith('/') ? normBase : `${normBase}/`)
}

/** An archive the registry gives no SHA-256 for, which only the user's click installs. */
function unhashed(target: TargetRelease): boolean {
  return target.kind === 'archive' && !target.entry.sha256
}

/** Whether two updates name the same adapter and CLI versions. */
function sameUpdate(a: AgentUpdate | null, b: AgentUpdate | null): boolean {
  return !!a && !!b && a.adapterVersion === b.adapterVersion && a.cliVersion === b.cliVersion
}

/**
 * A default agent is registered when the user added it. The fake agent exists only in development
 * builds and is on unless it was removed.
 */
function registeredByDefault(harnessId: HarnessId, agents: HostSettings['agents']): boolean {
  const enabled = agents[harnessId]?.enabled
  return enabled === true || (AUTO_AGENT_HARNESSES.includes(harnessId) && enabled !== false)
}

export class AgentManager {
  private readonly harnesses = new Map<HarnessId, Harness>()
  private readonly slots = new Map<AgentId, Slot>()
  /** Processes their stop did not end, kept listed and reaped at quit until they exit. */
  private readonly givenUp = new Map<AgentRun, Slot>()
  private readonly timings: AgentTimings
  private detected: Promise<void> | null = null
  private lastAuthCommands = '[]'
  private updateCheck: Promise<UpdateCheck> | null = null
  private updateCheckAll = false
  private updateAbort: AbortController | null = null
  private updateTimer: ReturnType<typeof setTimeout> | null = null
  private updateChecksScheduled = false
  private registryReadsScheduled = false
  /** The Registry read the timer started, which turning the checks off stops. */
  private scheduledRead: AbortController | null = null
  /** The user checked by hand since the checks were turned off, so what that found shows. */
  private checkedByHand = false
  private registryTimer: ReturnType<typeof setTimeout> | null = null
  /** The Registry's listing as last read, live or from disk; null until one is. */
  private listing: RegistryAgents | null = null
  private listingRead: Promise<string | null> | null = null
  private listingReadAt: number | null = null
  private readonly bundled: BundledVersions
  /** The manifest this build bundles, once verified; null when it bundles none. */
  private readonly bundledManifest: HarnessManifest | null
  /** The manifest as last read from the download service, live or from disk; null until one is. */
  private readManifest: HarnessManifest | null = null
  private manifestReadAt: number | null = null
  private limitsTimer: ReturnType<typeof setInterval> | null = null
  private openCodeWatchEnabled = false
  private readonly openCodeWatchers = new Map<AgentId, () => void>()
  /** 待在微任务中补刷配额的 Antigravity 目录映射，记录是否需在空闲后主动跟进刷新。 */
  private readonly deferredLimitsHomes = new Map<
    string,
    { triggerFresh: boolean; becameIdle: boolean }
  >()
  private stopped = false
  private readonly cliVersions: CliVersions
  private readonly agyLogin = new AntigravityLoginManager()
  /** The update command for each harness's user program, and what it was worked out for. */
  private readonly cliCommands = new Map<Harness, string>()
  private readonly cliCommandKeys = new Map<Harness, string>()
  /** npm's configuration for the install window, by the keys asked, until the next redetect. */
  private readonly npmConfigs = new Map<string, Promise<NpmConfig | null>>()
  /** The host's requests to the internet, through the agents' proxy as it is at each one. */
  private readonly net: Fetch
  hooks: AgentSessionHooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  constructor(private readonly deps: AgentManagerDeps) {
    this.timings = { ...AGENT_TIMINGS, ...deps.timings }
    this.net = proxyFetch(() => deps.env.agentEnv(), deps.platform)
    this.bundled = deps.bundled ?? BUNDLED
    const bundledManifest = this.bundled.manifest
      ? verifyManifest(this.bundled.manifest, 0, this.manifestKeys)
      : null
    if (bundledManifest && !bundledManifest.ok) {
      deps.diagnostics.log(
        'warn',
        `The bundled harness manifest is not used: ${bundledManifest.reason}`,
      )
    }
    this.bundledManifest = bundledManifest?.ok ? bundledManifest.manifest : null
    this.cliVersions =
      deps.cliVersions ??
      new CliVersions({
        platform: deps.platform,
        ...(deps.isDesktopApp ? { isDesktopApp: deps.isDesktopApp } : {}),
      })
    for (const def of deps.catalog) {
      const h = new Harness(def)
      this.harnesses.set(def.id, h)
      this.slots.set(def.id, new Slot(def.id, h, null))
    }
    this.syncAgents(deps.settings().addedAgents, deps.settings().agents)
  }

  has(agentId: AgentId): boolean {
    const slot = this.slots.get(agentId)
    return !!slot && (!!slot.added || registeredByDefault(slot.def.id, this.deps.settings().agents))
  }

  private registeredSlot(agentId: AgentId): Slot {
    if (!this.has(agentId)) throw new HostError('agent_unavailable', t('agent.removed'))
    return this.slot(agentId)
  }

  /** Whether the user turned the agent off: it keeps everything but never starts. */
  isDisabled(agentId: AgentId): boolean {
    return this.deps.settings().disabledAgents.includes(agentId)
  }

  /** Rejects with `agent_unavailable` while the agent is turned off. */
  assertEnabled(agentId: AgentId): void {
    if (!this.isDisabled(agentId)) return
    throw new HostError('agent_unavailable', t('agent.disabled', { agent: this.name(agentId) }), {
      agentId,
    })
  }

  /** The agent's name; a removed agent's sessions name its harness. */
  name(agentId: AgentId): string {
    return (
      this.slots.get(agentId)?.name ?? this.harnesses.get(harnessOf(agentId))?.def.name ?? agentId
    )
  }

  /** The agents of a harness, its default agent first. */
  private agentsOf(h: Harness): Slot[] {
    return [...this.slots.values()].filter((slot) => slot.h === h)
  }

  /**
   * 同步新增智能体槽位（创建新槽位、移除已删槽位），并同步默认智能体的自定义展示名。
   * 返回被移除的智能体 id，由宿主关闭其关联会话。
   */
  private syncAgents(
    added: readonly AddedAgent[],
    agents: HostSettings['agents'] = this.deps.settings().agents,
  ): AgentId[] {
    const removed: AgentId[] = []
    for (const slot of [...this.slots.values()]) {
      if (!slot.added) {
        slot.customName = agents[slot.def.id]?.name ?? null
        continue
      }
      const now = added.find((agent) => agent.id === slot.id)
      if (now) {
        slot.added = now
        continue
      }
      this.slots.delete(slot.id)
      removed.push(slot.id)
    }
    for (const agent of added) {
      if (this.slots.has(agent.id)) continue
      const h = this.harnesses.get(harnessOf(agent.id))
      // An agent of a harness this build does not have stays in the settings, unlisted.
      if (!h || !carriesAgents(h.def)) continue
      const slot = new Slot(agent.id, h, agent)
      if (h.detection) {
        slot.state = h.detection.state
        slot.detail = h.detection.state === 'available' ? null : h.detection.detail
      }
      this.slots.set(agent.id, slot)
    }
    return removed
  }

  mcpServersByName(agentId: AgentId): boolean {
    return this.slots.get(agentId)?.def.mcpServersByName ?? false
  }

  toolGateway(agentId: AgentId): boolean {
    return this.slots.get(agentId)?.def.toolGateway ?? false
  }

  /** How Kettu's server lists its tools to the agent, by how its harness declares MCP tools. */
  toolListing(agentId: AgentId): ToolListing {
    const def = this.slots.get(agentId)?.def
    if (def?.toolGateway) return 'core'
    return def?.defersMcpTools ? 'all' : 'core'
  }

  private slot(agentId: AgentId): Slot {
    const slot = this.slots.get(agentId)
    if (!slot) throw invalidParams(t('agent.unknown', { agent: agentId }))
    return slot
  }

  /** The harness's default agent, whose folder detection, installs and updates run with. */
  private home(h: Harness): Slot {
    return this.slot(h.def.id)
  }

  // Detection.

  /** The first detection pass, after the environment resolves; agents.list waits for it. */
  detectAll(): Promise<void> {
    this.detected ??= (async () => {
      await this.deps.env.ready()
      await Promise.all([...this.harnesses.values()].map((h) => this.detect(h)))
      this.noteStartMoves()
    })()
    return this.detected
  }

  private detect(h: Harness): Promise<void> {
    const run = this.runDetect(h).finally(() => {
      if (h.detecting === run) h.detecting = null
    })
    h.detecting = run
    return run
  }

  private async runDetect(h: Harness): Promise<void> {
    const platform = this.deps.platform
    const harnessSettings = this.deps.settings().agents[h.def.id]
    const configuredBinaryPath = harnessSettings?.binaryPath ?? null
    const env = this.deps.env.agentEnv()
    const node = this.deps.env.nodeProbe()
    const isExecutable = (file: string): Promise<boolean> => isExecutableFile(file, platform)
    const uninstalled = harnessSettings?.uninstalled === true
    let effective: Detection
    let installedCli: string | null = null
    let plans: InstallPlan[]
    let route: {
      method: ProgramMethod | null
      global: GlobalInstall | null
      brewCask: string | null
      externallyManaged: boolean
      otherManager?: string
    } = {
      method: null,
      global: null,
      brewCask: null,
      externallyManaged: false,
    }
    const installable = hasBuild(h.def, platform) ? h.def.installs : undefined
    if (uninstalled) {
      // Never probe or execute binaries for an uninstalled harness, even if a stale binaryPath
      // remains in settings.json; only compute filesystem-only install plans.
      // 展示层与状态详情统一按普通“未安装”表述，不区分曾经是否卸载过。
      effective = installable
        ? {
            state: 'not-installed',
            detail: t('agent.notInstalled', { agent: h.def.name }),
            reason: { kind: 'not-installed' },
          }
        : noVersion(h.def)
      plans = installable
        ? await installPlans(installable, {
            platform,
            archive: this.archiveToInstall(h),
            env,
            npm: node.npmPath,
            root: this.deps.adaptersDir,
            agentId: h.def.id,
            isExecutable,
          })
        : []
    } else {
      const detection = await (this.deps.detect ?? detectAgent)(h.def, {
        platform,
        env,
        nodeRuntime: this.deps.nodeRuntime,
        binaryOverride: harnessSettings?.binaryPath ?? null,
        node,
        adaptersDir: this.deps.adaptersDir,
        sessionRouterPath: this.deps.sessionRouterPath ?? null,
        versions: this.versionChoice(h),
        manifestRule: this.rule(h),
        isExecutable,
        ...(this.deps.isDesktopApp ? { isDesktopApp: this.deps.isDesktopApp } : {}),
        probeCli: (program, cliEnv, words, options) =>
          this.askVersion(program, cliEnv, words, options),
      })
      const adapter = detection.state === 'available' ? detection.adapter : null
      const running = adapter?.current ?? adapter?.fallback
      const log = (level: 'info' | 'warn' | 'error', message: string): void =>
        this.deps.diagnostics.log(level, message)
      ;[installedCli, plans, route] = await Promise.all([
        running ? readCliVersion(h.def.id, running.dir, log) : null,
        installable
          ? installPlans(installable, {
              platform,
              archive: this.archiveToInstall(h),
              env,
              npm: node.npmPath,
              root: this.deps.adaptersDir,
              agentId: h.def.id,
              isExecutable,
            })
          : [],
        this.cliMethod(h, detection, env, node),
      ])
      effective = detection
    }
    h.detection = effective
    h.detectedBinaryPath = configuredBinaryPath
    h.installedCli = installedCli
    h.installPlans = plans
    h.cliMethod = route.method
    h.cliGlobal = route.global
    h.cliBrewCask = route.brewCask
    h.cliExternallyManaged = route.externallyManaged
    h.cliOtherManager = route.otherManager ?? null
    // A binary agent's own version is asked in the background, so detection never waits for it.
    // A routed program's launch command is the runtime the router runs on, not the program.
    const program =
      h.def.launch.kind === 'binary' && effective.state === 'available'
        ? binaryProgramOf(h.def, effective)
        : null
    if (program !== h.binaryProgram) {
      h.binaryProgram = program
      h.binaryVersion = null
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    const alreadyProbedVersion =
      !!program && effective.cli?.path === program && !!effective.cli.version
    if (alreadyProbedVersion) {
      h.binaryVersion = effective.cli!.version
      h.binaryVersionFailure = null
      h.binaryVersionAsked = null
    }
    for (const slot of this.agentsOf(h)) {
      // A running, installing, failed or recovering agent keeps its lifecycle state.
      const idle = !slot.launched && !slot.starting && !h.installing && slot.state !== 'failed'
      if (idle) {
        slot.state = effective.state
        slot.detail = effective.state === 'available' ? null : effective.detail
      }
    }
    if (!uninstalled && h.def.id === 'glm') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.readGlmSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'zcode') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.readZCodeSignIn(slot)
      }
    }
    if (!uninstalled && h.def.id === 'antigravity') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.readSignInMethod(slot)
      }
    }
    if (!uninstalled && h.def.id === 'claude-code' && effective.state === 'available') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.syncClaudeConfiguredAccount(slot)
      }
    }
    if (!uninstalled && h.def.id === 'codex' && effective.state === 'available') {
      for (const slot of this.agentsOf(h)) {
        if (this.has(slot.id)) await this.syncCodexConfiguredAccount(slot)
      }
    }
    this.emit(this.home(h))
    if (program && !alreadyProbedVersion) {
      const spec = effective.state === 'available' ? effective.spec : null
      const launchArgs = h.def.launch.kind === 'binary' ? h.def.launch.args : []
      const displayArgs = spec?.display.args ?? []
      const trimAt = displayArgs.length - launchArgs.length
      const runnerWords =
        spec &&
        spec.display.command !== program &&
        trimAt > 0 &&
        launchArgs.every((word, index) => displayArgs[trimAt + index] === word)
          ? displayArgs.slice(0, trimAt)
          : undefined
      const probeCommand = runnerWords && spec ? spec.display.command : program
      const probeEnv = runnerWords && spec ? { ...env, ...spec.display.env } : env
      h.binaryVersionAsked = this.askBinaryVersion(h, program, probeCommand, probeEnv, runnerWords)
    }
  }

  /**
   * How the user's own CLI, or a binary harness's program, was installed, and the package
   * manager's global install it lies in, if any.
   */
  private async cliMethod(
    h: Harness,
    detection: Detection,
    env: Env,
    node: Pick<NodeProbe, 'nodePath' | 'nodeVersion'> | null = null,
  ): Promise<{
    method: ProgramMethod | null
    global: GlobalInstall | null
    brewCask: string | null
    externallyManaged: boolean
    otherManager?: string
  }> {
    const none = { method: null, global: null, brewCask: null, externallyManaged: false }
    if (detection.cliCustomLauncher) return none
    const { platform } = this.deps
    const installs = { ...h.def.installs }
    installs.npm ??= this.programPackage(h) ?? undefined
    const found =
      detection.cli?.path ??
      (h.def.launch.kind === 'binary' && detection.state === 'available'
        ? (binaryProgramOf(h.def, detection) ?? undefined)
        : undefined)
    if (!found) return none
    const xdgDataHome = getEnv(env, 'XDG_DATA_HOME', platform)?.trim() || undefined
    const routeOf = (file: string) => {
      const method = installMethodOf(installs, file, {
        platform,
        home: os.homedir(),
        ...(xdgDataHome ? { xdgDataHome } : {}),
      })
      if (!method) return null
      const global = packageGlobalInstallOf(installs, file, platform)
      const brewCask = method === 'brew' ? brewCaskOf(installs, file, platform) : null
      return {
        method,
        global: global?.manager === method ? global : null,
        brewCask,
        externallyManaged: false,
      }
    }
    const resolveReal =
      platform === 'win32' && this.deps.windowsNvmProxy?.fs
        ? this.deps.windowsNvmProxy.fs.realpath
        : realpath
    const real = await resolveReal(found).catch(() => found)
    for (const file of [found, real]) {
      const otherManager = otherManagerOf(installs, file, platform)
      if (otherManager) return { ...none, otherManager }
    }
    const foundIsSymlink = (await lstat(found).catch(() => null))?.isSymbolicLink() ?? false
    // Check package-manager shims first so a pnpm/Windows shim living under ~/.local/bin keeps its
    // package-manager method instead of falling into a script fallback folder. On POSIX, pnpm
    // resolves `$0` through symlinks before anchoring relative targets, so inspect `real` first
    // when `found` itself is a symlink; on Windows `%~dp0` follows the invoked path first.
    const shimCandidates =
      !foundIsSymlink || real === found
        ? [found]
        : platform === 'win32'
          ? [found, real]
          : [real, found]
    for (const candidate of shimCandidates) {
      const target = await shimTarget(candidate, platform)
      if (!target) continue
      const realTarget = await resolveReal(target).catch(() => target)
      const otherManager = otherManagerOf(installs, realTarget, platform)
      if (otherManager) return { ...none, otherManager }
      const fromShim = routeOf(target) ?? routeOf(realTarget)
      if (fromShim) return outsideProject(fromShim, platform)
    }
    if (platform !== 'win32' && foundIsSymlink) {
      const fromSymlinkGlobal = await symlinkGlobalRoute(found, routeOf)
      if (fromSymlinkGlobal) return fromSymlinkGlobal
    }
    const direct = routeOf(real)
    if (direct) return outsideProject(direct, platform)
    if (platform === 'win32') {
      const nvmProxyTarget = await resolveWindowsNvmProxyTarget(real, {
        found,
        env,
        node: node ?? this.deps.env.nodeProbe(),
        ...this.deps.windowsNvmProxy,
      })
      if (nvmProxyTarget) {
        const fromNvmProxy =
          routeOf(nvmProxyTarget) ??
          routeOf(await resolveReal(nvmProxyTarget).catch(() => nvmProxyTarget))
        if (fromNvmProxy) return fromNvmProxy
      }
    }
    const managedRoot =
      detection.state === 'available'
        ? detection.spec?.env?.CODEX_MANAGED_PACKAGE_ROOT?.trim() || null
        : null
    if (managedRoot) {
      const p = platform === 'win32' ? path.win32 : path.posix
      const fromRoot = routeOf(p.join(managedRoot, 'package.json'))
      if (fromRoot) return fromRoot
    }
    if (installs.npm && (await isLocalNpmWrapper(real, installs.npm, platform))) {
      return { method: 'npm', global: null, brewCask: null, externallyManaged: false }
    }
    const externallyManaged =
      isAppManagedBinaryPath(found, platform) || isAppManagedBinaryPath(real, platform)
    return { method: null, global: null, brewCask: null, externallyManaged }
  }

  /**
   * The npm package of the harness's own program, which npm, pnpm, bun or yarn may have installed
   * globally: its vendor's npm route, or a package harness's own package.
   */
  private programPackage(h: Harness): string | null {
    const { installs, launch } = h.def
    return installs?.npm ?? (launch.kind === 'package' ? launch.package : null)
  }

  /** A program's `--version` answer: the test's probe, or the cache the CLIs are asked through. */
  private askVersion(
    program: string,
    env: Env,
    words?: readonly string[],
    options?: CliProbeOptions,
  ): Promise<CliVersion> {
    return this.deps.probeCli
      ? this.deps.probeCli(program, env, words, options)
      : this.cliVersions.probe(program, env, words, options)
  }

  /**
   * A binary agent's version from `--version`, asked in the background as detection finds the
   * program: Settings shows it before the agent starts, and `initialize` reports its own after.
   */
  private async askBinaryVersion(
    h: Harness,
    program: string,
    probeCommand: string,
    env: Env,
    words?: readonly string[],
  ): Promise<void> {
    let answer: CliVersion
    try {
      answer = await this.askVersion(probeCommand, env, words)
    } catch (error) {
      answer = { error: (error as Error).message }
    }
    // A detection that moved on to another program has asked its own version.
    if (h.binaryProgram !== program) return
    if ('error' in answer) {
      h.binaryVersion = null
      // The same failure is logged once, however often detection asks again.
      if (h.binaryVersionFailure !== answer.error) {
        h.binaryVersionFailure = answer.error
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not read its version: ${answer.error}`,
        )
      }
    } else {
      const prevVersion = h.binaryVersion
      h.binaryVersion = answer.version
      h.binaryVersionFailure = null
      if (prevVersion !== answer.version) {
        const hasCached = this.agentsOf(h).some(
          (slot) => this.has(slot.id) && this.hooks.optionsKnown(slot.id),
        )
        if (hasCached) void this.refreshStaleConfigOptions()
      }
    }
    this.emit(this.home(h))
  }

  async list(): Promise<AgentStatus[]> {
    await this.detectAll()
    // Re-evaluate configured third-party gateway accounts from local config files so edits to
    // Claude settings.json or Codex config.toml clear stale sign-in state on reconnect or list.
    const configuredChecks: Promise<unknown>[] = []
    for (const slot of this.slots.values()) {
      if (
        !this.has(slot.id) ||
        this.isDisabled(slot.id) ||
        slot.h.detection?.state !== 'available'
      ) {
        continue
      }
      if (
        slot.def.id === 'claude-code' &&
        (slot.signIn === 'required' ||
          slot.account === null ||
          slot.account.kind === 'none' ||
          (slot.account.kind === 'account' &&
            !slot.claudeTokenIdentityAuthoritative &&
            (slot.account.email !== null || slot.account.tier !== undefined)))
      ) {
        configuredChecks.push(this.syncClaudeConfiguredAccount(slot))
      } else if (
        slot.def.id === 'codex' &&
        (!slot.runtime ||
          slot.signIn === 'required' ||
          slot.signIn === 'unknown' ||
          slot.account === null ||
          slot.account.kind === 'none')
      ) {
        configuredChecks.push(this.syncCodexConfiguredAccount(slot))
      }
    }
    if (configuredChecks.length > 0) await Promise.all(configuredChecks)
    void this.refreshStaleConfigOptions()
    return this.statuses()
  }

  /**
   * The harnesses whose user program the last detection found, in catalog order; call after
   * `detectAll`.
   */
  userPrograms(): HarnessId[] {
    return [...this.harnesses.values()]
      .filter((h) => !!h.detection && userProgramFound(h.def, h.detection, this.deps.adaptersDir))
      .map((h) => h.def.id)
  }

  /**
   * Detects `harnesses` again and waits for each binary program's `--version` answer, so callers
   * that report versions or compare them against updates see what is on disk now.
   */
  private async refreshHarnesses(
    harnesses: readonly Harness[],
    clearCache: boolean,
  ): Promise<void> {
    if (clearCache) this.cliVersions.clear()
    await Promise.all(harnesses.map((h) => this.detect(h)))
    await Promise.all(harnesses.map((h) => h.binaryVersionAsked))
  }

  async check(agentId?: AgentId): Promise<AgentStatus[]> {
    await this.detectAll()
    const harnesses = agentId ? [this.slot(agentId).h] : [...this.harnesses.values()]
    await this.refreshHarnesses(harnesses, true)
    return this.statuses()
  }

  async reloadEnvironment(): Promise<AgentStatus[]> {
    await this.deps.env.reload()
    return this.redetect()
  }

  /** Detects every harness again in the environment as it is now. */
  async redetect(): Promise<AgentStatus[]> {
    this.npmConfigs.clear()
    await this.refreshHarnesses([...this.harnesses.values()], true)
    // A recovered login shell or reloaded environment may reveal checkable harnesses that were
    // absent at startup, so re-evaluate the update check timer when background checks are active.
    if (this.updateChecksScheduled && !this.stopped) {
      if (this.updateTimer) clearTimeout(this.updateTimer)
      this.updateTimer = null
      this.scheduleUpdateChecks()
    }
    if (this.openCodeWatchEnabled && !this.stopped) this.syncOpenCodeWatchers()
    return this.statuses()
  }

  /**
   * Agents were added, renamed or removed, or a program was picked: sync the slots and detect the
   * affected harnesses again. The environment already carries each agent's folder. Returns the
   * agents removed.
   */
  async settingsChanged(previous: HostSettings, next: HostSettings): Promise<AgentId[]> {
    const previousSlots = new Map(this.slots)
    const removed = this.syncAgents(next.addedAgents, next.agents)
    for (const h of this.harnesses.values()) {
      const before = registeredByDefault(h.def.id, previous.agents)
      const after = registeredByDefault(h.def.id, next.agents)
      if (before && !after) removed.push(h.def.id)
      // A newly added default instance shows at once; its slot already exists for the harness.
      else if (!before && after) {
        const home = this.home(h)
        if (h.def.id === 'glm') await this.readGlmSignIn(home)
        if (h.def.id === 'zcode') await this.readZCodeSignIn(home)
        if (h.def.id === 'claude-code') await this.syncClaudeConfiguredAccount(home)
        if (h.def.id === 'codex') await this.syncCodexConfiguredAccount(home)
        this.emit(home)
      }
    }
    await Promise.all(
      removed.map(async (agentId) => {
        this.agyLogin.cancel(agentId)
        const slot = previousSlots.get(agentId)
        if (slot) await Promise.all([this.stopProcess(slot), this.cancelAntigravityUsage(slot)])
      }),
    )
    for (const agentId of removed) this.deps.removed?.(agentId)
    // Refresh file-backed token state for newly added or reconfigured accounts.
    for (const added of next.addedAgents) {
      const slot = this.slots.get(added.id)
      if (!slot) continue
      const prev = previous.addedAgents.find((item) => item.id === added.id)
      if (
        slot.def.id === 'antigravity' &&
        (!prev || prev.configDir !== added.configDir || prev.sharedConfig !== added.sharedConfig)
      ) {
        void this.readSignInMethod(slot)
        this.emit(slot)
      } else if (slot.def.id === 'claude-code' && (!prev || prev.configDir !== added.configDir)) {
        await this.syncClaudeConfiguredAccount(slot)
      } else if (slot.def.id === 'codex' && (!prev || prev.configDir !== added.configDir)) {
        await this.syncCodexConfiguredAccount(slot)
      } else if (slot.def.id === 'zcode' && (!prev || prev.configDir !== added.configDir)) {
        slot.zcodeConfigFingerprint = null
        await this.readZCodeSignIn(slot)
      }
    }
    // Turning an agent off stops its process and deletes nothing.
    const turnedOff = next.disabledAgents.filter((id) => !previous.disabledAgents.includes(id))
    await Promise.all(
      turnedOff.map(async (agentId) => {
        const slot = this.slots.get(agentId)
        if (slot) await Promise.all([this.stopProcess(slot), this.cancelAntigravityUsage(slot)])
      }),
    )
    // Recycle idle processes (and defer busy ones) whose effective proxy changed so the next start
    // picks up the new proxy environment without interrupting running turns.
    const removedOrOff = new Set<AgentId>([...removed, ...turnedOff])
    const proxyChangedSlots = [...this.slots.values()].filter((slot) => {
      if (removedOrOff.has(slot.id) || this.isDisabled(slot.id)) return false
      const beforeProxy = resolveEffectiveAgentProxy(
        previous.proxy,
        previous.agentProxies?.[slot.id],
      )
      const afterProxy = resolveEffectiveAgentProxy(next.proxy, next.agentProxies?.[slot.id])
      return !sameEffectiveAgentProxy(beforeProxy, afterProxy)
    })
    await Promise.all(proxyChangedSlots.map((slot) => this.reconcileProxyRuntime(slot)))
    // A default agent's folder from before agents could be added can only be cleared, which
    // gives its account, limits and prepared session back to the harness's default folder.
    for (const h of this.harnesses.values()) {
      if (!h.def.configVariable) continue
      if (previous.agents[h.def.id]?.configDir === next.agents[h.def.id]?.configDir) continue
      const slot = this.home(h)
      slot.account = null
      slot.limits.clear()
      this.hooks.configChanged(slot.id)
    }
    // Turned on again, automatic updates take the target from the version the user moved to.
    const automatic = [...this.harnesses.values()].filter(
      (h) =>
        previous.agents[h.def.id]?.autoUpdate === false &&
        next.agents[h.def.id]?.autoUpdate !== false,
    )
    for (const h of automatic) h.stay = null
    // Detecting again rewrites each idle agent's guidance in the new language.
    const changed = [...this.harnesses.values()].filter(
      (h) =>
        previous.locale !== next.locale ||
        previous.agents[h.def.id]?.binaryPath !== next.agents[h.def.id]?.binaryPath ||
        previous.agents[h.def.id]?.configDir !== next.agents[h.def.id]?.configDir ||
        previous.agents[h.def.id]?.uninstalled !== next.agents[h.def.id]?.uninstalled ||
        previous.agents[h.def.id]?.autoUpdate !== next.agents[h.def.id]?.autoUpdate,
    )
    await Promise.all(changed.map((h) => this.detect(h)))
    for (const h of automatic) void this.autoUpdate(h)
    // The manifest in force changes with whether the download service may be asked.
    if (previous.downloadService !== next.downloadService) {
      if (!next.downloadService) void this.followTargets()
      else if (this.updateChecksOn()) void this.readListing()
    }
    if ((previous.checkAgentUpdates !== false) !== (next.checkAgentUpdates !== false)) {
      this.updateChecksSwitched()
    }
    // A rename or a switch for Kettu's server shows in the status; the switch changes what a
    // start gets, and waits for the next one.
    for (const slot of this.slots.values()) this.emit(slot)
    if (this.openCodeWatchEnabled && !this.stopped) this.syncOpenCodeWatchers()
    return removed
  }

  // Lifecycle.

  runtime(agentId: AgentId): AgentRuntime | null {
    const slot = this.slots.get(agentId)
    return slot && this.has(agentId) && !this.isDisabled(agentId) && !slot.stopping
      ? slot.runtime
      : null
  }

  /**
   * 标记指定 Agent 当前运行实例及历史能力缓存不支持省略 `cwd` 的跨目录会话列表，
   * 并广播最新状态与持久化缓存，避免导入弹窗反复触发上游参数错误。
   */
  markListAllSessionsUnsupported(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    let changed = false
    if (slot.runtime && slot.runtime.init.capabilities.listAllSessions !== false) {
      slot.runtime.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.init && slot.init.capabilities.listAllSessions !== false) {
      slot.init.capabilities.listAllSessions = false
      changed = true
    }
    if (slot.initRecord && slot.initRecord.capabilities.listAllSessions !== false) {
      slot.initRecord = {
        ...slot.initRecord,
        capabilities: { ...slot.initRecord.capabilities, listAllSessions: false },
      }
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /** Starts the agent if needed; rejects with `agent_unavailable` when it cannot run. */
  async ensureReady(agentId: AgentId): Promise<AgentRuntime> {
    // A session keeps its agent, which may have been removed since.
    const slot = this.registeredSlot(agentId)
    this.assertEnabled(agentId)
    const { h } = slot
    await this.detectAll()
    if (slot.stopping) await slot.stopping
    if (h.installing) await h.installing.catch(() => {})
    this.registeredSlot(agentId)
    this.assertEnabled(agentId)
    if (slot.runtime && !slot.runtime.connection.isClosed) return slot.runtime
    if (slot.runtime?.connection.isClosed) {
      if (slot.stopping) await slot.stopping
      else await this.stopProcess(slot)
      this.registeredSlot(agentId)
      this.assertEnabled(agentId)
      if (slot.runtime?.connection.isClosed) slot.runtime = null
      if (slot.runtime) return slot.runtime
    }
    if (slot.starting) return slot.starting
    if (slot.state === 'failed') {
      throw new HostError(
        'agent_unavailable',
        slot.detail ?? t('agent.failedToStart', { agent: slot.name }),
        { agentId, state: 'failed' },
      )
    }
    if (h.detection?.state !== 'available' || (await this.chosenLeft(h))) await this.detect(h)
    const detection = h.detection
    if (detection?.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
        {
          agentId,
          state: detection?.state ?? 'not-installed',
          reason: detection?.reason ?? { kind: 'not-installed' },
        },
      )
    }
    if (!detection.spec && !installsOnStart(h.def, detection.adapter)) {
      // Kettu's own copy is gone, and a start no longer installs it unasked.
      throw new HostError('agent_unavailable', t('agent.notInstalled', { agent: slot.name }), {
        agentId,
        state: 'not-installed',
        reason: { kind: 'not-installed' } satisfies HarnessReason,
      })
    }
    return this.start(slot, detection.spec)
  }

  /** Whether the program picked in Settings has gone since it was detected, as after an update. */
  private async chosenLeft(h: Harness): Promise<boolean> {
    const chosen = this.deps.settings().agents[h.def.id]?.binaryPath
    if (!chosen || h.detection?.state !== 'available') return false
    return (await fileState(h.detection.movedBinary?.to ?? chosen)) === 'gone'
  }

  /**
   * Launches `spec`, or installs the adapter first when it is null. A new version that does not
   * start gives way to the install that ran before it.
   */
  private async start(slot: Slot, spec: LaunchSpec | null): Promise<AgentRuntime> {
    const run = (async () => {
      const chosen = spec ?? (await this.installPackage(slot))
      slot.protocol = preferredProtocol(
        slot.def,
        this.programVersion(slot.h, chosen),
        this.programRule(slot.h),
        slot.preferredFailed,
      )
      try {
        return await this.launch(slot, chosen)
      } catch (error) {
        if (this.leavePreferred(slot, error, chosen)) return this.launch(slot, chosen)
        const previous = await this.fallBack(slot, chosen, error)
        if (!previous) throw error
        return this.launch(slot, previous)
      }
    })()
    slot.starting = run
    try {
      const runtime = await run
      this.ranVersion(slot)
      this.cleanUpVersions(slot)
      this.sessionsChanged(slot.id)
      return runtime
    } catch (error) {
      const message = (error as Error).message
      // A start the quit or explicit stop cancelled did not fail either.
      if (
        error instanceof InstallCancelled ||
        isSpawnRetryAbortedError(error) ||
        this.stopped ||
        !this.has(slot.id)
      ) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.emit(slot)
        throw new HostError('agent_unavailable', message, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      // The SDK it just installed needs a newer CLI than the user's: that is not a failure.
      const detection = slot.h.detection
      if (detection && detection.state !== 'available') {
        slot.state = detection.state
        slot.detail = detection.detail
        this.emit(slot)
        throw new HostError('agent_unavailable', detection.detail, {
          agentId: slot.id,
          state: slot.state,
        })
      }
      this.recordFailure(slot)
      slot.state = 'failed'
      slot.detail = message
      this.emit(slot)
      throw new HostError('agent_unavailable', slot.detail ?? message, {
        agentId: slot.id,
        state: slot.state,
      })
    } finally {
      slot.starting = null
    }
  }

  /**
   * The version of the program a start runs: as detection read it from the user's program, or of
   * Kettu's own install of a package, which the `spec` it launches names. Null while unknown.
   */
  private programVersion(h: Harness, spec: LaunchSpec | null = null): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const installed = h.def.launch.kind === 'package' ? (spec?.version ?? null) : null
    return detection.cli?.version ?? h.binaryVersion ?? installed
  }

  /**
   * When a start over the harness's preferred interface fails, the agent starts over its
   * definition's protocol instead, and keeps to it while its program stays that version. False
   * when the start that failed already ran on the definition's protocol.
   */
  private leavePreferred(slot: Slot, error: unknown, spec: LaunchSpec): boolean {
    if (slot.protocol === null) return false
    if (
      error instanceof InstallCancelled ||
      isSpawnRetryAbortedError(error) ||
      this.stopped ||
      !this.has(slot.id)
    ) {
      return false
    }
    slot.preferredFailed = this.programVersion(slot.h, spec)
    slot.protocol = null
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `its own interface did not start: ${(error as Error).message}`,
    )
    return true
  }

  /**
   * When a version of Kettu's own install that never ran fails to start, the install a start runs
   * without it runs instead, and that version is not taken again until the target moves on. Null
   * when no other install is there, so the start fails as any other.
   */
  private async fallBack(slot: Slot, spec: LaunchSpec, error: unknown): Promise<LaunchSpec | null> {
    const { h } = slot
    const { version } = spec
    if (
      error instanceof InstallCancelled ||
      isSpawnRetryAbortedError(error) ||
      this.stopped ||
      !this.has(slot.id)
    ) {
      return null
    }
    if (!version || (h.ran !== null && compareVersions(version, h.ran) === 0)) return null
    const before = h.failed
    h.failed = { version, reason: (error as Error).message }
    await this.detect(h)
    const detection = h.detection
    const next = detection?.state === 'available' ? detection.spec : null
    if (!next?.version || compareVersions(next.version, version) === 0) {
      h.failed = before
      await this.detect(h)
      return null
    }
    this.deps.diagnostics.event(
      slot.id,
      'fall back',
      `${version} did not start; ${next.version} runs`,
    )
    return next
  }

  /**
   * Notes the version of Kettu's own install a start ran, once it answered. A version that failed
   * before is forgiven once it or a newer one runs.
   */
  private ranVersion(slot: Slot): void {
    const { h } = slot
    const version = slot.launchSpec?.version
    if (!version || version === h.ran) return
    h.ran = version
    if (h.failed && compareVersions(version, h.failed.version) >= 0) h.failed = null
    this.emit(slot)
  }

  /** The environment the agent's process starts in. */
  private startEnv(slot: Slot): Env {
    // Tells the bridge of an entry Kettu wrote into the agent's own file that this is one of
    // Kettu's sessions, which hands the server itself.
    const base = { ...this.deps.env.agentEnv(slot.id), KETTU_MCP_SESSION: '1' }
    const launchEnv = this.deps.launchEnv?.(slot.id, base) ?? base
    if (slot.def.id === 'antigravity') {
      if (slot.added) {
        const keep = new Set<string>(Object.keys(slot.def.addedEnv ?? {}))
        const keyVar = slot.def.keySignIn?.variable
        if (keyVar && this.deps.envKeyIsSet?.(slot.id, keyVar) === true) {
          keep.add(keyVar)
        }
        return sanitizeAgyIsolatedEnv(launchEnv, this.deps.platform, keep)
      }
      return stripAgyFileTokenEnv(launchEnv, this.deps.platform)
    }
    if (slot.def.id === 'zcode') {
      // Map standard proxy vars to ZCODE_HTTP_PROXY / ZCODE_NO_PROXY; clear inherited ZCODE_*
      // proxy vars first when the user set an explicit per-agent proxy override.
      const override = this.deps.settings().agentProxies?.[slot.id]
      const zcodeEnv =
        override && override.mode !== 'follow'
          ? stripZCodeProxyEnv(launchEnv, this.deps.platform)
          : launchEnv
      return applyZCodeEnvCompat(zcodeEnv, this.deps.platform)
    }
    return slot.added && slot.def.addedEnv ? { ...launchEnv, ...slot.def.addedEnv } : launchEnv
  }

  private async launch(slot: Slot, spec: LaunchSpec): Promise<AgentRuntime> {
    const { diagnostics } = this.deps
    const agentId = slot.id
    // A program picked in Settings is asked its version in the background, and a driver that
    // goes by the version would take one not answered yet for the oldest.
    if (
      (this.driver(slot).kind === 'hosted' && !slot.h.detection?.cli) ||
      (slot.def.id === 'antigravity' && slot.added)
    ) {
      await slot.h.binaryVersionAsked
    }
    if (slot.def.id === 'antigravity' && slot.added) {
      const knownVersion = this.programVersion(slot.h, spec)
      if (knownVersion && !supportsAgyIsolation(knownVersion)) {
        throw new HostError(
          'agent_unavailable',
          t('agent.agyIsolationTooOld', {
            version: knownVersion,
            minVersion: AGY_ISOLATION_MIN_VERSION,
          }),
        )
      }
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await mkdir(p.join(slot.added.configDir, '.gemini', 'antigravity-cli'), {
        recursive: true,
        mode: 0o700,
      })
      if (slot.added.sharedConfig) {
        await ensureSharedAgyConfig(slot.added.configDir, { platform: this.deps.platform })
      }
    }
    const baseEnv = this.startEnv(slot)
    const env =
      protocolFor(slot.def, this.deps, slot.protocol) === 'codex-app-server'
        ? await withCodexOriginator(baseEnv, {
            platform: this.deps.platform,
            specEnv: spec.env,
          })
        : baseEnv
    // Read before the process runs: a changed key stops a running one, which waits for this start.
    // The agent itself reads its key only for its first model request, so it never has an older one.
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot)
    this.registeredSlot(agentId)
    this.assertEnabled(agentId)
    if (this.stopped) throw new Error(t('agent.hostStopping', { agent: slot.name }))
    const mergedStartEnv = spec.env ? { ...env, ...spec.env } : env
    const geminiSavedAuth =
      slot.def.id === 'gemini'
        ? await inspectGeminiSavedAuth({
            env: mergedStartEnv,
            home: this.ownHome(slot),
            platform: this.deps.platform,
          })
        : null
    if (geminiSavedAuth && !geminiSavedAuth.ok) {
      this.authRequired(slot.id, { credentialExpired: geminiSavedAuth.reason === 'expired' })
      throw agentError(geminiOAuthAuthError(geminiSavedAuth.reason))
    }
    slot.state = 'starting'
    slot.detail = null
    slot.progress.clear()
    slot.runStderr.clear()
    slot.lastExit = null
    slot.lastChildExit = null
    slot.intentionalStop = false
    slot.terminatingLaunched = null
    slot.unresponsiveReason = null
    slot.livenessCheck = null
    slot.launchSpec = spec
    slot.launchConfig = this.configIn(slot, env)
    this.emit(slot)
    diagnostics.event(agentId, 'start', formatCommand(spec.display, this.deps.platform))
    const folderConfigOff = await this.folderConfigOff(slot, env)
    const folderConfigOffArgs = this.folderConfigOffArgs(slot, spec)
    const openCodeStartEnv = mergedStartEnv
    const openCodeStartSnapshot =
      slot.def.id === 'opencode'
        ? await fingerprintOpenCodeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
          })
        : null
    const codexStartSnapshot =
      slot.def.id === 'codex'
        ? await fingerprintCodexCatalog(env, {
            platform: this.deps.platform,
            home: this.openCodeHome(openCodeStartEnv),
            specEnv: spec.env,
          })
        : null
    const claudeStartSnapshot =
      slot.def.id === 'claude-code'
        ? await fingerprintClaudeUserConfig({
            getEnv: (name) => getEnv(openCodeStartEnv, name, this.deps.platform),
            home: this.openCodeHome(openCodeStartEnv),
            platform: this.deps.platform,
            chosen: this.chosenFolder(slot),
          })
        : null
    const launchAbort = new AbortController()
    slot.launchAbort = launchAbort
    const driver = this.driver(slot)
    const launcherHandlesRetry =
      driver.kind === 'process' && typeof this.deps.launcher.launchAsync === 'function'
    const retryDelays = launcherHandlesRetry ? [] : this.timings.spawnRetryDelaysMs
    const maxAttempts = retryDelays.length + 1
    const geminiUnverifiedOAuth =
      geminiSavedAuth?.ok === true && geminiSavedAuth.localOAuthUnverified === true
    const timeoutMs = geminiUnverifiedOAuth
      ? Math.min(this.timings.initializeMs, GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS)
      : this.timings.initializeMs

    try {
      for (let attempt = 0; ; attempt++) {
        this.registeredSlot(agentId)
        this.assertEnabled(agentId)
        if (this.stopped || launchAbort.signal.aborted) {
          throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
            cause: launchAbort.signal.reason,
          })
        }

        let launched: AgentRun
        let connection: AgentConnection
        try {
          const connected = await this.connect(
            slot,
            spec,
            env,
            folderConfigOff,
            folderConfigOffArgs,
            launchAbort.signal,
          )
          launched = connected.launched
          connection = connected.connection
        } catch (error) {
          if (isSpawnRetryAbortedError(error)) throw error
          const busyCode = transientSpawnBusyCode(error)
          if (busyCode && (this.stopped || launchAbort.signal.aborted)) {
            throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
              cause: launchAbort.signal.reason,
            })
          }
          if (
            busyCode &&
            attempt < retryDelays.length &&
            this.has(agentId) &&
            !this.isDisabled(agentId)
          ) {
            const delayMs = retryDelays[attempt]!
            diagnostics.event(
              agentId,
              'spawn retry',
              `${busyCode} (attempt ${attempt + 1}/${maxAttempts}, retrying in ${delayMs}ms)`,
            )
            const waited = await sleepWithAbort(delayMs, launchAbort.signal)
            if (!waited || this.stopped || launchAbort.signal.aborted) {
              throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
                cause: launchAbort.signal.reason,
              })
            }
            continue
          }
          throw error
        }

        if (launcherHandlesRetry && slot.launchAbort === launchAbort) {
          slot.launchAbort = null
        }

        let exitedInfo: ExitInfo | null = null
        const exitedPromise = launched.exited.then((info) => {
          exitedInfo = info
          this.onExit(slot, launched, connection, info)
          return info
        })

        const abort = new AbortController()
        let timer: ReturnType<typeof setTimeout> | null = null
        let started: AgentRuntime | null = null
        const lost = new Promise<never>((_, reject) => {
          slot.failStart = (reason) =>
            reject(new Error(t('agent.startUnresponsive', { agent: slot.name, reason })))
        })
        lost.catch(() => {})
        try {
          const failExited = (info: ExitInfo): never => {
            const tail = slot.progress.lastLines(3).join(' ')
            const exit = exitText(slot.name, info)
            throw new Error(`${t('agent.exitedBeforeReady', { exit })}${tail ? ` ${tail}` : ''}`)
          }
          const init = launched.hasExited
            ? await exitedPromise.then(failExited)
            : await Promise.race([
                connection.initialize(this.deps.appVersion, abort.signal),
                new Promise<never>((_, reject) => {
                  if (slot.def.id === 'gemini') {
                    slot.onStartAuthPrompt = () => {
                      abort.abort()
                      reject(geminiOAuthAuthError('missing'))
                    }
                  }
                  timer = setTimeout(() => {
                    abort.abort()
                    reject(
                      geminiUnverifiedOAuth
                        ? geminiOAuthAuthError('missing')
                        : new Error(
                            t('agent.initializeTimeout', {
                              agent: slot.name,
                              seconds: String(timeoutMs / 1000),
                            }),
                          ),
                    )
                  }, timeoutMs)
                }),
                exitedPromise.then(failExited),
                lost,
              ])
          if (slot.launchAbort === launchAbort) slot.launchAbort = null
          this.registeredSlot(agentId)
          if (
            slot.def.id === 'antigravity' &&
            slot.added &&
            init.version &&
            !supportsAgyIsolation(init.version)
          ) {
            throw new HostError(
              'agent_unavailable',
              t('agent.agyIsolationTooOld', {
                version: init.version,
                minVersion: AGY_ISOLATION_MIN_VERSION,
              }),
            )
          }
          const runtime: AgentRuntime = {
            agentId,
            connection,
            init,
            kettu: this.kettuOn(agentId),
            used: (turn, sessionId) => this.deps.hiddenUsage?.(agentId, turn, sessionId),
          }
          started = runtime
          slot.init = init
          // The state file keeps booleans; how an agent titles its sessions comes with `initialize`.
          const remembered: Partial<AgentInit['capabilities']> = { ...init.capabilities }
          delete remembered.ownTitles
          // 握手本身不返回 version 时回退到已探测到的运行版本，避免重启后丢失能力缓存。
          const rememberedVersion = init.version ?? runningVersion(slot)
          slot.initRecord = rememberedVersion
            ? { version: rememberedVersion, capabilities: remembered }
            : null
          slot.runtime = runtime
          slot.proxyRestartPending = false
          slot.unhealthyRestartPending = false
          if (openCodeStartSnapshot) {
            slot.openCodeRuntimeFingerprint = openCodeStartSnapshot.fingerprint
            slot.openCodeRuntimeProjectFingerprints.clear()
            slot.openCodeRestartPending = false
            slot.openCodeProbedFingerprint = null
          }
          if (codexStartSnapshot) {
            slot.codexRuntimeFingerprint = codexStartSnapshot.fingerprint
            slot.codexRestartPending = false
            slot.codexProbedFingerprint = null
          }
          if (claudeStartSnapshot) {
            slot.claudeRuntimeFingerprint = claudeStartSnapshot.fingerprint
            slot.claudeRuntimeConfigDir = claudeStartSnapshot.configDir
            slot.claudeRuntimeProjectFingerprints.clear()
            slot.claudeRefreshPending = false
            slot.claudeRestartPending = false
            slot.claudeProbedFingerprint = null
          }
          slot.state = 'ready'
          slot.detail = null
          if (init.capabilities.authStatus && connection.readAuthStatus) {
            const reading = connection.readAuthStatus().catch((error: unknown) => {
              diagnostics.log(
                'warn',
                `${slot.name}: auth/status failed: ${(error as Error).message}`,
              )
            })
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'grok') {
            const reading = this.readGrokSignIn(slot, connection, init, false).catch(
              (error: unknown) => {
                diagnostics.log(
                  'warn',
                  `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
                )
              },
            )
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
            const reading = this.readCodebuddySignIn(slot, connection).catch((error: unknown) => {
              diagnostics.log(
                'warn',
                `${slot.name}: its user info read failed: ${(error as Error).message}`,
              )
            })
            await this.awaitAccount(slot, connection, reading, lost)
          }
          if (slot.def.id === 'zcode') {
            await this.readZCodeSignIn(slot)
          }
          await Promise.race([lost, this.signInWithKey(slot, connection, init, env)])
          // A read only logs that the agent went away under it.
          if (launched.hasExited) await exitedPromise.then(failExited)
          if (connection.isClosed) {
            throw new AgentRequestError('closed', 'The agent connection closed')
          }
          void this.readSignInMethod(slot)
          diagnostics.event(agentId, 'ready', init.version ?? undefined)
          this.emit(slot)
          if (slot.optionsRefreshPending) {
            slot.optionsRefreshPending = false
            this.scheduleOptionsRefresh(slot)
          }
          return runtime
        } catch (error) {
          slot.intentionalStop = true
          connection.close()
          const info = await launched.stop(this.tools())
          if (!launched.hasExited) this.letGo(slot, launched, info)
          if (slot.launched === launched) slot.launched = null
          const exit = exitedInfo ?? info
          if (started) {
            if (slot.runtime === started) slot.runtime = null
            this.clearOpenCodeRuntimeState(slot)
            this.clearCodexRuntimeState(slot)
            this.clearClaudeRuntimeState(slot)
            // `ensureReady` hands the runtime out while the account is read, so sessions may hold it.
            if (!this.stopped && this.hooks.liveSessions(agentId) > 0) {
              this.hooks.agentExited(agentId, { ...exit, error: (error as Error).message })
            }
          }
          const busyCode =
            transientSpawnBusyCode(error) ??
            transientSpawnBusyFailureCode(exit.errorCode, exit.error)
          if (busyCode && (this.stopped || launchAbort.signal.aborted)) {
            throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
              cause: launchAbort.signal.reason,
            })
          }
          if (
            busyCode &&
            attempt < retryDelays.length &&
            this.has(agentId) &&
            !this.isDisabled(agentId)
          ) {
            const delayMs = retryDelays[attempt]!
            diagnostics.event(
              agentId,
              'spawn retry',
              `${busyCode} (attempt ${attempt + 1}/${maxAttempts}, retrying in ${delayMs}ms)`,
            )
            slot.intentionalStop = false
            slot.terminatingLaunched = null
            slot.unresponsiveReason = null
            slot.livenessCheck = null
            slot.progress.clear()
            slot.runStderr.clear()
            const waited = await sleepWithAbort(delayMs, launchAbort.signal)
            if (!waited || this.stopped || launchAbort.signal.aborted) {
              throw new SpawnRetryAbortedError(t('agent.hostStopping', { agent: slot.name }), {
                cause: launchAbort.signal.reason,
              })
            }
            continue
          }
          if (error instanceof AgentRequestError && error.kind === 'auth_required') {
            if (await this.checkProxyUnreachable(slot.id, error)) {
              slot.proxySuppressedAuth = true
              throw new HostError('agent_error', agentError(error).message)
            }
            this.authRequired(slot.id, {
              credentialExpired: /\bexpired\b/i.test(error.message),
              error,
            })
            throw agentError(error)
          }
          this.noteNetworkError(slot.id, error)
          throw error instanceof AgentRequestError
            ? new Error(t('agent.initializeFailed', { agent: slot.name, reason: error.message }))
            : error
        } finally {
          slot.onStartAuthPrompt = null
          slot.failStart = null
          if (timer) clearTimeout(timer)
        }
      }
    } finally {
      if (slot.launchAbort === launchAbort) slot.launchAbort = null
    }
  }

  /**
   * Waits during a start for `reading`, a read of the account that never rejects. Rejects when the
   * agent no longer answers; one that still does, only slowly, starts without its account, which
   * the read applies once it is answered.
   */
  private async awaitAccount(
    slot: Slot,
    connection: AgentConnection,
    reading: Promise<unknown>,
    lost: Promise<never>,
  ): Promise<void> {
    const ms = this.timings.accountReadMs
    // Without a probe, only a whole wait with no message at all shows that the agent is gone, so
    // one that sent something in the first wait gets a second.
    for (let wait = 0; wait < 2; wait++) {
      const { heard } = slot
      let timer: ReturnType<typeof setTimeout> | undefined
      const answered = await Promise.race([
        lost,
        reading.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), ms)
        }),
      ]).finally(() => clearTimeout(timer))
      if (answered) return
      const probe = connection.probeLiveness?.().catch(() => true)
      const alive = probe ? await Promise.race([lost, probe]) : slot.heard !== heard
      if (!alive) {
        throw new Error(
          t('agent.accountReadTimeout', { agent: slot.name, seconds: String(ms / 1000) }),
        )
      }
      if (probe) break
    }
    this.deps.diagnostics.log(
      'warn',
      `${slot.name}: its account read is slow; starting without waiting for it`,
    )
  }

  restoreConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    legacy?: unknown,
  ): ConfigOption[] {
    // Removed added agents no longer have their own slot; fall back to the harness slot so
    // stored threads remain readable without throwing Unknown agent.
    const slot = this.slots.get(agentId) ?? this.slots.get(harnessOf(agentId))
    if (!slot) return [...config]
    const restored = this.driver(slot).restoreConfig?.(config, legacy, agentId) ?? [...config]
    if (slot.def.id === 'pi' && !piPermissionModesEnabled(this.deps.settings())) {
      const origin =
        typeof legacy === 'object' && legacy !== null && 'origin' in legacy
          ? (legacy as { origin?: unknown }).origin
          : undefined
      const enforced = origin === 'routine' || origin === 'task' || origin === 'bot_work'
      if (!enforced) return restored.filter((option) => option.category !== 'mode')
    }
    return restored
  }

  private driver(slot: Slot): AgentDriver {
    return driverOf(slot.def, this.deps, slot.protocol)
  }

  /**
   * Resolves the CLI executable from a harness detection when compatible with the running spec:
   * - package/library harnesses (e.g. Claude Code) require the same loaded SDK entry (`spec.command`)
   * - binary harnesses (e.g. Pi, ZCode) require matching launch args and env so swapping the
   *   executable path alone stays valid without a full agent restart.
   */
  private detectedCli(
    slot: Slot,
    spec: LaunchSpec,
    detection: Detection | null,
  ):
    | { ok: true; path: string }
    | {
        ok: false
        needsRestart: boolean
        keepStarted?: boolean
        found: string | null
        reason: string
      } {
    const { h } = slot
    if (detection?.state !== 'available') {
      return {
        ok: false,
        needsRestart: false,
        found: null,
        reason: detection?.detail ?? t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const detectedSpec = detection.spec ?? detection.adapter?.fallback?.spec ?? null
    if (slot.def.launch.kind === 'binary') {
      const found = detectedSpec?.command?.trim() || null
      if (
        found &&
        detectedSpec &&
        sameStringList(detectedSpec.args, spec.args) &&
        sameStringRecord(detectedSpec.env, spec.env)
      ) {
        return { ok: true, path: found }
      }
      return {
        ok: false,
        needsRestart: found !== null,
        found,
        reason: found
          ? t('agent.cliRestart', { agent: h.def.name, path: found })
          : t('agent.notAvailable', { agent: slot.name }),
      }
    }
    const found =
      detectedSpec?.cli?.trim() ||
      detection.cli?.path?.trim() ||
      (h.def.cli?.variable && detectedSpec?.env
        ? getEnv(detectedSpec.env, h.def.cli.variable, this.deps.platform)?.trim() || null
        : null)
    // A CLI that needs another install of the SDK than the running one cannot be swapped in.
    if (found && detectedSpec?.command === spec.command) {
      return { ok: true, path: found }
    }
    // An available package detection with no separate CLI path (e.g. bundled/env-injected CLI)
    // stays on the started executable while it remains on disk.
    if (!found && detectedSpec?.command === spec.command) {
      return {
        ok: false,
        needsRestart: false,
        keepStarted: true,
        found: null,
        reason: t('agent.notAvailable', { agent: slot.name }),
      }
    }
    return {
      ok: false,
      needsRestart: found !== null,
      found,
      reason: found
        ? t('agent.cliRestart', { agent: h.def.name, path: found })
        : t('agent.notAvailable', { agent: slot.name }),
    }
  }

  /**
   * A hosted agent's user CLI to start a process with: follows the harness's latest detected
   * program (so changing `binaryPath` in Settings takes effect on new sessions without restarting
   * running ones), or re-detects if the target disappeared or settings changed. Concurrent starts
   * share one detection.
   */
  private currentCli(slot: Slot, spec: LaunchSpec): (started: string) => Promise<string> {
    let finding: Promise<string> | null = null
    return async (started) => {
      const { h } = slot
      if (h.detecting) await h.detecting
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      const detectionStale =
        h.detection !== null &&
        h.detectedBinaryPath !== undefined &&
        h.detectedBinaryPath !== configuredBinary
      if (!detectionStale && h.detection !== null) {
        const resolved = this.detectedCli(slot, spec, h.detection)
        if (resolved.ok && (await isExecutableFile(resolved.path, this.deps.platform))) {
          if (resolved.path !== started) {
            this.deps.diagnostics.event(slot.id, 'cli changed', `${started} -> ${resolved.path}`)
          }
          return resolved.path
        }
        // Keep running on the loaded SDK when only the SDK package updated in the background and
        // the CLI path itself did not change, or when the detection carries no external CLI path.
        if (
          !resolved.ok &&
          slot.def.launch.kind === 'package' &&
          ((resolved.needsRestart && resolved.found === started) || resolved.keepStarted) &&
          (await isExecutableFile(started, this.deps.platform))
        ) {
          return started
        }
      } else if (!detectionStale && h.detection === null && !configuredBinary) {
        if (await isExecutableFile(started, this.deps.platform)) return started
      }
      finding ??= this.findCliAgain(slot, spec, started).finally(() => (finding = null))
      return finding
    }
  }

  private async findCliAgain(slot: Slot, spec: LaunchSpec, previous: string): Promise<string> {
    const { h } = slot
    this.cliVersions.clear()
    await this.detect(h)
    const resolved = this.detectedCli(slot, spec, h.detection)
    if (resolved.ok) {
      if (resolved.path !== previous) {
        const stillThere = await isExecutableFile(previous, this.deps.platform)
        this.deps.diagnostics.event(
          slot.id,
          stillThere ? 'cli changed' : 'cli moved',
          stillThere
            ? `${previous} -> ${resolved.path}`
            : `${previous} is gone; ${resolved.path} runs`,
        )
      }
      return resolved.path
    }
    if (
      slot.def.launch.kind === 'package' &&
      ((resolved.needsRestart && resolved.found === previous) || resolved.keepStarted) &&
      (await isExecutableFile(previous, this.deps.platform))
    ) {
      return previous
    }
    const stillThere = await isExecutableFile(previous, this.deps.platform)
    const reason = h.detection?.state === 'available' ? null : h.detection?.reason
    // The picked program's own words already say that it is gone.
    const saysGone = reason?.kind === 'cannot-run' && !!reason.missing
    throw new AgentRequestError(
      'agent_error',
      stillThere || saysGone
        ? resolved.reason
        : t('agent.cliGone', { agent: h.def.name, path: previous, reason: resolved.reason }),
    )
  }

  /**
   * Starts the agent through its protocol's driver: over the stdio of the process the launcher
   * spawns, or as a run in the host whose processes are recorded and stopped as the agent's own.
   */
  /** What turns the folder's own config off for an `acp-folders` agent, its files written first. */
  private async folderConfigOff(slot: Slot, env: Env): Promise<Record<string, string> | null> {
    const off = slot.def.folderConfigOff
    if (!off) return null
    if (typeof off !== 'function') return { ...off }
    const dir = path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
    return off(dir, env, this.deps.platform)
  }

  /**
   * The launch arguments that turn the folder's own config off, unless the program is known to be
   * older than the version that takes them, which would refuse to start with them.
   */
  private folderConfigOffArgs(slot: Slot, spec: LaunchSpec): string[] | null {
    const off = slot.def.folderConfigOffArgs
    if (!off) return null
    const version = spec.version ?? slot.h.detection?.cli?.version ?? slot.h.binaryVersion
    return version && !versionAtLeast(version, off.since) ? null : [...off.args]
  }

  private async connect(
    slot: Slot,
    spec: LaunchSpec,
    env: Env,
    folderConfigOff: Record<string, string> | null = null,
    folderConfigOffArgs: string[] | null = null,
    launchSignal?: AbortSignal,
  ): Promise<{ launched: AgentRun; connection: AgentConnection }> {
    const driver = this.driver(slot)
    const home = this.ownHome(slot)
    const generation = ++slot.runGeneration
    const context = {
      def: slot.def,
      hooks: this.connectionHooks(slot, generation),
      spec,
      env,
      platform: this.deps.platform,
      ...(home ? { home } : {}),
    }
    if (driver.kind === 'process') {
      const folder = this.folderArgs(slot)
      const run = folder.length > 0 ? { ...spec, args: [...spec.args, ...folder] } : spec
      const output: LaunchOutput = {
        stderr: (text) => this.onStderr(slot, text, generation),
        event: (event, detail) => this.deps.diagnostics.event(slot.id, event, detail),
      }
      const launched = this.deps.launcher.launchAsync
        ? await this.deps.launcher.launchAsync(slot.def, run, env, output, launchSignal)
        : this.deps.launcher.launch(slot.def, run, env, output)
      slot.launched = launched
      if (launched.pid !== null) {
        this.deps.trees?.launched({ pid: launched.pid, startedAt: launched.startedAt })
      }
      this.emitProcesses()
      return {
        launched,
        connection: driver.connect(launched.transport, {
          ...context,
          ...(launched.pid !== null
            ? { process: { pid: launched.pid, startedAt: launched.startedAt } }
            : {}),
        }),
      }
    }
    const run = new HostedRun(this.deps.platform, this.hostedHooks(slot))
    slot.launched = run
    // A harness that takes its folder with a flag gets it on every process a driver starts.
    const folder = this.folderArgs(slot)
    let connection: AgentConnection
    try {
      connection = driver.connect({
        ...context,
        spec: folder.length > 0 ? { ...spec, args: [...spec.args, ...folder] } : spec,
        env,
        platform: this.deps.platform,
        spawn: run.spawn,
        currentCli: this.currentCli(slot, spec),
        cliVersion: slot.h.detection?.cli?.version ?? slot.h.binaryVersion,
        kettuDir: path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id),
        nodeRuntime: this.deps.nodeRuntime,
        clineHostPath: this.deps.clineHostPath ?? null,
        ...(this.deps.claudeSettingsDir ? { claudeSettingsDir: this.deps.claudeSettingsDir } : {}),
        ...(this.deps.providerRunsDir ? { providerRuns: this.deps.providerRunsDir } : {}),
        ...(folderConfigOff ? { folderConfigOff } : {}),
        ...(folderConfigOffArgs ? { folderConfigOffArgs } : {}),
        piPermissionModes: () => piPermissionModesEnabled(this.deps.settings()),
      })
    } catch (error) {
      slot.launched = null
      throw error
    }
    run.attach(connection)
    return { launched: run, connection }
  }

  /** How a run in the host records and stops the processes it spawns, as the agent's own. */
  private hostedHooks(slot: Slot): HostedRunHooks {
    const { diagnostics } = this.deps
    const agentId = slot.id
    return {
      stderr: (text) => this.onStderr(slot, text),
      event: (event, detail) => diagnostics.event(agentId, event, detail),
      spawned: (child) => {
        if (child.pid !== null) {
          this.deps.trees?.launched({ pid: child.pid, startedAt: child.startedAt })
        }
        this.emitProcesses()
      },
      exited: (child, info, aborted) => {
        if (
          !slot.intentionalStop &&
          !aborted &&
          (info.code !== 0 || info.signal !== null || info.error !== undefined)
        ) {
          slot.lastChildExit = { at: Date.now(), info }
        }
        void this.reapTree(slot, child)
        this.givenUp.delete(child)
        this.emitProcesses()
      },
      stop: (child, tools) => this.stopChild(slot, child, tools),
    }
  }

  /** Stops a process a run in the host spawned as `stopProcess` stops an agent's own. */
  private async stopChild(slot: Slot, child: SpawnedAgent, tools: ToolOptions): Promise<void> {
    await this.noteTree(child)
    const info = await child.stop(tools)
    if (!child.hasExited) {
      const { diagnostics } = this.deps
      diagnostics.event(slot.id, 'stop failed', describeExit(info))
      diagnostics.log('warn', `A process ${slot.name} ran did not stop: ${describeExit(info)}`)
      this.givenUp.set(child, slot)
      this.emitProcesses()
    }
    await this.reapTree(slot, child)
  }

  /** The agent's process, or the processes its run in the host spawned. */
  private processesOf(slot: Slot): AgentRun[] {
    const { launched } = slot
    if (!launched) return []
    return launched instanceof HostedRun ? launched.children : [launched]
  }

  private onExit(
    slot: Slot,
    launched: AgentRun,
    connection: AgentConnection,
    info: ExitInfo,
  ): void {
    const agentId = slot.id
    this.deps.diagnostics.event(agentId, 'exit', describeExit(info))
    void this.reapTree(slot, launched)
    connection.close()
    if (this.givenUp.delete(launched)) {
      this.emitProcesses()
      // Only while the agent runs, since launchSpec also matches a start that failed initialize.
      if (!this.stopped && !this.givenUpRuns(slot) && slot.runtime) this.cleanUpVersions(slot)
    }
    if (slot.launched !== launched) return
    slot.launched = null
    slot.runtime = null
    slot.terminatingLaunched = null
    slot.livenessCheck = null
    const unresponsiveReason = slot.unresponsiveReason
    slot.unresponsiveReason = null
    this.clearOpenCodeRuntimeState(slot)
    this.clearCodexRuntimeState(slot)
    this.clearClaudeRuntimeState(slot)
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    if (!slot.starting) {
      slot.optionsRefreshPending = false
      slot.agyOptionsRefreshPending = false
    }
    this.emitProcesses()
    if (slot.intentionalStop || slot.starting) {
      // A stop we asked for, or a start that failed and reports itself.
      if (!slot.starting) {
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = null
        this.emit(slot)
      }
      return
    }
    const exitInfo: ExitInfo =
      unresponsiveReason && !info.error ? { ...info, error: unresponsiveReason } : info
    // Nothing restarts it: its sessions go back to closed, and the next one used starts it.
    slot.lastExit = { at: Date.now(), info: exitInfo }
    this.hooks.agentExited(agentId, exitInfo)
    if (this.recordFailure(slot)) {
      slot.state = 'failed'
      slot.detail = t('agent.stoppedTooOften', {
        detail: t('agent.exited', { exit: exitText(slot.name, exitInfo) }),
        count: this.timings.maxFailures,
      })
    } else {
      slot.state = slot.h.detection?.state ?? 'available'
      slot.detail = null
    }
    this.emit(slot)
  }

  private recordFailure(slot: Slot): boolean {
    const now = Date.now()
    slot.failures = slot.failures.filter((at) => now - at < this.timings.failureWindowMs)
    slot.failures.push(now)
    return slot.failures.length >= this.timings.maxFailures
  }

  // Adapter installs.

  /**
   * Installs the pinned adapter, or the version asked for, and returns how to run the install a
   * start now picks. When the pinned one fails and an older version is installed, returns that one
   * instead and says so in the status. Another agent of the harness that starts meanwhile waits
   * for this install rather than run its own.
   */
  private async installPackage(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean } = {},
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (h.packageInstall && request.version === undefined) {
      await h.packageInstall.catch(() => {})
      const spec = h.detection?.state === 'available' ? h.detection.spec : null
      if (spec) return spec
    }
    const run = this.installPackageNow(slot, request)
    h.packageInstall = run
    try {
      return await run
    } finally {
      if (h.packageInstall === run) h.packageInstall = null
    }
  }

  private async installPackageNow(
    slot: Slot,
    request: { version?: string; alongside?: boolean; fallback?: boolean },
  ): Promise<LaunchSpec> {
    const { h } = slot
    if (this.stopped) {
      throw new InstallCancelled(t('agent.notInstalledStopping', { agent: h.def.name }))
    }
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!detection || detection.state !== 'available' || !adapter) {
      throw new Error(t('agent.noAdapter', { agent: h.def.name }))
    }
    const { diagnostics, platform } = this.deps
    const harnessId = h.def.id
    const version = request.version ?? adapter.version
    // The SDK never brings the CLI of its own: only the user's runs.
    const withoutCli = !!h.def.cli
    slot.state = 'installing'
    slot.detail = null
    slot.progress.clear()
    this.emit(slot)
    const abort = new AbortController()
    h.installAbort = abort
    const started = Date.now()
    diagnostics.event(slot.id, 'install', `${adapter.package}@${version}`)
    try {
      if (!adapter.npm) throw new Error(t('agent.noNpm'))
      await (this.deps.install ?? installAdapter)({
        root: this.deps.adaptersDir,
        agentId: harnessId,
        package: adapter.package,
        version,
        npm: adapter.npm,
        nodeVersion: adapter.nodeVersion,
        platform,
        env: this.deps.env.agentEnv(),
        timeoutMs: this.timings.installMs,
        signal: abort.signal,
        onOutput: (text) => this.onProgress(slot, text),
        ...(request.alongside ? { alongside: true } : {}),
        ...(withoutCli ? { withoutCli: true } : {}),
      })
      diagnostics.event(slot.id, 'installed', `${version} in ${Date.now() - started} ms`)
      h.adapterNote = null
      await this.detect(h)
      const detected = h.detection?.state === 'available' ? h.detection : null
      const spec = detected?.spec ?? null
      // The SDK just installed may need a newer CLI than the user's, which detection now says.
      if (!spec) {
        throw new Error(
          h.detection?.state === 'available'
            ? t('agent.incompleteInstall', { name: `${adapter.package} ${version}` })
            : h.detection?.detail,
        )
      }
      return spec
    } catch (error) {
      const message = (error as Error).message
      diagnostics.event(slot.id, 'install failed', message)
      const text = withoutCli
        ? t('agent.sdkInstallFailed', { agent: h.def.name, command: h.def.cli?.command, message })
        : t('agent.installFailed', { agent: h.def.name, message })
      if (abort.signal.aborted) throw new InstallCancelled(text, { cause: error })
      if (adapter.fallback && request.fallback !== false) {
        h.adapterNote = t('agent.runningFallback', {
          fallback: adapter.fallback.version,
          version,
          message,
        })
        return adapter.fallback.spec
      }
      throw new Error(text, { cause: error })
    } finally {
      h.installAbort = null
    }
  }

  /**
   * Once the install a start picks runs, the installs before it go, but the latest of another
   * version, which a failed start falls back to. One installed after it, such as an update that
   * finished meanwhile, stays. While a process its stop gave up still runs, possibly from an older
   * install, nothing goes until the last one exits.
   */
  private cleanUpVersions(slot: Slot): void {
    const { h } = slot
    const detection = h.detection
    const { launch } = h.def
    if (detection?.state !== 'available') return
    if (detection.release?.dir) {
      this.cleanUpArchives(slot, detection.release.dir)
      return
    }
    if (launch.kind !== 'package') return
    const current = detection.adapter?.current
    if (!current || !detection.spec || slot.launchSpec !== detection.spec) return
    if (h.cleanedDir === current.dir) return
    if (this.agentsOf(h).some((agent) => this.givenUpRuns(agent))) return
    h.cleanedDir = current.dir
    const harnessId = h.def.id
    removeStaleInstalls(this.deps.adaptersDir, harnessId, launch.package, current).then(
      (removed) => {
        if (removed.length > 0) {
          this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
        }
      },
      (error: unknown) =>
        this.deps.diagnostics.log(
          'warn',
          `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
        ),
    )
  }

  /**
   * Once the archive install a start picks runs, the installs before it go, but the latest of
   * another version. A native program may still read files of its folder while it runs, so they
   * stay while another agent of the harness runs another program, and are removed at a later start.
   */
  private cleanUpArchives(slot: Slot, dir: string): void {
    const { h } = slot
    const detection = h.detection
    if (detection?.state !== 'available' || !detection.spec) return
    if (slot.launchSpec !== detection.spec || h.cleanedDir === dir) return
    const command = detection.spec.command
    const others = this.agentsOf(h).some(
      (agent) => agent.launched && agent.launchSpec?.command !== command,
    )
    if (others || this.agentsOf(h).some((agent) => this.givenUpRuns(agent))) return
    h.cleanedDir = dir
    void (async () => {
      const keep = (await listArchiveInstalls(this.deps.adaptersDir, h.def.id)).find(
        (install) => install.dir === dir,
      )
      if (!keep) return
      const removed = await removeStaleArchives(this.deps.adaptersDir, h.def.id, keep)
      if (removed.length > 0) this.deps.diagnostics.event(slot.id, 'removed', removed.join(', '))
    })().catch((error: unknown) =>
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: could not remove older versions: ${(error as Error).message}`,
      ),
    )
  }

  /** Refuses a second install or update while one runs. */
  private assertNoInstall(h: Harness): void {
    const installing = this.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || installing) {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
  }

  /** The sessions open with any of the harness's agents. */
  private liveSessionsOf(h: Harness): number {
    return this.agentsOf(h).reduce((sum, slot) => sum + this.hooks.liveSessions(slot.id), 0)
  }

  /**
   * Removes what Kettu installed for the harness, and asks the harness's own installer to remove
   * the user's program when asked. Agents and their sessions are handled by the settings change
   * that follows; external configuration and user-installed programs are never deleted here.
   */
  async uninstall(
    agentId: AgentId,
    removeProgram = false,
  ): Promise<{ command: string | null; error: string | null }> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    if (h.task?.state === 'running') {
      throw invalidParams(t('agent.uninstall.busy', { agent: h.def.name }))
    }
    const program = removeProgram ? this.programUninstall(h) : null
    await this.stopAutoUpdate(h)
    for (const slot of this.agentsOf(h)) await this.stopProcess(slot)
    await rm(path.join(this.deps.adaptersDir, h.def.id), { recursive: true, force: true })
    // What the stopped processes reported belongs to the install that is gone.
    for (const slot of this.agentsOf(h)) {
      slot.init = null
      slot.initRecord = null
    }
    this.deps.diagnostics.event(h.def.id, 'uninstall', 'removed what Kettu installed')
    h.latest = null
    h.skipped = null
    h.cliSkipped = null
    h.task = null
    h.detection = null
    h.installedCli = null
    h.ran = null
    h.stay = null
    h.failed = null
    h.moved = null
    if (!program) return { command: null, error: null }
    await this.deps.env.ready()
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const found = program.lookUp
      ? await findCommand(program.program, {
          platform,
          env,
          isExecutable: (file) => isExecutableFile(file, platform),
        })
      : null
    const run = await runProgram({
      program: found ?? program.program,
      args: program.args,
      cwd: os.homedir(),
      env,
      platform,
      timeoutMs: this.timings.installMs,
    })
    return {
      command: program.command,
      error: programFailure(program.command, run, this.timings.installMs),
    }
  }

  /** How to remove the user's own program, when its install route has a safe opposite. */
  private programUninstall(
    h: Harness,
  ): { command: string; program: string; args: string[]; lookUp?: boolean } | null {
    const { installs } = h.def
    if (h.def.launch.kind === 'uvx') {
      const args = ['cache', 'clean', h.def.launch.package]
      return {
        command: formatCommand({ command: 'uv', args }, this.deps.platform),
        program: 'uv',
        args,
      }
    }
    const method = h.cliMethod
    const global = h.cliGlobal
    const npmPackage = this.programPackage(h)
    if (global && npmPackage && global.manager === method) {
      const plan = uninstallPlan(global.manager, npmPackage, global.dir, this.deps.platform)
      const npm = this.deps.env.nodeProbe().npmPath
      if (!plan || (plan.tool === 'npm' && !npm)) return null
      // pnpm, bun and yarn are looked up when it runs, since `pnpm.cmd` does not start by name.
      const program = plan.tool === 'npm' ? npm! : plan.tool
      return { command: plan.command, program, args: plan.args, lookUp: plan.tool !== 'npm' }
    }
    if (!installs) return null
    if (method === 'brew') {
      const caskName = h.cliBrewCask ?? installs.brewCask
      const name = caskName ?? installs.brew
      if (!name) return null
      const args = caskName ? ['uninstall', '--cask', name] : ['uninstall', name]
      return {
        command: formatCommand({ command: 'brew', args }, this.deps.platform),
        program: 'brew',
        args,
      }
    }
    if (method === 'winget' && installs.winget) {
      const args = ['uninstall', installs.winget]
      return {
        command: formatCommand({ command: 'winget', args }, this.deps.platform),
        program: 'winget',
        args,
      }
    }
    return null
  }

  /**
   * Deletes the installed adapter and installs it again, while no session uses any of the
   * harness's agents. The harness is claimed before the first await, so a start that comes
   * meanwhile waits for the result.
   */
  async reinstall(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const home = this.home(h)
    const agents = this.agentsOf(h)
    const { launch } = h.def
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    if (h.installing || agents.some((slot) => slot.starting)) {
      throw new HostError('busy', t('agent.busyInstalling', { agent: h.def.name }))
    }
    if (h.task?.state === 'running') {
      throw new HostError('busy', t('agent.busyTask', { agent: h.def.name }))
    }
    if (this.liveSessionsOf(h) > 0) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    const stillRunning = (): HostError =>
      new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    const givenUp = (): boolean => agents.some((slot) => this.givenUpRuns(slot))
    if (givenUp()) throw stillRunning()
    const run = (async () => {
      await this.detectAll()
      await this.stopAutoUpdate(h)
      await Promise.all(agents.map((slot) => this.stopProcess(slot)))
      // A process its stop gave up may still run from the install, which must not go under it.
      if (givenUp()) throw stillRunning()
      // The install a start runs goes, and the same version comes back.
      const detected = h.detection?.state === 'available' ? h.detection.adapter : null
      const removed = detected?.current ?? null
      if (removed) await removeInstall(removed.dir)
      h.cleanedDir = null
      for (const slot of agents) {
        slot.failures = []
        slot.state = 'available'
        slot.detail = null
      }
      await this.detect(h)
      if (h.detection?.state !== 'available') {
        throw new HostError(
          'agent_unavailable',
          h.detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        )
      }
      try {
        await this.installPackage(home, {
          version: removed?.version ?? detected?.version,
          alongside: true,
        })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        home.state = 'failed'
        home.detail = (error as Error).message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  // Updates and installs the user asks for.

  /** The keys the manifest's signature is checked against. */
  private get manifestKeys(): readonly string[] {
    return this.deps.manifestKeys ?? MANIFEST_KEYS
  }

  /**
   * The manifest in force: the newer of the one read from the download service and the bundled
   * one, or only the bundled one while the download service is not to be asked.
   */
  private manifest(): HarnessManifest | null {
    const read = this.deps.settings().downloadService ? this.readManifest : null
    const bundled = this.bundledManifest
    if (!read || !bundled) return read ?? bundled
    return read.sequence >= bundled.sequence ? read : bundled
  }

  /** The manifest's rule for the harness at this version of Kettu; null when it has none. */
  private rule(h: Harness): HarnessRule | null {
    return ruleFor(this.manifest(), h.def.id, this.deps.appVersion)
  }

  /**
   * The rule for the user's own program: a harness that runs it as its program, whose versions the
   * manifest names, one whose own program runs in place of Kettu's install of it, or a harness
   * whose user CLI carries its own manifest key beside Kettu's package (such as `claude-cli`
   * beside `claude-code`'s SDK).
   */
  private programRule(h: Harness): HarnessRule | null {
    const detection = h.detection
    const own = detection?.state === 'available' && !!detection.release
    if (h.def.launch.kind === 'binary') return own ? null : this.rule(h)
    if (h.def.cli?.manifestId) {
      return ruleFor(this.manifest(), h.def.cli.manifestId, this.deps.appVersion)
    }
    return this.replacesInstall(h) ? this.rule(h) : null
  }

  /** Whether the user's own program runs in place of what Kettu installs for the harness. */
  private replacesInstall(h: Harness): boolean {
    const detection = h.detection
    const { kind } = h.def.launch
    return (
      (kind === 'package' || kind === 'uvx') &&
      !h.def.cli &&
      detection?.state === 'available' &&
      !!detection.cli
    )
  }

  /**
   * The versions of the user's own program the harness runs, as an npm range, which an update of
   * it stays within: a package harness's, while that program runs in place of Kettu's install.
   * Null for any version.
   */
  private ownRange(h: Harness): string | null {
    const { launch } = h.def
    return launch.kind === 'package' && this.replacesInstall(h) ? programRange(launch) : null
  }

  /**
   * Whether Kettu's own install of the harness moves to a target version: it follows the Registry,
   * or the manifest recommends a version of it. The others keep their bundled version and their
   * vendor's updates.
   */
  private targeted(h: Harness): boolean {
    return followsRegistry(h.def) || this.target(h) !== null
  }

  /** Whether the harness moves to its target and updates by itself, as by default. */
  private automatic(h: Harness): boolean {
    return this.targeted(h) && this.deps.settings().agents[h.def.id]?.autoUpdate !== false
  }

  /** The release the harness moves to; null for one that has no target. */
  private target(h: Harness): TargetRelease | null {
    const { platform } = this.deps
    return targetRelease(h.def, this.listing, this.bundled, platform, process.arch, this.rule(h))
  }

  /**
   * Whether the user's CLI runs the SDK at `version`, for a harness whose SDK pins its CLI; null
   * while that is not known, before detection or npm's answer. True for the other harnesses, for a
   * CLI the environment names, which runs whatever its version, and for a version no newer than
   * the one that ran, since an SDK's CLI grows with it.
   */
  private cliFits(h: Harness, version: string): boolean | null {
    if (!h.def.cli?.pinsVersion) return true
    if (h.ran && compareVersions(version, h.ran) <= 0) return true
    if (!h.detection) return null
    const mine = h.detection.cli
    if (!mine?.version || mine.variable) return true
    const known = h.targetCli && sameVersion(h.targetCli.version, version) ? h.targetCli : null
    if (!known) return null
    return !known.cli || compareVersions(mine.version, known.cli) >= 0
  }

  /**
   * Which installed version a start runs: the target, with automatic updates on; with them off,
   * the version the user moved to or the one that ran last; for a harness without a target, the
   * bundled version and up. An SDK whose target needs a newer CLI than the user's runs as one
   * without a target, and keeps the one that ran while that is not known. Null for a harness
   * Kettu never installs.
   */
  private versionChoice(h: Harness): VersionChoice | null {
    const { def } = h
    if (!installsOwn(def)) return null
    const minimum = minimumOf(def)
    const rule = this.rule(h)
    const accepted = (version: string): boolean =>
      usable(rule, version) && acceptsVersion(def, this.bundled, version)
    const known = {
      ...(minimum ? { minimum } : {}),
      ...(h.failed ? { failed: h.failed.version } : {}),
      ...(h.ran ? { ran: h.ran } : {}),
      refused: (version: string) => !accepted(version),
    }
    const bundled = bundledRelease(def, this.bundled, this.deps.platform, process.arch)
    const target = this.target(h)
    const fits = target ? this.cliFits(h, target.version) : true
    if (!this.targeted(h) || fits === false) {
      return bundled ? { wanted: bundled.version, floor: true, ...known } : null
    }
    // Until the user's CLI is known to run the target, the version that ran keeps running, unless
    // the manifest withdrew it.
    const kept = fits === null && h.ran && accepted(h.ran) ? [h.ran] : []
    const stays = this.automatic(h) ? kept : [h.stay, h.ran]
    const next = fits === true ? target?.version : undefined
    const wanted = [...stays, next, bundled?.version].find(
      (version): version is string => !!version && acceptsVersion(def, this.bundled, version),
    )
    return wanted ? { wanted, ...known } : null
  }

  /** The archive a first install of the harness takes on this platform. */
  private archiveToInstall(h: Harness): { version: string; entry: ArchiveEntry } | null {
    const release =
      this.target(h) ?? bundledRelease(h.def, this.bundled, this.deps.platform, process.arch)
    return release?.kind === 'archive' ? { version: release.version, entry: release.entry } : null
  }

  /**
   * The version of Kettu's own install a start runs: a package, a release archive or a uvx
   * package; null while the user's own program runs or nothing is installed.
   */
  private ownVersion(h: Harness): string | null {
    const detection = h.detection
    if (detection?.state !== 'available') return null
    const { adapter } = detection
    if (adapter) return (adapter.current ?? adapter.fallback)?.version ?? null
    return detection.release?.version ?? null
  }

  /**
   * The update to offer. A harness with a target, with automatic updates off, is offered its
   * target whenever it differs from the version a start runs, an older one too after a
   * withdrawal. A vendor's package is offered what the last check found against the install a
   * start runs, unless the manifest says it does not work, and one that runs an install below its
   * floor, because the floor could not be installed, the floor at least.
   */
  private updateOf(h: Harness): AgentUpdate | null {
    if (this.targeted(h)) return this.targetUpdate(h)
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const running = adapter?.current ?? adapter?.fallback
    if (!adapter || !running) return null
    let offered = decideUpdate(h.latest, {
      version: running.version,
      cliVersion: h.installedCli,
    })
    // A version that failed to start, or that the manifest says does not work, is not offered.
    if (offered && h.failed && compareVersions(offered.adapterVersion, h.failed.version) === 0) {
      offered = null
    }
    if (offered && !usable(this.rule(h), offered.adapterVersion)) offered = null
    // Only a newer adapter is an update, and it comes without a CLI. One that needs a newer CLI
    // than the user's waits until theirs is updated, which updating the CLI does at once.
    if (offered && h.def.cli) {
      const mine = detection?.state === 'available' ? detection.cli : undefined
      const outgrown =
        h.def.cli.pinsVersion &&
        !!offered.cliVersion &&
        !!mine?.version &&
        !mine.variable &&
        compareVersions(mine.version, offered.cliVersion) < 0
      offered =
        !outgrown && compareVersions(offered.adapterVersion, running.version) > 0
          ? { adapterVersion: offered.adapterVersion, cliVersion: null }
          : null
    }
    if (adapter.current) return offered
    return offered && compareVersions(offered.adapterVersion, adapter.version) >= 0
      ? offered
      : { adapterVersion: adapter.version, cliVersion: null }
  }

  /**
   * The target on offer to a harness with a target and automatic updates off, or to one with them
   * on whose target is an archive without a SHA-256, which they do not install. A version that
   * failed to start, or an SDK that is not known to run on the user's CLI, is none.
   */
  private targetUpdate(h: Harness): AgentUpdate | null {
    const running = this.ownVersion(h)
    const target = this.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return null
    if (this.automatic(h) && !unhashed(target)) return null
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return null
    if (this.cliFits(h, target.version) !== true) return null
    return { adapterVersion: target.version, cliVersion: null }
  }

  /**
   * The user's own program, as detection found it: the SDK's CLI or a binary harness's program.
   */
  private userProgram(h: Harness): { path: string; version: string | null } | null {
    const detection = h.detection
    if (detection?.cli) return { path: detection.cli.path, version: detection.cli.version }
    if (h.def.launch.kind !== 'binary' || detection?.state !== 'available' || !detection.spec) {
      return null
    }
    const program = binaryProgramOf(h.def, detection)
    return program ? { path: program, version: h.binaryVersion } : null
  }

  /**
   * The user's own program of a binary harness that detection named no CLI for: one with an npm
   * route but no `cli` of its own, such as Kilo Code's, whose updates Kettu reads from npm, or one
   * Homebrew installed, whose updates Homebrew tells, or one with a `cli` whose program was picked
   * in Settings, which runs as it is. It shows as the harness's CLI. Null while Kettu's own install
   * runs, since that one updates through the registry, or while none was found. `reported` is the
   * version the running agent named, for when the program was not asked.
   */
  private ownProgram(
    h: Harness,
    reported: string | null,
  ): { command: string; installed: InstalledCli } | null {
    const { launch, installs, cli } = h.def
    if (launch.kind !== 'binary' || this.release(h)) return null
    const checked = !!installs?.npm || !!installs?.versionCheck || this.programSource(h) !== null
    if (cli ? h.detection?.cli : !checked) return null
    const mine = this.userProgram(h)
    if (!mine) return null
    const installed = {
      path: mine.path,
      version: mine.version ?? reported,
      variable: null,
      problem: null,
    }
    return { command: cli?.command ?? launch.command, installed }
  }

  /**
   * A newer version of the user's own program than the one it runs: from npm or Homebrew, or, for
   * one too old to run, at least the oldest that runs, which its own update brings before any
   * check. One whose install route tells no newer versions is offered none of them, whatever an
   * earlier check kept.
   */
  private cliUpdateVersion(h: Harness): string | null {
    const mine = this.userProgram(h)
    const problem = h.detection?.cli?.problem
    const latest = this.canCheckProgram(h) ? h.cliLatest : null
    // A newest version the manifest says does not work is not offered, nor one the harness would
    // not run, such as one an earlier check read before it kept to the range.
    if (latest && !usable(this.programRule(h), latest)) return null
    const range = this.ownRange(h)
    if (latest && range && !inNpmRange(latest, range)) return null
    if (problem?.kind === 'too-old') return latest ?? problem.minimum
    if (!latest || !mine?.version) return null
    return compareVersions(latest, mine.version) > 0 ? latest : null
  }

  /**
   * The user's own program, when the manifest says its version does not work; null when it works,
   * its version is not known, or Kettu's own install runs instead.
   */
  private versionWarning(h: Harness): AgentStatus['versionWarning'] {
    const rule = this.programRule(h)
    const version = this.userProgram(h)?.version
    if (!rule || !version || usable(rule, version)) return null
    return {
      version,
      broken: isBroken(rule, version),
      supported: rule.supported ?? null,
      recommended: rule.recommended ?? null,
    }
  }

  /**
   * What an earlier run's update check found, so an update shows without the network, and which
   * version of Kettu's own install runs.
   */
  restoreUpdates(file: AgentUpdatesFile): void {
    for (const [harnessId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentUpdatesFile['agents'][AgentId],
    ][]) {
      const h = this.harnesses.get(harnessId as HarnessId)
      if (!h || !entry) continue
      h.ran = entry.ran ?? null
      h.stay = entry.stay ?? null
      h.failed = entry.failed ?? null
      h.moved = entry.moved ?? null
      if (this.checksUpdates(h)) {
        // A harness with a target is offered it, never what npm named before.
        h.latest = this.targeted(h) ? null : entry.latest
        h.cliLatest = entry.cli ?? null
        h.checkedAt = entry.checkedAt
        h.attemptedAt = entry.attemptedAt
        h.skipped = entry.skipped ?? null
        h.cliSkipped = entry.skippedCli ?? null
      }
      h.rememberedUpdate = updateJson(h)
      this.emit(this.home(h))
    }
  }

  /** The Registry's listing as last read, so a start offline follows it. */
  restoreRegistry(file: RegistryListingFile): void {
    if (file.agents.length === 0) return
    this.listing = parseRegistry({ agents: file.agents })
    this.listingReadAt = file.readAt
  }

  /** The manifest as last read, verified again, so a start offline follows it. */
  restoreManifest(file: HarnessManifestFile): void {
    if (!file.payload) return
    const result = verifyManifest(file, 0, this.manifestKeys)
    if (!result.ok) {
      this.deps.diagnostics.log('warn', `The kept harness manifest is not used: ${result.reason}`)
      return
    }
    this.readManifest = result.manifest
    this.manifestReadAt = file.readAt
  }

  /**
   * Kettu's own package for it, the user's program, which npm or Homebrew publishes, or Kettu's
   * install of a registry release is checked. A binary harness's archive counts only while it
   * runs, since the user's own program keeps its own updates; before detection, it may.
   */
  private checksUpdates(h: Harness): boolean {
    const { launch, installs } = h.def
    if (launch.kind === 'package' || launch.kind === 'uvx') return true
    if (installs?.npm || installs?.brew || installs?.brewCask || installs?.versionCheck) return true
    return this.targeted(h) && (h.detection === null || !!this.release(h))
  }

  /** Kettu's install of the harness's target release that a start runs; null for the others. */
  private release(h: Harness): { version: string; dir: string | null } | null {
    const detection = h.detection
    if (!this.targeted(h) || detection?.state !== 'available') return null
    return detection.release ?? null
  }

  /** Whether Kettu looks for the agents' newer versions by itself, as by default. */
  private updateChecksOn(): boolean {
    return this.deps.settings().checkAgentUpdates !== false
  }

  /**
   * Starts or stops looking for newer versions, at once: off drops the timers and a check under
   * way, but not one the user started.
   */
  private updateChecksSwitched(): void {
    this.checkedByHand = false
    if (this.updateChecksOn()) {
      if (this.updateChecksScheduled) this.scheduleUpdateChecks()
      if (this.registryReadsScheduled) this.scheduleRegistryReads()
      return
    }
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = null
    if (this.registryTimer) clearTimeout(this.registryTimer)
    this.registryTimer = null
    if (this.updateCheckAll) return
    this.updateAbort?.abort()
    this.scheduledRead?.abort()
  }

  /**
   * Checks each harness npm publishes once its last check, found or failed, is a day old, but no
   * sooner than a minute after start. Called once the first detection is done, and again after
   * each check.
   */
  scheduleUpdateChecks(): void {
    if (this.stopped) return
    this.updateChecksScheduled = true
    if (this.updateTimer || !this.updateChecksOn()) return
    const harnesses = this.checkable()
    if (harnesses.length === 0) return
    const next = Math.min(...harnesses.map((h) => this.checkDue(h)))
    const delayMs = Math.max(this.timings.updateDelayMs, next - Date.now())
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null
      void this.runUpdateCheck(false).then(() => this.scheduleUpdateChecks())
    }, delayMs)
    this.updateTimer.unref?.()
  }

  /**
   * Reads the Registry's listing a minute after start, so it stays out of startup, then every
   * 6 hours.
   */
  scheduleRegistryReads(delayMs = this.timings.updateDelayMs): void {
    if (this.stopped) return
    this.registryReadsScheduled = true
    if (this.registryTimer || !this.updateChecksOn()) return
    this.registryTimer = setTimeout(() => {
      this.registryTimer = null
      const read = new AbortController()
      this.scheduledRead = read
      void this.readListing(read.signal).then(() => {
        if (this.scheduledRead === read) this.scheduledRead = null
        this.scheduleRegistryReads(this.timings.registryIntervalMs)
      })
    }, delayMs)
    this.registryTimer.unref?.()
  }

  /**
   * Removes the registry's ACP server Kettu once downloaded to read Google Antigravity's plan
   * limits, with its session's record, from Kettu's own folder.
   */
  async removeAntigravityUsageServer(): Promise<void> {
    const folder = path.join(this.deps.adaptersDir, 'antigravity')
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `could not remove ${folder}: ${message}`)
    })
  }

  /**
   * Keeps the plan limits current while agents are in use, since rate-limit events rarely carry
   * the used share: only agents already running with a live session, so none starts or stays up
   * for it.
   */
  startLimitReads(): void {
    if (this.limitsTimer || this.stopped) return
    this.limitsTimer = setInterval(() => {
      const now = Date.now()
      const activeCount = this.hooks.activeSessions ?? this.hooks.liveSessions
      for (const slot of this.slots.values()) {
        const hasActive = !!slot.runtime && activeCount(slot.id) > 0
        const expired = this.hasExpiredLimits(slot, now)
        // 空闲 Antigravity 账号使用一次性子进程读取，不会拉起常驻进程；已有配额缓存一旦过期或陈旧即自动补刷。
        const idleAntigravityDue =
          !hasActive &&
          slot.def.id === 'antigravity' &&
          slot.limits.size > 0 &&
          this.canReadAntigravityInBackground(slot) &&
          (expired || now - slot.limitsReadAt >= IDLE_ANTIGRAVITY_STALE_MS)
        if (!hasActive && !idleAntigravityDue) continue
        if (
          slot.signIn === 'required' ||
          this.deps.isOfficialDisabled?.(slot.id) === true ||
          throughGateway(slot) ||
          this.antigravityHasNoPlan(slot) ||
          claudeWithoutSubscription(slot) ||
          codexWithoutChatGptAuth(slot) ||
          slot.limitsUnsupported ||
          this.isLimitsInBackoff(slot, now, expired)
        ) {
          continue
        }
        if (this.shouldDeferAntigravityUsage(slot)) {
          this.deferAntigravityLimits(slot)
          continue
        }
        this.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      }
    }, this.timings.limitsBackgroundMs)
    this.limitsTimer.unref?.()
  }

  /**
   * The harnesses the daily check asks about: a vendor's own package of Kettu's without a target
   * whose npm was found, and those whose user's program is installed in a way that tells its newer
   * versions. The others Kettu installs follow their target.
   */
  private checkable(): Harness[] {
    return [...this.harnesses.values()].filter((h) => {
      const detection = h.detection
      const own = h.def.launch.kind === 'package' && !this.targeted(h)
      if (own && detection?.state === 'available' && detection.adapter?.npm) return true
      return this.canCheckProgram(h)
    })
  }

  /** Whether this host has both a version source and the local tool needed to check `h`'s program. */
  private canCheckProgram(h: Harness): boolean {
    const source = this.programSource(h)
    if (!source) return false
    if (source.kind === 'npm') return !!this.deps.env.nodeProbe().npmPath
    return true
  }

  /**
   * Where the user's own program's newer versions are read, by how it was installed: Homebrew for
   * a formula or cask; the vendor's official HTTP release endpoint for standalone/script installs
   * that publish one; npm for a global install of npm, pnpm, bun or yarn, and for any other
   * program its vendor also publishes on npm, at the vendor's dist-tag when its install names one.
   * Null for one whose install route tells none, such as WinGet's, which gets new versions after
   * npm does.
   */
  private async readClaudeUpdateChannel(h: Harness): Promise<ClaudeUpdateChannel | undefined> {
    if (h.def.id !== 'claude-code') return undefined
    const slot = this.home(h)
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    return claudeUpdateChannel(settings)
  }

  private programSource(
    h: Harness,
    channel?: string,
  ):
    | { kind: 'npm'; package: string; tag?: string }
    | { kind: 'brew'; name: string; cask: boolean }
    | { kind: 'http'; check: ProgramVersionCheck; urls: readonly string[] }
    | null {
    if (!this.userProgram(h)) return null
    const installs = h.def.installs
    const resolvedChannel = channel ?? h.cliChannel ?? undefined
    if (h.cliMethod === 'brew') {
      const caskName = h.cliBrewCask ?? installs?.brewCask
      const name = caskName ?? installs?.brew
      return name ? { kind: 'brew', name, cask: !!caskName } : null
    }
    // WinGet gets new versions after npm does, so npm's would offer an upgrade it cannot make.
    if (h.cliMethod === 'winget') return null
    // Binaries bundled inside a store/desktop app package (such as WindowsApps or macOS `.app`)
    // are updated by that app rather than through Kettu or standalone self-update.
    if (h.cliExternallyManaged) return null
    const httpUrls =
      installs?.versionCheck?.urls(this.deps.platform, process.arch, resolvedChannel) ?? []
    const httpSource =
      installs?.versionCheck && httpUrls.length > 0
        ? ({ kind: 'http', check: installs.versionCheck, urls: httpUrls } as const)
        : null
    if (h.cliMethod === 'script' && httpSource) return httpSource
    const npmPackage = h.cliGlobal ? this.programPackage(h) : (installs?.npm ?? null)
    const npmTag =
      resolvedChannel && resolvedChannel !== 'latest'
        ? resolvedChannel
        : installs?.npm === npmPackage && installs.npmTag
          ? installs.npmTag
          : undefined
    // Package-manager installs (including legacy local npm wrappers like ~/.claude/local) must
    // follow npm rather than falling back to a standalone native binary release endpoint.
    if (
      h.cliMethod === 'npm' ||
      h.cliMethod === 'pnpm' ||
      h.cliMethod === 'bun' ||
      h.cliMethod === 'yarn'
    ) {
      return npmPackage
        ? {
            kind: 'npm',
            package: npmPackage,
            ...(npmTag ? { tag: npmTag } : {}),
          }
        : null
    }
    const hasNpm = !!this.deps.env.nodeProbe().npmPath
    if (npmPackage && (h.cliGlobal || hasNpm || !httpSource)) {
      return {
        kind: 'npm',
        package: npmPackage,
        ...(npmTag ? { tag: npmTag } : {}),
      }
    }
    return httpSource
  }

  private checkDue(h: Harness): number {
    return (h.attemptedAt ?? 0) + this.timings.updateIntervalMs
  }

  /**
   * The user's check (`all`) reads the Registry's listing and asks npm about every harness; the
   * daily one only asks about those due, so one whose check keeps failing waits a day like the
   * others. Never rejects, and a failure keeps the last result. A user's check during a daily one
   * runs after it.
   */
  private runUpdateCheck(all: boolean): Promise<UpdateCheck> {
    if (this.updateCheck && (this.updateCheckAll || !all)) return this.updateCheck
    const before = this.updateCheck
    const run: Promise<UpdateCheck> = (async () => {
      await before
      await this.detectAll()
      if (this.stopped) return { checked: 0, failures: [] }
      const now = Date.now()
      // Re-detect local CLIs before fetching remote versions so upgrades done outside Kettu are
      // reflected instead of comparing against the startup cache.
      if (all) {
        await this.refreshHarnesses([...this.harnesses.values()], true)
      } else {
        const due = this.checkable().filter((h) => this.checkDue(h) <= now)
        if (due.length > 0) await this.refreshHarnesses(due, true)
      }
      if (this.stopped || (!all && !this.updateChecksOn())) return { checked: 0, failures: [] }
      const abort = new AbortController()
      this.updateAbort = abort
      const harnesses = this.checkable().filter((h) => all || this.checkDue(h) <= now)
      const [listing, ...results] = await Promise.all([
        all ? this.readListing(abort.signal) : null,
        ...harnesses.map((h) => this.checkHarness(h, abort.signal)),
      ])
      const failures = [...results, ...(all ? [listing] : [])].filter((r) => r !== null)
      return { checked: harnesses.length + (all ? 1 : 0), failures }
    })().finally(() => {
      if (this.updateCheck !== run) return
      this.updateCheck = null
      this.updateCheckAll = false
      this.updateAbort = null
    })
    this.updateCheck = run
    this.updateCheckAll = all
    return run
  }

  private readRegistry(signal?: AbortSignal): Promise<RegistryAgents> {
    return (this.deps.fetchRegistry ?? fetchRegistry)({
      timeoutMs: this.timings.updateViewMs,
      fetch: this.net,
      ...(signal ? { signal } : {}),
    })
  }

  /**
   * Reads the Registry's listing and the manifest and keeps them, then moves each harness to its
   * target. Never rejects: resolves to why the Registry's read failed, in the user's terms, or
   * null; a failure keeps what was read last, and the manifest's only shows in the log.
   */
  private readListing(signal?: AbortSignal): Promise<string | null> {
    this.listingRead ??= (async () => {
      const [failure, manifest] = await Promise.all([
        this.readRegistryListing(signal),
        this.readManifestNow(signal),
      ])
      if ((failure === null || manifest) && !this.stopped) await this.followTargets()
      return failure
    })().finally(() => {
      this.listingRead = null
    })
    return this.listingRead
  }

  /** Reads the Registry's listing and keeps it; resolves to why it failed, or null. */
  private async readRegistryListing(signal?: AbortSignal): Promise<string | null> {
    let agents: RegistryAgents
    try {
      agents = await this.readRegistry(signal)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `The ACP Registry could not be read: ${message}`)
      return message
    }
    this.listing = agents
    this.listingReadAt = Date.now()
    this.deps.rememberRegistry?.({
      version: 1,
      readAt: this.listingReadAt,
      agents: listingEntries(agents),
    })
    return null
  }

  /**
   * Reads the manifest from the download service and keeps it, unless the service is not to be
   * asked. One whose signature does not hold, or whose sequence is older than the one in force, is
   * left. Resolves to whether the manifest changed.
   */
  private async readManifestNow(signal?: AbortSignal): Promise<boolean> {
    if (!this.deps.settings().downloadService) return false
    const { diagnostics } = this.deps
    let body: string
    try {
      body = await (this.deps.fetchManifest ?? fetchManifest)({
        timeoutMs: this.timings.updateViewMs,
        fetch: this.net,
        ...(signal ? { signal } : {}),
        ...(this.deps.userAgent ? { userAgent: this.deps.userAgent } : {}),
      })
    } catch (error) {
      diagnostics.log('warn', `The harness manifest could not be read: ${(error as Error).message}`)
      return false
    }
    const before = this.readManifest
    const floor = Math.max(before?.sequence ?? 0, this.bundledManifest?.sequence ?? 0)
    const result = parseManifest(body, floor, this.manifestKeys)
    if (!result.ok) {
      diagnostics.log('warn', `The harness manifest is not used: ${result.reason}`)
      return false
    }
    this.readManifest = result.manifest
    this.manifestReadAt = Date.now()
    this.deps.rememberManifest?.({ version: 1, readAt: this.manifestReadAt, ...result.signed })
    if (before?.sequence === result.manifest.sequence) return false
    diagnostics.log('info', `Harness manifest ${result.manifest.sequence} is in force`)
    return true
  }

  /** Why moving from `from` to the harness's target was right, for its page. */
  private moveReason(h: Harness, from: string): VersionMoveReason {
    if (!usable(this.rule(h), from)) return 'broken'
    return this.target(h)?.source ?? 'bundled'
  }

  /**
   * A move automatic updates made, now; `withdrawn` when it went to an older version. One that
   * finishes a withdrawal, such as installing the target after a start ran an older install in
   * its place, is told from the version withdrawn.
   */
  private movedTo(h: Harness, from: string, to: string): Move {
    const before = h.moved
    const finishes =
      !!before?.withdrawn && sameVersion(before.to, from) && compareVersions(to, before.from) < 0
    const start = finishes && before ? before.from : from
    return {
      from: start,
      to,
      at: Date.now(),
      withdrawn: compareVersions(to, start) < 0,
      reason: this.moveReason(h, start),
    }
  }

  /**
   * Notes the move the first detection made from the version that ran last, such as one a new
   * release's bundled version or the kept manifest withdrew, so its page says why it changed.
   */
  private noteStartMoves(): void {
    for (const h of this.harnesses.values()) {
      const ran = h.ran
      const now = this.ownVersion(h)
      if (!ran || !now || sameVersion(now, ran) || !this.automatic(h)) continue
      if (h.moved && sameVersion(h.moved.from, ran) && sameVersion(h.moved.to, now)) continue
      h.moved = this.movedTo(h, ran, now)
      this.emit(this.home(h))
    }
  }

  /**
   * Asks npm which CLI the target's SDK runs, for a harness whose SDK pins its CLI, once per
   * target version; a failure is tried again at the next read.
   */
  private async learnTargetCli(h: Harness, signal?: AbortSignal): Promise<void> {
    const { launch } = h.def
    const source = CLI_VERSION_SOURCES[h.def.id]
    const target = this.target(h)
    if (!h.def.cli?.pinsVersion || !source || launch.kind !== 'package') return
    if (target?.kind !== 'package') return
    if (h.targetCli && sameVersion(h.targetCli.version, target.version)) return
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    if (!npm) return
    try {
      const found = await (this.deps.fetchLatest ?? fetchLatest)({
        npm,
        env: this.deps.env.agentEnv(),
        platform: this.deps.platform,
        cwd: os.homedir(),
        timeoutMs: this.timings.updateViewMs,
        ...(signal ? { signal } : {}),
        package: launch.package,
        range: target.version,
        cli: source,
      })
      h.targetCli = { version: target.version, cli: found.cliVersion }
      if (found.unpackedSize) h.sizes.set(found.adapterVersion, found.unpackedSize)
    } catch (error) {
      const message = (error as Error).message
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: the CLI ${target.version} needs was not found: ${message}`,
      )
    }
  }

  /**
   * Moves each harness Kettu installs to its target from its next start: at once when that version
   * is installed, as the one before it is after a withdrawal, else once its automatic update has
   * installed it. A version that failed to start is tried again only once the target moved on
   * from it. The others show what the manifest says of the user's own program.
   */
  private async followTargets(): Promise<void> {
    const { diagnostics, platform } = this.deps
    const following = [...this.harnesses.values()].filter((h) => installsOwn(h.def))
    await Promise.all(
      following.map(async (h) => {
        const target = this.target(h)
        if (h.failed && (!target || compareVersions(h.failed.version, target.version) !== 0)) {
          h.failed = null
        }
        const before = this.ownVersion(h)
        if (before && this.listing && followsRegistry(h.def)) {
          const listed = listedRelease(h.def, this.listing, platform, process.arch)
          if ('reason' in listed) {
            diagnostics.log(
              'info',
              `${h.def.name}: the registry's version is not used: ${listed.reason}`,
            )
          }
        }
        if (this.updateChecksOn() || this.updateCheckAll) await this.learnTargetCli(h)
        await this.detect(h)
        const after = this.ownVersion(h)
        if (before && after && before !== after && this.automatic(h)) {
          h.moved = this.movedTo(h, before, after)
          this.emit(this.home(h))
        }
        // An install takes minutes, which a check waiting on this read does not wait for.
        void this.autoUpdate(h)
      }),
    )
    for (const slot of this.slots.values()) this.emit(slot)
  }

  /**
   * Installs the target beside the install a start runs, in the background, for a harness with a
   * target, automatic updates on and at least one agent; the next start runs it, and running
   * sessions keep theirs. An SDK waits until the user's CLI runs it. A failure leaves the current
   * install as it was, to try again at the next read.
   */
  private async autoUpdate(h: Harness): Promise<void> {
    if (this.stopped || h.autoRun || !this.automatic(h)) return
    if (!this.agentsOf(h).some((slot) => this.has(slot.id))) return
    const running = this.ownVersion(h)
    const target = this.target(h)
    if (!running || !target || compareVersions(target.version, running) === 0) return
    if (h.failed && compareVersions(h.failed.version, target.version) === 0) return
    if (this.cliFits(h, target.version) !== true) return
    const { diagnostics } = this.deps
    const note = (message: string): void => {
      if (h.autoNote === message) return
      h.autoNote = message
      diagnostics.log('info', `${h.def.name}: ${message}`)
    }
    // An update is checked against the hash the registry gives, which a first install may lack.
    if (unhashed(target)) {
      note(`${target.version} is not installed by itself: the registry gives no SHA-256 for it`)
      return
    }
    const installing = this.agentsOf(h).some((slot) => slot.state === 'installing')
    if (h.task?.state === 'running' || h.installing || h.packageInstall || installing) return
    // Installed but not run, such as one the user's CLI cannot run: installing it again would not.
    if (await this.hasInstall(h, target.version)) return
    const abort = new AbortController()
    h.autoAbort = abort
    const run = (async () => {
      diagnostics.event(h.def.id, 'auto update', `${running} to ${target.version}`)
      try {
        await this.installTarget(h, target, abort.signal, (text) =>
          diagnostics.stderr(h.def.id, text),
        )
        h.moved = this.movedTo(h, running, target.version)
        h.autoNote = null
        await this.detect(h)
      } catch (error) {
        if (abort.signal.aborted) return
        note(`the automatic update to ${target.version} failed: ${(error as Error).message}`)
      }
    })()
    h.autoRun = run
    try {
      await run
    } finally {
      h.autoRun = null
      h.autoAbort = null
      this.emit(this.home(h))
    }
  }

  /** Stops an automatic update that runs, before something else changes the harness's installs. */
  private async stopAutoUpdate(h: Harness, reason?: unknown): Promise<void> {
    h.autoAbort?.abort(reason)
    await h.autoRun
  }

  private async checkHarness(h: Harness, signal: AbortSignal): Promise<string | null> {
    const { launch } = h.def
    const { platform } = this.deps
    const detection = h.detection
    const npm =
      (detection?.state === 'available' ? detection.adapter?.npm : null) ??
      this.deps.env.nodeProbe().npmPath
    const env = this.deps.env.agentEnv()
    const channel = await this.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    const source = this.programSource(h, channel)
    const brew =
      source?.kind === 'brew'
        ? await findCommand('brew', {
            platform,
            env,
            isExecutable: (file) => isExecutableFile(file, platform),
          })
        : null
    const ownPackage = launch.kind === 'package' && !this.targeted(h) && !!npm
    if (!ownPackage && !(source?.kind === 'npm' && npm) && !brew && source?.kind !== 'http') {
      return null
    }
    const shared = {
      env,
      platform,
      cwd: os.homedir(),
      timeoutMs: this.timings.updateViewMs,
      signal,
    }
    const fetch = this.deps.fetchLatest ?? fetchLatest
    const range = this.ownRange(h)
    const readCli = async (): Promise<string | null> => {
      if (source?.kind === 'npm' && npm) {
        const words = {
          npm,
          package: source.package,
          ...(range ? { range } : {}),
          ...(source.tag ? { tag: source.tag } : {}),
          cli: null,
        }
        return (await fetch({ ...shared, ...words })).adapterVersion
      }
      if (source?.kind === 'brew' && brew) {
        return fetchBrewLatest({
          ...shared,
          brew,
          name: source.name,
          cask: source.cask,
          ...(this.deps.runProgram ? { run: this.deps.runProgram } : {}),
        })
      }
      if (source?.kind === 'http') {
        return (this.deps.fetchProgramLatest ?? fetchProgramLatest)({
          name: h.def.name,
          urls: source.urls,
          parse: source.check.parse,
          timeoutMs: this.timings.updateViewMs,
          signal,
          fetch: this.net,
        })
      }
      return null
    }
    try {
      const [latest, cli] = await Promise.all([
        launch.kind === 'package' && !this.targeted(h) && npm
          ? fetch({
              ...shared,
              npm,
              package: launch.package,
              ...(launch.updates ? { range: launch.updates } : {}),
              cli: CLI_VERSION_SOURCES[h.def.id] ?? null,
            })
          : null,
        readCli(),
      ])
      if (latest) {
        const { unpackedSize, ...update } = latest
        h.latest = update
        if (unpackedSize) h.sizes.set(update.adapterVersion, unpackedSize)
      }
      if (cli) h.cliLatest = cli
      h.checkedAt = Date.now()
      h.attemptedAt = h.checkedAt
      const found = [
        latest
          ? `${latest.adapterVersion}${latest.cliVersion ? `, CLI ${latest.cliVersion}` : ''}`
          : '',
        cli && source
          ? `${source.kind === 'brew' ? source.name : source.kind === 'npm' ? source.package : h.def.id} ${cli}`
          : '',
      ]
      this.deps.diagnostics.event(h.def.id, 'update check', found.filter(Boolean).join('; '))
      this.emit(this.home(h))
      return null
    } catch (error) {
      const message = (error as Error).message
      if (signal.aborted) return message
      this.deps.diagnostics.log('warn', `${h.def.name}: the update check failed: ${message}`)
      h.attemptedAt = Date.now()
      this.emit(this.home(h))
      return message
    }
  }

  /** The user's check: resolves with the statuses, or rejects when no harness could be checked. */
  async checkUpdates(): Promise<AgentStatus[]> {
    const { checked, failures } = await this.runUpdateCheck(true)
    if (!this.checkedByHand && !this.updateChecksOn()) {
      this.checkedByHand = true
      for (const slot of this.slots.values()) this.emit(slot)
    }
    if (checked === 0) throw new HostError('agent_unavailable', t('agent.update.noNpm'))
    if (failures.length === checked) {
      throw new HostError('agent_error', t('agent.update.checkFailed', { reason: failures[0] }))
    }
    return this.statuses()
  }

  /**
   * Installs the update on offer beside the install that runs now, which keeps running; a start
   * after it runs the new one. Resolves when done or cancelled; a failure leaves the old install
   * as it was.
   */
  async update(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const { launch } = h.def
    await this.detectAll()
    if (this.targeted(h)) return this.updateToTarget(h)
    if (launch.kind !== 'package') {
      throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
    const update = this.updateOf(h)
    if (!update) throw invalidParams(t('agent.update.none', { agent: h.def.name }))
    this.assertNoInstall(h)
    const command = this.packageUpdateCommand(h, update)
    await this.runTask(
      h,
      'update',
      command,
      (signal, onOutput) => this.installUpdate(h, update, signal, onOutput),
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
    )
  }

  /**
   * Moves a harness that follows the Registry, with automatic updates off, to its target: installs
   * it beside the install that runs, or takes the one already there, as the version before is
   * after a withdrawal. A start after it runs the target; a failure leaves the current one.
   */
  private async updateToTarget(h: Harness): Promise<void> {
    const agent = h.def.name
    const target = this.target(h)
    if (!target || !this.updateOf(h)) throw invalidParams(t('agent.update.none', { agent }))
    this.assertNoInstall(h)
    const chosen = async (): Promise<void> => {
      h.stay = target.version
      h.skipped = null
      await this.detect(h)
    }
    if (await this.hasInstall(h, target.version)) return chosen()
    await this.runTask(
      h,
      'update',
      this.targetCommand(h, target),
      async (signal, onOutput) => {
        await this.installTarget(h, target, signal, onOutput)
        await chosen()
      },
      (message) => t('agent.updateFailed', { agent, message }),
    )
  }

  /** Whether Kettu's own install of `version` is on disk already, such as the one kept before. */
  private async hasInstall(h: Harness, version: string): Promise<boolean> {
    const { launch, id } = h.def
    const root = this.deps.adaptersDir
    const versions =
      launch.kind === 'package'
        ? (await listInstalled(root, id, launch.package)).map((install) => install.version)
        : launch.kind === 'uvx'
          ? [h.ran, await readUvxVersion(root, id)]
          : (await listArchiveInstalls(root, id)).map((install) => install.version)
    return versions.some((found) => !!found && compareVersions(found, version) === 0)
  }

  /** What installing a target runs, as the page shows it. */
  private targetCommand(h: Harness, target: TargetRelease): string {
    switch (target.kind) {
      case 'package':
        return this.packageUpdateCommand(h, { adapterVersion: target.version, cliVersion: null })
      case 'archive':
        return target.entry.url
      case 'uvx': {
        const { launch } = h.def
        if (launch.kind !== 'uvx') return ''
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        return formatCommand({ command: 'uvx', args }, this.deps.platform)
      }
    }
  }

  /**
   * Installs a target beside the install a start runs, by the harness's own route: npm for a
   * package, the archive checked by the hash the registry gives, or uv's cache for a uvx package,
   * which is recorded only once uv has fetched it. The caller detects again so a start runs it.
   */
  private async installTarget(
    h: Harness,
    target: TargetRelease,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { platform, diagnostics } = this.deps
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    const started = Date.now()
    const timeoutMs = this.timings.installMs
    switch (target.kind) {
      case 'package': {
        const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
        if (launch.kind !== 'package' || !adapter?.npm) {
          throw new HostError(
            'agent_unavailable',
            t('detect.npmMissing', { agent, hint: t(h.def.install.hint) }),
          )
        }
        diagnostics.event(harnessId, 'update', `${launch.package}@${target.version}`)
        await (this.deps.install ?? installAdapter)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          package: launch.package,
          version: target.version,
          npm: adapter.npm,
          nodeVersion: adapter.nodeVersion,
          platform,
          env: this.deps.env.agentEnv(),
          timeoutMs,
          signal,
          onOutput,
          alongside: true,
          ...(h.def.cli ? { withoutCli: true } : {}),
        })
        break
      }
      case 'archive': {
        const { entry } = target
        diagnostics.event(harnessId, 'update', `${target.version} from ${entry.url}`)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: harnessId,
          version: target.version,
          url: entry.url,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          cmd: entry.cmd,
          ...(entry.args ? { args: entry.args } : {}),
          ...(entry.bare ? { bare: true as const } : {}),
          platform,
          env: this.deps.env.agentEnv(),
          timeoutMs,
          signal,
          onOutput,
        })
        // One whose program cannot run goes, and the version before it runs on.
        const program = programPath(installed.dir, installed.cmd, platform)
        if (!(await isExecutableFile(program, platform))) {
          await removeTree(installed.dir)
          throw new Error(t('agent.binaryInstall.incomplete', { agent }))
        }
        // As on a first install, a file the registry gives no hash for keeps the one measured.
        if (!entry.sha256) {
          diagnostics.log(
            'warn',
            `${entry.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        break
      }
      case 'uvx': {
        const uvx = h.detection?.state === 'available' ? h.detection.spec?.command : null
        if (!uvx || launch.kind !== 'uvx') throw invalidParams(t('agent.update.none', { agent }))
        const args = uvxFetchArgs(launch.package, target.version, launch.with)
        diagnostics.event(harnessId, 'update', formatCommand({ command: 'uvx', args }, platform))
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env: this.deps.env.agentEnv(),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, target.version)
        break
      }
    }
    diagnostics.event(harnessId, 'updated', `${target.version} in ${Date.now() - started} ms`)
  }

  private packageUpdateCommand(h: Harness, update: AgentUpdate): string {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    if (launch.kind !== 'package' || !adapter?.npm) return ''
    const [, ...flags] = h.def.cli ? [...NPM_INSTALL_ARGS, OMIT_CLI_ARG] : NPM_INSTALL_ARGS
    return formatCommand(
      {
        command: adapter.npm,
        args: ['install', `${launch.package}@${update.adapterVersion}`, ...flags],
      },
      this.deps.platform,
    )
  }

  /** Installs a vendor package's update beside the running install. */
  private async installUpdate(
    h: Harness,
    update: AgentUpdate,
    signal: AbortSignal,
    onOutput: (text: string) => void,
  ): Promise<void> {
    const { launch } = h.def
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    const npm = adapter?.npm
    if (launch.kind !== 'package' || !adapter || !npm) {
      throw new HostError(
        'agent_unavailable',
        t('detect.npmMissing', { agent: h.def.name, hint: t(h.def.install.hint) }),
      )
    }
    const { platform, diagnostics } = this.deps
    const harnessId = h.def.id
    const version = update.adapterVersion
    const started = Date.now()
    diagnostics.event(harnessId, 'update', `${launch.package}@${version}`)
    const installed = await (this.deps.install ?? installAdapter)({
      root: this.deps.adaptersDir,
      agentId: harnessId,
      package: launch.package,
      version,
      npm,
      nodeVersion: adapter.nodeVersion,
      platform,
      env: this.deps.env.agentEnv(),
      timeoutMs: this.timings.installMs,
      signal,
      onOutput,
      alongside: true,
      ...(h.def.cli ? { withoutCli: true } : {}),
    })
    diagnostics.event(harnessId, 'updated', `${installed.version} in ${Date.now() - started} ms`)
    await this.detect(h)
    h.skipped = null
    // A fresh install can take another CLI than the check foresaw; what it took is the latest.
    if (this.updateOf(h)) {
      h.latest = { adapterVersion: installed.version, cliVersion: h.installedCli }
    }
  }

  /**
   * Updates the user's own program the way it was installed: its own update command or the
   * install script again, `brew upgrade`, `winget upgrade` or `npm install -g`. For Claude Code the
   * SDK then moves to the version that matches, when one is on offer.
   */
  async updateCli(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    const plan = await this.cliUpdatePlan(h)
    if (!plan || (!plan.run && !plan.manifest)) {
      throw invalidParams(
        plan
          ? t('agent.binaryInstall.unavailable', { command: plan.command })
          : t('agent.update.none', { agent: h.def.name }),
      )
    }
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const timeoutMs = this.timings.installMs
    const wasAvailable = h.detection?.state === 'available'
    const versionBefore = this.userProgram(h)?.version ?? null
    const verifyAfterUpdate = (): void => {
      if (wasAvailable && h.detection?.state !== 'available') {
        throw new Error(
          h.detection?.detail ?? t('agent.binaryInstall.incomplete', { agent: h.def.name }),
        )
      }
    }
    const settleCliUpdate = (): void => {
      const versionAfter = this.userProgram(h)?.version ?? null
      const remaining = this.cliUpdateVersion(h)
      // When the update command succeeds (exit 0) but the detected CLI version did not advance
      // (for example, the CLI's own update channel is already up to date behind a newer dist-tag),
      // skip this offered version so the update banner converges instead of looping endlessly.
      if (
        remaining &&
        versionBefore &&
        versionAfter &&
        compareVersions(versionAfter, versionBefore) <= 0
      ) {
        h.cliSkipped = remaining
        diagnostics.event(
          h.def.id,
          'update unchanged',
          `${versionAfter} (skipping offered ${remaining})`,
        )
        return
      }
      h.cliSkipped = null
    }
    if (plan.manifest) {
      const { spec, targetPath } = plan.manifest
      await this.runTask(
        h,
        'update',
        plan.command,
        async (signal, onOutput) => {
          if (platform === 'win32') {
            await this.stopRunningForWindowsCliUpdate(h)
            if (signal.aborted) return
          }
          diagnostics.event(h.def.id, 'update', plan.command)
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: h.def.name,
            spec,
            targetPath,
            platform,
            env: this.deps.env.agentEnv(),
            timeoutMs,
            signal,
            fetch: this.net,
            onOutput,
          })
          await this.refreshHarnesses([h], true)
          verifyAfterUpdate()
          settleCliUpdate()
        },
        (message) => t('agent.updateFailed', { agent: h.def.name, message }),
        h.cliMethod,
      )
      return
    }
    const run = plan.run!
    await this.runTask(
      h,
      'update',
      plan.command,
      async (signal, onOutput) => {
        if (platform === 'win32') {
          await this.stopRunningForWindowsCliUpdate(h)
          if (signal.aborted) return
        }
        diagnostics.event(h.def.id, 'update', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: os.homedir(),
          env: { ...this.deps.env.agentEnv(), ...run.env },
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure =
          programFailure(name, result, timeoutMs) ?? printedFailure(plan, result.output.toString())
        if (failure) throw new Error(failure)
        await this.refreshHarnesses([h], true)
        verifyAfterUpdate()
        settleCliUpdate()
        const update = this.updateOf(h)
        if (update && h.def.cli && !this.stopped && !this.targeted(h)) {
          await this.installUpdate(h, update, signal, onOutput)
        }
      },
      (message) => t('agent.updateFailed', { agent: h.def.name, message }),
      h.cliMethod,
    )
    // An SDK target that waited for a newer CLI may run on this one.
    if (this.targeted(h)) void this.autoUpdate(h)
  }

  /**
   * Windows locks running `.exe` images and loaded DLLs, so updating a CLI in place (especially
   * via `npm install -g`, which deletes unlocked sibling binaries and silently drops locked
   * optional platform packages) while Kettu holds its process open corrupts the install. Release
   * idle/prepared sessions and stop any running processes for `h` first; refuse while active
   * sessions still hold the process.
   */
  private async stopRunningForWindowsCliUpdate(h: Harness): Promise<void> {
    const agents = this.agentsOf(h)
    const hasRunning = agents.some((slot) =>
      Boolean(slot.launched || slot.starting || this.givenUpRuns(slot)),
    )
    if (!hasRunning) return
    const busyCountOf = (slot: Slot): number =>
      (this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id)
    if (agents.some((slot) => busyCountOf(slot) > 0)) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    for (const slot of agents) {
      if (this.hooks.liveSessions(slot.id) > 0) {
        await this.hooks.accountChanged(slot.id)
      }
      if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
        await this.hooks.dropPrepared(slot.id)
      }
    }
    if (this.liveSessionsOf(h) > 0) {
      throw new HostError('busy', t('agent.closeSessionsFirst', { agent: h.def.name }))
    }
    await this.stopAutoUpdate(h)
    await Promise.all(agents.map((slot) => this.stopProcess(slot)))
    if (agents.some((slot) => this.givenUpRuns(slot))) {
      throw new HostError('busy', t('agent.stillRunning', { agent: h.def.name }))
    }
  }

  /** The update the user's program takes, the way it was installed; null when that is unknown. */
  private async cliUpdatePlan(h: Harness): Promise<UpdatePlan | null> {
    // Custom launchers/wrappers and store/desktop-app-bundled CLIs must never run CLI self-updates.
    // The updater of a program another manager installed would put a second copy beside it.
    if (h.detection?.cliCustomLauncher || h.cliExternallyManaged || h.cliOtherManager) return null
    const mine = this.userProgram(h)
    if (!mine) return null
    const installs = { ...h.def.installs }
    installs.npm ??= this.programPackage(h) ?? undefined
    const channel = await this.readClaudeUpdateChannel(h)
    h.cliChannel = channel ?? null
    if (channel && channel !== 'latest' && installs.npm === h.def.installs?.npm) {
      installs.npmTag = channel
    }
    const platform = this.deps.platform
    const method = h.cliMethod
    if (
      h.cliLatest !== null &&
      mine.version &&
      h.detection?.cli?.problem?.kind !== 'too-old' &&
      compareVersions(h.cliLatest, mine.version) <= 0
    ) {
      return null
    }
    const targetVersion = this.cliUpdateVersion(h)
    // Pin only a remotely confirmed target version strictly newer than the installed binary so
    // native self-updates never downgrade or pin a too-old minimum floor.
    const pinnedVersion =
      targetVersion &&
      h.cliLatest !== null &&
      targetVersion === h.cliLatest &&
      (!mine.version || compareVersions(targetVersion, mine.version) > 0)
        ? targetVersion
        : null
    if (method) {
      const global = h.cliGlobal
      // A copy npm installed outside a global prefix, such as into a project, is not what
      // `npm install -g` updates. Claude Code's legacy `~/.claude/local` wrapper updates itself
      // via `claude update`.
      if (method === 'npm' && !global?.dir) {
        if (
          h.def.id === 'claude-code' &&
          platform !== 'win32' &&
          isLegacyClaudeLocalPath(mine.path, os.homedir(), platform)
        ) {
          return selfUpdatePlan(installs, mine.path, platform, false)
        }
        return null
      }
      // pnpm's own store alone does not say which global dir runs it.
      if (method === 'pnpm' && !global?.dir) return null
      // Within a range, or for a native CLI with version-pinned self-update, pass the exact target
      // version so execution aligns with detection.
      const version = this.ownRange(h)
        ? targetVersion
        : method === 'script' && installs.selfUpdateVersion
          ? pinnedVersion
          : null
      const plan = await updatePlan(installs, method, {
        platform,
        env: this.deps.env.agentEnv(),
        npm: this.deps.env.nodeProbe().npmPath,
        isExecutable: (file) => isExecutableFile(file, platform),
        program: mine.path,
        npmPrefix: method === 'npm' ? (global?.dir ?? null) : null,
        globalDir: method === 'npm' ? null : (global?.dir ?? null),
        brewCask: method === 'brew' ? h.cliBrewCask : null,
        ...(version ? { version } : {}),
      })
      if (plan) return plan
    }
    if (method === null) {
      // Standalone CLIs (like `agy`, `codex`, `claude`, `pi`) that live outside a package manager
      // store can self-update in place from custom paths.
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, true, pinnedVersion)
      if (selfPlan) return selfPlan
    }
    const manifestSpec = installs.manifestUpdate
    if (manifestSpec && (method === null || method === 'script')) {
      const selfPlan = selfUpdatePlan(installs, mine.path, platform, method === null, pinnedVersion)
      if (selfPlan) return selfPlan
      const manifestUrl = manifestSpec.urls(platform, process.arch)[0]
      if (manifestUrl) {
        return {
          command: manifestUpdateCommand(manifestUrl, mine.path),
          run: null,
          manifest: { spec: manifestSpec, targetPath: mine.path },
        }
      }
    }
    return null
  }

  /** Why no command updates the user's program, for one a newer version is out for. */
  private manualUpdate(h: Harness): AgentCliManual {
    if (h.detection?.cliCustomLauncher) return { reason: 'launcher' }
    if (h.cliExternallyManaged) return { reason: 'app' }
    if (h.cliOtherManager) return { reason: 'manager', manager: h.cliOtherManager }
    if ((h.cliMethod === 'npm' || h.cliMethod === 'pnpm') && !h.cliGlobal?.dir) {
      return { reason: 'not-global', manager: h.cliMethod }
    }
    return { reason: h.cliMethod ? 'unsupported' : 'unknown' }
  }

  /**
   * Skips the harness's current update in the sidebar's notice, until a newer adapter or CLI is
   * found. Installing an update clears the skip.
   */
  async skipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    const update = this.updateOf(h)
    const cli = this.cliUpdateVersion(h)
    // The update can be gone by the time the click arrives, as when it installed meanwhile.
    if (!update && !cli) return
    if (update) h.skipped = update
    if (cli) h.cliSkipped = cli
    this.emit(this.home(h))
  }

  /** Offers the harness's skipped update again, as Undo in the sidebar's list does. */
  async unskipUpdate(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    if (!h.skipped && !h.cliSkipped) return
    h.skipped = null
    h.cliSkipped = null
    this.emit(this.home(h))
  }

  /**
   * Installs a harness that is missing: the user's own program by one of its routes, or a package
   * harness's pinned adapter now, without starting it. A package harness's vendor route, when one
   * is picked, installs the user's own program, which then runs in place of Kettu's. Resolves when
   * done or cancelled.
   */
  async install(agentId: AgentId, method?: AgentInstallMethod['id']): Promise<void> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    // The user's program an SDK runs is installed first; one found too old is updated instead.
    const cliMissing = h.detection?.state === 'not-installed' && !h.detection.cli
    if (h.def.cli && h.def.launch.kind === 'package' && cliMissing) {
      return this.installProgram(h, method)
    }
    switch (h.def.launch.kind) {
      case 'package':
        return method && h.def.installs && !h.def.cli
          ? this.installProgram(h, method)
          : this.installNow(h)
      case 'binary':
        return this.installProgram(h, method)
      case 'uvx':
        return this.installUvx(h)
      case 'node-script':
        throw invalidParams(t('detect.notInstalledByKettu', { agent: h.def.name }))
    }
  }

  /**
   * What each way of installing the harness brings, for the install window: Kettu's own copy of
   * its npm or uvx package first, then its vendor's routes and the Registry's archive.
   */
  async installOffer(agentId: AgentId): Promise<InstallOffer> {
    const { h } = this.slot(agentId)
    await this.detectAll()
    const { def } = h
    const { launch } = def
    const { platform } = this.deps
    const node = this.deps.env.nodeProbe()
    const env = this.deps.env.agentEnv()
    // Claude Code's SDK installs on its first start, beside the user's own `claude`.
    const ownPackage = (launch.kind === 'package' && !def.cli) || launch.kind === 'uvx'
    const version = ownPackage ? (this.versionChoice(h)?.wanted ?? null) : null
    const copy = version ? { version, bytes: h.sizes.get(version) ?? null } : null
    const npmRoute = h.installPlans.some((plan) => plan.id === 'npm')
    const packages = [
      ...(copy && launch.kind === 'package' ? [launch.package] : []),
      ...(npmRoute && def.installs?.npm ? [def.installs.npm] : []),
    ]
    const [npm, uvx] = await Promise.all([
      packages.length > 0 ? this.npmConfig(h, node.npmPath, npmConfigKeys(packages), env) : null,
      launch.kind === 'uvx'
        ? findCommand('uvx', {
            platform,
            env,
            isExecutable: (file) => isExecutableFile(file, platform),
          })
        : null,
    ])
    let uvVersion: string | null = null
    if (uvx && def.requiresUv) {
      const asked = await this.askVersion(uvx, env)
      if ('version' in asked) uvVersion = asked.version
    }
    return installOffer({
      def,
      platform,
      home: os.homedir(),
      root: this.deps.adaptersDir,
      plans: h.installPlans,
      copy,
      node,
      uv: { found: !!uvx, version: uvVersion },
      npm,
    })
  }

  /** `npm config get` of these keys, asked once until the next redetect; null when npm fails. */
  private npmConfig(
    h: Harness,
    npm: string | null,
    keys: string[],
    env: Env,
  ): Promise<NpmConfig | null> {
    if (!npm) return Promise.resolve(null)
    const key = `${h.def.id} ${keys.join(' ')}`
    const known = this.npmConfigs.get(key)
    if (known) return known
    const read = (async () => {
      const run = await runNpm({
        npm,
        args: ['config', 'get', ...keys],
        cwd: os.homedir(),
        env,
        platform: this.deps.platform,
        timeoutMs: this.timings.updateViewMs,
      })
      const failure = programFailure('npm', run, this.timings.updateViewMs)
      if (!failure) return parseNpmConfig(run.stdout)
      this.deps.diagnostics.log(
        'warn',
        `${h.def.name}: npm's configuration was not read: ${failure}`,
      )
      this.npmConfigs.delete(key)
      return null
    })()
    this.npmConfigs.set(key, read)
    return read
  }

  /** Fetches Kettu's copy of a uvx harness into uv's cache and records its version on disk. */
  private async installUvx(h: Harness): Promise<void> {
    const { launch } = h.def
    const agent = h.def.name
    const harnessId = h.def.id
    if (launch.kind !== 'uvx') throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (h.detection?.state === 'available') return
    const choice = this.versionChoice(h)
    if (!choice) {
      throw new HostError('agent_unavailable', t('detect.noVersion', { agent }), {
        agentId: harnessId,
        state: 'not-installed',
      })
    }
    const { platform, diagnostics } = this.deps
    const env = this.deps.env.agentEnv()
    const uvx = await findCommand('uvx', {
      platform,
      env,
      isExecutable: (file) => isExecutableFile(file, platform),
    })
    if (!uvx) {
      throw new HostError(
        'agent_unavailable',
        t('detect.commandMissing', { command: 'uvx', hint: t(h.def.install.hint) }),
        { agentId: harnessId, state: 'not-installed' },
      )
    }
    if (h.def.requiresUv) {
      const asked = await this.askVersion(uvx, env)
      if ('version' in asked && compareVersions(asked.version, h.def.requiresUv) < 0) {
        throw new HostError(
          'agent_unavailable',
          t('detect.uvOutdated', {
            agent,
            required: h.def.requiresUv,
            installed: asked.version,
          }),
          { agentId: harnessId, state: 'not-installed' },
        )
      }
    }
    this.assertNoInstall(h)
    const version = choice.wanted
    const args = uvxFetchArgs(launch.package, version, launch.with)
    const command = formatCommand({ command: 'uvx', args }, platform)
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      command,
      async (signal, onOutput) => {
        diagnostics.event(harnessId, 'install', command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: uvx,
          args,
          cwd: os.homedir(),
          env,
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const problem = programFailure('uvx', result, timeoutMs)
        if (problem) throw new Error(problem)
        await writeUvxVersion(this.deps.adaptersDir, harnessId, version)
        await this.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(h.detection?.detail ?? t('agent.cannotInstall', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
    )
  }

  /** Installs Kettu's copy of a package harness when the user asks, which a start waits for. */
  private async installNow(h: Harness): Promise<void> {
    const home = this.home(h)
    const agentId = home.id
    if (h.installing) {
      await h.installing
      return
    }
    if (!home.starting && h.detection?.state !== 'available') await this.detect(h)
    const detection = h.detection
    if (detection?.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.cannotInstall', { agent: h.def.name }),
        { agentId, state: detection?.state ?? 'not-installed' },
      )
    }
    if (detection.adapter?.installed) return
    // A start that installs first.
    const starting = this.agentsOf(h).find((slot) => slot.starting)?.starting
    if (starting) {
      await starting
      return
    }
    this.assertNoInstall(h)
    const run = (async () => {
      try {
        await this.installPackage(home, { fallback: false })
        home.state = 'available'
      } catch (error) {
        if (error instanceof InstallCancelled) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          return
        }
        const message = (error as Error).message
        // An older install still runs, so the agent stays usable and only this install failed.
        if (detection.adapter?.fallback) {
          home.state = h.detection?.state ?? 'available'
          home.detail = null
          throw new HostError('agent_error', message, { agentId })
        }
        home.state = 'failed'
        home.detail = message
        throw new HostError('agent_unavailable', home.detail, { agentId, state: 'failed' })
      } finally {
        this.emit(home)
      }
    })()
    h.installing = run
    try {
      await run
    } finally {
      h.installing = null
    }
  }

  /** Installs the harness's program by one of its vendor's routes, or the registry's archive. */
  private async installProgram(
    h: Harness,
    methodId: AgentInstallMethod['id'] | undefined,
  ): Promise<void> {
    const installs = h.def.installs
    const agent = h.def.name
    if (!installs) throw invalidParams(t('detect.notInstalledByKettu', { agent }))
    if (this.programRuns(h)) {
      throw invalidParams(t('agent.alreadyInstalled', { agent }))
    }
    const plan = methodId
      ? h.installPlans.find((candidate) => candidate.id === methodId)
      : h.installPlans.find((candidate) => candidate.available)
    if (!plan) {
      throw invalidParams(
        methodId
          ? t('agent.binaryInstall.methodMissing', { agent, method: methodId })
          : t('agent.binaryInstall.noMethod', { agent }),
      )
    }
    if (!plan.available) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    if (plan.id === 'archive') return this.installArchive(h, plan)
    if (plan.manifest) {
      const manifest = plan.manifest
      this.assertNoInstall(h)
      const { platform, diagnostics } = this.deps
      const home = os.homedir()
      const env = this.deps.env.agentEnv()
      const configuredBinary = this.deps.settings().agents[h.def.id]?.binaryPath ?? null
      if (
        configuredBinary &&
        (await (this.deps.isDesktopApp
          ? this.deps.isDesktopApp(configuredBinary)
          : isDesktopAppBinary(configuredBinary, platform)))
      ) {
        const { launch } = h.def
        const command =
          h.def.cli?.command ??
          (launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null)
        throw invalidParams(
          command
            ? t('detect.programDesktopAppCommand', {
                agent,
                path: configuredBinary,
                command,
              })
            : t('detect.programDesktopApp', { agent, path: configuredBinary }),
        )
      }
      const targetPath = configuredBinary ?? manifest.spec.defaultTarget(env, platform, home)
      const timeoutMs = this.timings.installMs
      await this.runTask(
        h,
        'install',
        manifestUpdateCommand(manifest.url, targetPath),
        async (signal, onOutput) => {
          diagnostics.event(h.def.id, 'install', manifestUpdateCommand(manifest.url, targetPath))
          await (this.deps.installManifestBinary ?? installManifestBinary)({
            name: agent,
            spec: manifest.spec,
            targetPath,
            platform,
            env,
            timeoutMs,
            signal,
            fetch: this.net,
            onOutput,
          })
          this.cliVersions.clear()
          await Promise.all([...this.harnesses.values()].map((other) => this.detect(other)))
          if (this.programRuns(h)) return
          const folder = await installedFolder(plan, installs, {
            platform,
            home,
            npmPrefix: () => this.npmPrefix(plan.tool),
          })
          const { launch } = h.def
          const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
          const command = h.def.cli?.command ?? own ?? agent
          throw new Error(
            folder
              ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
              : t('agent.binaryInstall.notFound', { agent, command }),
          )
        },
        (message) => t('agent.installFailed', { agent, message }),
        plan.id,
      )
      return
    }
    const run = plan.run
    if (!run) {
      throw invalidParams(t('agent.binaryInstall.unavailable', { command: plan.command }))
    }
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const home = os.homedir()
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const result = await (this.deps.runProgram ?? runProgram)({
          program: run.program,
          args: run.args,
          cwd: home,
          env: this.deps.env.agentEnv(),
          platform,
          timeoutMs,
          signal,
          onOutput,
        })
        const name = path.basename(run.program).replace(/\.(?:cmd|exe)$/i, '')
        const failure = programFailure(name, result, timeoutMs)
        if (failure) throw new Error(failure)
        // The script adds its folder to PATH in shell startup files, which a new login shell reads.
        await this.deps.env.reload()
        this.cliVersions.clear()
        await Promise.all([...this.harnesses.values()].map((other) => this.detect(other)))
        if (this.programRuns(h)) return
        const folder = await installedFolder(plan, installs, {
          platform,
          home,
          npmPrefix: () => this.npmPrefix(plan.tool),
        })
        const { launch } = h.def
        const own = launch.kind === 'binary' || launch.kind === 'package' ? launch.command : null
        const command = h.def.cli?.command ?? own ?? agent
        throw new Error(
          folder
            ? t('agent.binaryInstall.notOnPath', { agent, command, folder })
            : t('agent.binaryInstall.notFound', { agent, command }),
        )
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /**
   * Whether detection found the harness's program to run: for a package harness, the user's own,
   * since one without it is available only to install Kettu's.
   */
  private programRuns(h: Harness): boolean {
    const detection = h.detection
    return detection?.state === 'available' && (h.def.launch.kind !== 'package' || !!detection.cli)
  }

  /** Downloads the registry's archive for the harness, then detects again so it turns available. */
  private async installArchive(h: Harness, plan: InstallPlan): Promise<void> {
    const archive = plan.archive
    if (!archive) throw invalidParams(t('agent.binaryInstall.noArchive', { agent: h.def.name }))
    this.assertNoInstall(h)
    const { platform, diagnostics } = this.deps
    const agent = h.def.name
    const timeoutMs = this.timings.installMs
    await this.runTask(
      h,
      'install',
      plan.command,
      async (signal, onOutput) => {
        diagnostics.event(h.def.id, 'install', plan.command)
        const installed = await (this.deps.installArchive ?? installArchive)({
          root: this.deps.adaptersDir,
          agentId: h.def.id,
          version: archive.version,
          url: archive.url,
          ...(archive.sha256 ? { sha256: archive.sha256 } : {}),
          cmd: archive.cmd,
          ...(archive.args ? { args: archive.args } : {}),
          ...(archive.bare ? { bare: true as const } : {}),
          platform,
          env: this.deps.env.agentEnv(),
          timeoutMs,
          signal,
          onOutput,
        })
        // A vendor file with no hash from the registry is installed, and the measured hash logged.
        if (!archive.sha256) {
          diagnostics.log(
            'warn',
            `${archive.url} has no SHA-256 in the registry; installed the file with ${installed.sha256}.`,
          )
        }
        await this.detect(h)
        if (h.detection?.state === 'available') return
        throw new Error(t('agent.binaryInstall.incomplete', { agent }))
      },
      (message) => t('agent.installFailed', { agent, message }),
      plan.id,
    )
  }

  /** `npm prefix -g`, the folder global installs go to; null when npm does not say. */
  private async npmPrefix(npm: string | null): Promise<string | null> {
    if (!npm) return null
    const run = await (this.deps.runProgram ?? runProgram)({
      program: npm,
      args: ['prefix', '-g'],
      cwd: os.homedir(),
      env: this.deps.env.agentEnv(),
      platform: this.deps.platform,
      timeoutMs: this.timings.updateViewMs,
    })
    const prefix = run.code === 0 ? run.stdout.trim() : ''
    return prefix === '' ? null : prefix
  }

  /** Runs an install or update as the harness's task, with its progress, failure and cancel. */
  private async runTask(
    h: Harness,
    kind: AgentTask['kind'],
    command: string,
    work: (signal: AbortSignal, onOutput: (text: string) => void) => Promise<void>,
    failure: (message: string) => string,
    method: AgentTask['method'] = null,
  ): Promise<void> {
    // Nothing installs once the quit has begun, as though cancelled at once.
    if (this.stopped) return
    const abort = new AbortController()
    h.taskOutput.clear()
    h.task = { kind, state: 'running', command, method, error: null }
    h.taskAbort = abort
    this.emit(this.home(h))
    const run = (async () => {
      try {
        await work(abort.signal, (text) => this.onTaskOutput(h, text))
        h.task = null
      } catch (error) {
        if (abort.signal.aborted) {
          h.task = null
          return
        }
        const message = failure((error as Error).message)
        this.deps.diagnostics.event(h.def.id, `${kind} failed`, message)
        h.task = { kind, state: 'failed', command, method, error: message }
        throw new HostError('agent_error', message, { agentId: h.def.id })
      } finally {
        h.taskAbort = null
        this.emit(this.home(h))
      }
    })()
    h.taskRun = run
    try {
      await run
    } finally {
      if (h.taskRun === run) h.taskRun = null
    }
  }

  /**
   * Stops a running install or update, its process tree and its partial directory included, or
   * clears one that failed. Resolves once it has stopped.
   */
  async cancelTask(agentId: AgentId): Promise<void> {
    const { h } = this.slot(agentId)
    if (h.task?.state === 'failed') {
      h.task = null
      this.emit(this.home(h))
      return
    }
    if (h.task?.state === 'running') {
      h.taskAbort?.abort()
      await h.taskRun?.catch(() => {})
      return
    }
    // A package harness's first-use install, whether a start or Install asked for it.
    if (h.installAbort) {
      h.installAbort.abort()
      await Promise.all([
        h.installing?.catch(() => {}),
        ...this.agentsOf(h).map((slot) => slot.starting?.catch(() => {})),
      ])
    }
  }

  /**
   * A failed task whose aim was reached some other way: the harness was installed meanwhile, such
   * as by a program picked in Settings, or the update it was for is no longer offered.
   */
  private taskSettled(h: Harness): boolean {
    if (h.task?.kind === 'update') {
      return (
        h.detection?.state === 'available' && this.updateOf(h) === null && !this.cliUpdateVersion(h)
      )
    }
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    return h.detection?.state === 'available' && (!adapter || !!adapter.current)
  }

  private onTaskOutput(h: Harness, text: string): void {
    this.deps.diagnostics.stderr(h.def.id, text)
    h.taskOutput.push(text)
    const home = this.home(h)
    home.progressTimer ??= setTimeout(() => {
      home.progressTimer = null
      this.emit(home)
    }, this.timings.progressMs)
  }

  /** Clears `failed` and starts the agent again when live sessions need it. */
  async retry(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (slot.state === 'failed') {
      slot.failures = []
      slot.state = 'available'
      slot.detail = null
      slot.preferredFailed = null
      await this.detect(slot.h)
    }
    if (this.hooks.liveSessions(agentId) > 0 && !slot.runtime) await this.ensureReady(agentId)
  }

  /** Arms or clears the idle stop after the agent's live session count changed. */
  sessionsChanged(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    this.scheduleDeferredLimitsFlush(slot)
    const live = this.hooks.liveSessions(agentId)
    if (live === 0 && slot.openCodeRestartPending && !this.stopped) {
      this.scheduleOpenCodePendingFlush(slot)
      return
    }
    const busy = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
    if (busy === 0 && slot.proxyRestartPending && !this.stopped) {
      this.scheduleProxyPendingFlush(slot)
      return
    }
    if (busy === 0 && slot.codexRestartPending && !this.stopped) {
      this.scheduleCodexPendingFlush(slot)
      return
    }
    if (
      !this.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) || (live === 0 && slot.claudeRestartPending))
    ) {
      this.scheduleClaudePendingFlush(slot)
      return
    }
    if (live === 0 && slot.unhealthyRestartPending && !this.stopped) {
      this.scheduleUnhealthyPendingFlush(slot)
      return
    }
    if (slot.def.id === 'antigravity' && !this.stopped) {
      this.flushPendingAntigravityOptions(slot)
    }
    if (live > 0 || !slot.runtime) {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      return
    }
    slot.idleTimer ??= setTimeout(() => {
      slot.idleTimer = null
      if (this.hooks.liveSessions(agentId) === 0 && !slot.signInAbort) {
        this.deps.diagnostics.event(agentId, 'idle stop')
        void this.stop(agentId)
      }
    }, this.timings.idleMs)
  }

  /**
   * Notifies the manager that a session of `agentId` changed its busy state (turn, approval, or
   * background work). Flushes any deferred Antigravity limits read once that account home is idle.
   */
  sessionActivityChanged(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    const busy = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
    const agyBusy =
      slot.def.id === 'antigravity'
        ? (this.hooks.activeTurnSessions ?? this.hooks.busySessions ?? this.hooks.liveSessions)(
            agentId,
          )
        : busy
    const wasBusy = slot.agyWasBusy
    slot.agyWasBusy = agyBusy > 0
    const becameIdle = wasBusy && agyBusy === 0
    // When sessions become idle or pause into background wait, flush deferred reads and follow up
    // on expired or cooldown-eligible Antigravity limits.
    this.scheduleDeferredLimitsFlush(slot, true, becameIdle)
    if (slot.def.id === 'antigravity' && agyBusy === 0 && !this.stopped) {
      this.flushPendingAntigravityOptions(slot)
    }
    if (busy === 0 && slot.proxyRestartPending && !this.stopped) {
      this.scheduleProxyPendingFlush(slot)
    }
    if (busy === 0 && slot.codexRestartPending && !this.stopped) {
      this.scheduleCodexPendingFlush(slot)
    }
    if (
      !this.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) ||
        (this.hooks.liveSessions(agentId) === 0 && slot.claudeRestartPending))
    ) {
      this.scheduleClaudePendingFlush(slot)
    }
    if (!this.stopped && this.hooks.liveSessions(agentId) === 0 && slot.unhealthyRestartPending) {
      this.scheduleUnhealthyPendingFlush(slot)
    }
  }

  /**
   * Immediately recycles an unhealthy agent runtime when no sessions remain attached, or queues
   * an immediate recycle once the runtime becomes idle (instead of keeping it alive for `idleMs`).
   */
  async recycleUnhealthy(agentId: AgentId, reason = 'unhealthy subprocess'): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot || !slot.runtime || this.stopped) return
    const live = this.hooks.liveSessions(agentId)
    const busy = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
    if (live === 0 && busy === 0) {
      slot.unhealthyRestartPending = false
      this.deps.diagnostics.event(agentId, 'unhealthy recycle', reason)
      await this.stopProcess(slot)
      return
    }
    if (!slot.runtime.init.capabilities.closeSession) {
      slot.unhealthyRestartPending = true
    }
  }

  private scheduleUnhealthyPendingFlush(slot: Slot): void {
    if (slot.unhealthyIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.unhealthyIdleFlush = (async () => {
      try {
        if (this.stopped || !slot.unhealthyRestartPending) return
        if (this.hooks.liveSessions(slot.id) > 0) return
        if ((this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id) > 0) return
        slot.unhealthyRestartPending = false
        if (slot.runtime) {
          this.deps.diagnostics.event(slot.id, 'unhealthy recycle', 'idle after poisoned state')
          await this.stopProcess(slot)
        }
      } finally {
        slot.unhealthyIdleFlush = null
      }
    })()
  }

  /**
   * Probes whether a running shared agent connection still responds to lightweight control-plane
   * checks; immediately terminates and detaches the process if the probe times out.
   */
  async probeUnresponsive(agentId: AgentId, reason: string): Promise<boolean> {
    const slot = this.slots.get(agentId)
    if (!slot || this.stopped || slot.intentionalStop || slot.stopping) return false
    const runtime = slot.runtime
    const launched = slot.launched
    if (!runtime || !launched || runtime.connection.isClosed) return false
    if (!runtime.connection.probeLiveness) return false
    if (slot.livenessCheck) return slot.livenessCheck
    const check = (async (): Promise<boolean> => {
      const alive = await runtime.connection.probeLiveness!().catch(() => true)
      if (alive || this.stopped || slot.launched !== launched || runtime.connection.isClosed) {
        return false
      }
      await this.terminateUnresponsive(slot, launched, reason)
      return true
    })().finally(() => {
      if (slot.livenessCheck === check) slot.livenessCheck = null
    })
    slot.livenessCheck = check
    return check
  }

  /**
   * Force-terminates a wedged or runtime-panicked agent process immediately without waiting for
   * active sessions to go idle. Closes the connection first to unblock pending RPCs and leaves
   * `intentionalStop` false so `onExit`/`letGo` notifies sessions via `agentExited`. During a start
   * it fails that start, which ends the process itself. Null when nothing was done.
   */
  private terminateUnresponsive(
    slot: Slot,
    launched: AgentRun,
    reason: string,
  ): Promise<void> | null {
    if (
      this.stopped ||
      slot.intentionalStop ||
      slot.stopping ||
      slot.launched !== launched ||
      slot.terminatingLaunched === launched
    ) {
      return null
    }
    if (slot.starting) {
      if (!slot.failStart) return null
      this.deps.diagnostics.event(slot.id, 'unhealthy start', reason)
      slot.failStart(reason)
      return Promise.resolve()
    }
    slot.terminatingLaunched = launched
    slot.unresponsiveReason = reason
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    this.deps.diagnostics.event(slot.id, 'unhealthy terminate', reason)
    this.deps.diagnostics.log(
      'warn',
      `${slot.name} became unresponsive (${reason}); terminating process`,
    )
    const connection = slot.runtime?.connection ?? null
    slot.state = 'stopping'
    this.emit(slot)
    const stopRun = this.noteTree(launched)
      .then(() => launched.stop(this.tools()))
      .then((info) => {
        if (!launched.hasExited) this.letGo(slot, launched, info)
        return this.reapTree(slot, launched)
      })
    slot.stopping = stopRun
    connection?.close()
    return stopRun.finally(() => {
      if (slot.stopping === stopRun) slot.stopping = null
      if (slot.terminatingLaunched === launched) slot.terminatingLaunched = null
    })
  }

  async stop(agentId: AgentId): Promise<void> {
    const slot = this.slot(agentId)
    // An install runs for the whole harness, so only a quit stops it.
    if (this.stopped) {
      slot.h.installAbort?.abort(QUIT_REASON)
      if (slot.h.installing) await slot.h.installing.catch(() => {})
    }
    await this.stopProcess(slot)
  }

  /**
   * Stops the agent's process, after a start in progress settles. A quit does not wait for a
   * start that has launched its process, up to 30 s of `initialize`: it stops that process now.
   */
  private async stopProcess(slot: Slot): Promise<void> {
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    slot.launchAbort?.abort()
    if (slot.stopping) await slot.stopping
    if (slot.starting && !(this.stopped && slot.launched)) await slot.starting.catch(() => {})
    // The hidden session that read the options goes before the agent does. Only its removal is
    // waited for, not a `session/new` still unanswered, whose late answer is removed anyway.
    if (slot.optionsRemoval) await settledWithin(slot.optionsRemoval, REMOVAL_WAIT_MS)
    const launched = slot.launched
    if (!launched) return
    slot.intentionalStop = true
    slot.state = 'stopping'
    this.emit(slot)
    slot.stopping = this.noteTree(launched)
      .then(() => launched.stop(this.tools()))
      .then((info) => {
        if (!launched.hasExited) this.letGo(slot, launched, info)
        return this.reapTree(slot, launched)
      })
    try {
      await slot.stopping
    } finally {
      slot.stopping = null
    }
  }

  /** Whether a process of the agent that its stop gave up still runs. */
  private givenUpRuns(slot: Slot): boolean {
    return [...this.givenUp].some(([launched, owner]) => owner === slot && !launched.hasExited)
  }

  /**
   * Gives up a process its stop did not end, such as one whose `taskkill` failed: its stdin is
   * closed, so its runtime is never handed out again, and the next start runs a new process. It
   * stays listed for main until it exits, and its tree is stopped once more now and at quit.
   */
  private letGo(slot: Slot, launched: AgentRun, info: ExitInfo): void {
    if (slot.launched !== launched) return
    const { diagnostics } = this.deps
    diagnostics.event(slot.id, 'stop failed', describeExit(info))
    diagnostics.log('warn', `${slot.name} did not stop: ${describeExit(info)}`)
    slot.runtime?.connection.close()
    slot.launched = null
    slot.runtime = null
    slot.terminatingLaunched = null
    slot.livenessCheck = null
    const unresponsiveReason = slot.unresponsiveReason
    slot.unresponsiveReason = null
    this.clearOpenCodeRuntimeState(slot)
    this.clearCodexRuntimeState(slot)
    this.clearClaudeRuntimeState(slot)
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    slot.optionsRefreshPending = false
    slot.agyOptionsRefreshPending = false
    this.givenUp.set(launched, slot)
    this.emitProcesses()
    void this.reapTree(slot, launched)
    // A start that failed reports itself.
    if (slot.starting) return
    if (!slot.intentionalStop) {
      const exitInfo: ExitInfo =
        unresponsiveReason && !info.error ? { ...info, error: unresponsiveReason } : info
      slot.lastExit = { at: Date.now(), info: exitInfo }
      this.hooks.agentExited(slot.id, exitInfo)
      if (this.recordFailure(slot)) {
        slot.state = 'failed'
        slot.detail = t('agent.stoppedTooOften', {
          detail: t('agent.exited', { exit: exitText(slot.name, exitInfo) }),
          count: this.timings.maxFailures,
        })
        this.emit(slot)
        return
      }
    }
    slot.state = slot.h.detection?.state ?? 'available'
    slot.detail = null
    this.emit(slot)
  }

  /** Only a quit is short of time, and only it gets the process tools' short limits. */
  private tools(): ToolOptions {
    return { quitting: this.stopped }
  }

  private noteTree(launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null || launched.hasExited) return Promise.resolve()
    return trees.note({ pid: launched.pid, startedAt: launched.startedAt }, this.tools())
  }

  /** What the agent's process left behind once it exited: CLIs, servers, commands it ran. */
  private reapTree(slot: Slot, launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null) return Promise.resolve()
    const root = { pid: launched.pid, startedAt: launched.startedAt }
    return trees.reap(root, slot.name, this.tools())
  }

  /**
   * Stops every agent in parallel, with the documented sequence, and every task and check, for a
   * quit. After `quitStopMs` it kills what still runs instead, so that the host still writes the
   * process record before main kills it; what that misses stays in the process record for the next host.
   */
  async stopAll(): Promise<void> {
    this.stopped = true
    this.agyLogin.dispose()
    this.updateChecksScheduled = false
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = null
    if (this.registryTimer) clearTimeout(this.registryTimer)
    this.registryTimer = null
    if (this.limitsTimer) clearInterval(this.limitsTimer)
    this.limitsTimer = null
    this.openCodeWatchEnabled = false
    for (const unwatch of this.openCodeWatchers.values()) unwatch()
    this.openCodeWatchers.clear()
    this.deferredLimitsHomes.clear()
    for (const slot of this.slots.values()) {
      slot.launchAbort?.abort(QUIT_REASON)
      this.clearAntigravityLimitsDeferred(slot)
      slot.openCodeRestartPending = false
      slot.openCodeOptionsDirty = false
      slot.openCodeProbedFingerprint = null
      slot.codexRestartPending = false
      slot.codexOptionsDirty = false
      slot.codexProbedFingerprint = null
      slot.claudeRefreshPending = false
      slot.claudeRestartPending = false
      slot.claudeOptionsDirty = false
      slot.claudeProbedFingerprint = null
      if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    this.updateAbort?.abort(QUIT_REASON)
    const slots = [...this.slots.values()]
    const harnesses = [...this.harnesses.values()]
    for (const h of harnesses) h.taskAbort?.abort(QUIT_REASON)
    const stops = Promise.all([
      this.updateCheck,
      ...harnesses.map((h) => this.stopAutoUpdate(h, QUIT_REASON)),
      ...harnesses.map((h) => h.taskRun?.catch(() => {})),
      ...slots.map((slot) => this.stop(slot.id)),
      ...slots.map((slot) => this.cancelAntigravityUsage(slot, QUIT_REASON)),
      ...[...this.givenUp].map(([launched, slot]) => this.reapTree(slot, launched)),
    ]).then(() => true)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.timings.quitStopMs)
    })
    const stopped = await Promise.race([stops, late])
    clearTimeout(timer)
    if (stopped) return
    const running = [...slots.map((slot) => [slot.launched, slot] as const), ...this.givenUp]
    await Promise.all(
      running.map(([launched, slot]) => {
        if (!launched || launched.hasExited) return
        this.deps.diagnostics.log(
          'warn',
          `${slot.name} had not stopped ${this.timings.quitStopMs / 1000} s into the quit; killing it`,
        )
        return launched.kill()
      }),
    )
  }

  // Sign-in, account and limits.

  private connectionHooks(slot: Slot, generation: number): ConnectionHooks {
    const { diagnostics, acpMessages } = this.deps
    const agentId = slot.id
    const protocol = protocolFor(slot.def, this.deps, slot.protocol)
    const acp = protocol === 'acp' || protocol === 'acp-folders' || protocol === 'acp-providers'
    return {
      traffic: (direction, message) => {
        if (direction === 'in' && slot.runGeneration === generation) slot.heard++
        diagnostics.traffic(agentId, direction, message)
        if (acp) acpMessages?.add(agentId, direction, message)
        for (const run of this.processesOf(slot)) {
          if (run.pid != null) this.deps.trees?.active({ pid: run.pid, startedAt: run.startedAt })
        }
      },
      account: (account) => this.setAccount(slot, account),
      balances: (balances) => {
        if (
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          this.isOfficialDisabled(agentId)
        ) {
          return
        }
        if (JSON.stringify(slot.balances) === JSON.stringify(balances)) return
        slot.balances = balances
        this.emit(slot)
      },
      codexCredits: (state, observedAt) => {
        if (
          slot.def.id !== 'codex' ||
          throughGateway(slot) ||
          codexWithoutChatGptAuth(slot) ||
          this.isOfficialDisabled(agentId)
        ) {
          return
        }
        slot.codexCreditsState = state
        slot.codexCreditsObservedAt = observedAt
        if (state === 'unavailable') {
          this.revokeCodexExtraUsage(slot, observedAt)
        }
      },
      modelProviders: (providers) => {
        if (JSON.stringify(providers) === JSON.stringify(slot.modelProviders)) return
        slot.modelProviders = providers
        this.emit(slot)
      },
      signInShown: (method) => {
        slot.answeredSignIn = method
        slot.signInAnswered = true
        const decided = this.decideSignIn(slot)
        if (antigravityLimitsRead(decided) === 'read') {
          if (slot.limitsUnsupported && slot.agyLimitsReason === null) {
            slot.limitsUnsupported = false
            slot.limitsReadAt = 0
          }
        } else if (this.antigravityHasNoPlan(slot, decided)) {
          this.clearAntigravityLimitsDeferred(slot)
        }
        // No ACP session reports Google Antigravity's limits, so read them once a Google plan
        // sign-in is observed.
        if (
          !this.hasLimits(slot.id) ||
          antigravityLimitsRead(decided) !== 'read' ||
          slot.agyLimitsReason !== null ||
          slot.limits.size > 0 ||
          slot.balances.length > 0
        ) {
          return
        }
        this.refreshLimits(slot.id).catch((error: unknown) => {
          const message = (error as Error).message
          this.deps.diagnostics.log('warn', `${slot.name}: the plan limits read failed: ${message}`)
        })
      },
      authState: (state) => {
        if (state === 'authenticated' || state === 'not_required') {
          slot.proxyAuthGuardSeq++
          slot.proxySuppressedAuth = false
          const before = accountSnapshot(slot)
          slot.signIn = 'signed-in'
          slot.credentialExpired = false
          this.emit(slot)
          if (accountIdentityChanged(before, accountSnapshot(slot))) {
            this.resetLimitsBackoff(slot)
            void this.hooks.accountChanged(slot.id)
          }
          return
        }
        if (state === 'unauthenticated') {
          this.guardAuthFlip(slot, () => {
            const before = accountSnapshot(slot)
            slot.signIn = 'required'
            slot.account = null
            this.emit(slot)
            if (accountIdentityChanged(before, accountSnapshot(slot))) {
              this.resetLimitsBackoff(slot)
              void this.hooks.accountChanged(slot.id)
            }
          })
        }
      },
      ignored: (sessionId, what) => diagnostics.ignored(agentId, sessionId, what),
      unresponsive: (reason) => {
        if (slot.runGeneration !== generation || this.stopped || slot.intentionalStop) return false
        const launched = slot.launched
        if (!launched || !slot.runtime) return false
        return this.terminateUnresponsive(slot, launched, reason) !== null
      },
      log: (level, message, data) => diagnostics.log(level, `${slot.name}: ${message}`, data),
      accountRefused: () => {
        if (slot.accountRefused) return
        slot.accountRefused = true
        this.emit(slot)
      },
      ...(slot.def.id === 'antigravity'
        ? {
            isBusy: () => this.antigravityBusy(slot),
            limitsObserved: (limits: PlanLimit[], now: number) => {
              if (limits.length === 0 || throughGateway(slot) || this.isOfficialDisabled(agentId)) {
                return
              }
              const merged = limits.map((limit) => {
                if (limit.models && limit.models.length > 0) return limit
                const existing = slot.limits.get(limit.window)
                const models = existing?.models
                const existingReset =
                  existing?.resetsAt !== null && existing?.resetsAt !== undefined
                    ? existing.resetsAt
                    : null
                const keepExistingReset =
                  limit.resetsAt !== null &&
                  existingReset !== null &&
                  (Math.abs(existingReset - limit.resetsAt) < 60_000 ||
                    (limit.window.startsWith('five_hour_') &&
                      existingReset > now &&
                      existingReset <= now + 6 * 60 * 60 * 1_000 &&
                      limit.resetsAt > now + 6 * 60 * 60 * 1_000))
                const resetsAt = keepExistingReset ? existingReset : limit.resetsAt
                return {
                  ...limit,
                  resetsAt,
                  ...(models && models.length > 0 ? { models: [...models] } : {}),
                }
              })
              this.applyVendorUsage(slot, { limits: merged, balances: slot.balances }, now)
              this.resetLimitsBackoff(slot)
              this.limitsReadEnded(slot, null)
            },
            limitsAdminManaged: (now: number) => {
              if (throughGateway(slot) || this.isOfficialDisabled(agentId)) return
              slot.limitsFailures = 0
              slot.limitsNextReadAt = 0
              slot.limitsFailedAt = 0
              slot.agyLimitsReason = 'administrator-managed'
              slot.limitsUnsupported = true
              this.applyVendorUsage(slot, { limits: [], balances: [] }, now, {
                skipOptionsRefresh: true,
                dropLimits: true,
              })
            },
          }
        : {}),
    }
  }

  private setAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean },
  ): void {
    if (account.kind === 'none') {
      this.guardAuthFlip(slot, () => this.applyAccount(slot, account, options))
      return
    }
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    this.applyAccount(slot, account, options)
  }

  private applyAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean },
  ): void {
    const beforeSnapshot = accountSnapshot(slot)
    const wasRequired = slot.signIn === 'required'
    const before = slot.account
    const agyWithoutAuthStatus =
      slot.def.id === 'antigravity' && !account.email && !slot.runtime?.init.capabilities.authStatus
    // When `readPlan()` reports a different Google plan tier than the cached one, drop the old
    // email and limits rather than attaching the previous account's email to the new plan.
    const agyPlanChanged =
      agyWithoutAuthStatus &&
      before?.kind === 'account' &&
      account.kind === 'account' &&
      Boolean(before.label) &&
      Boolean(account.label) &&
      before.label !== account.label
    if (agyPlanChanged) {
      slot.agyStateEpoch++
      slot.agyEmail = null
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.clearAntigravityLimitsDeferred(slot)
    }
    const knownAgyEmail =
      slot.agyEmail ??
      (!agyPlanChanged && before?.kind === 'account' && account.kind === 'account'
        ? before.email
        : null)
    const enriched =
      agyWithoutAuthStatus && knownAgyEmail ? { ...account, email: knownAgyEmail } : account
    // Grok's sign-in names no plan: the one its billing gave the same account stays.
    const named =
      enriched.label || before?.kind !== enriched.kind || before.email !== enriched.email
        ? enriched
        : { ...enriched, label: before.label }
    const same =
      before?.kind === named.kind && before.label === named.label && before.email === named.email
    slot.account =
      !agyPlanChanged && !options?.skipClaudeProfile && same && before.tier && !named.tier
        ? { ...named, tier: before.tier }
        : named
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative =
        slot.account.kind === 'account' && slot.account.email !== null
      if (slot.account.kind !== 'account') {
        slot.claudeAuthStatusOAuthToken = false
      }
    }
    if (slot.def.id === 'antigravity' && slot.account.kind === 'account' && slot.account.label) {
      slot.agyPlanNeedsRefresh = false
    }
    // A gateway has no plan: windows kept from a sign-in before it would show as its limits.
    if (throughGateway(slot) || claudeWithoutSubscription(slot) || codexWithoutChatGptAuth(slot)) {
      slot.limits.clear()
      slot.balances = []
      this.clearLimitsError(slot)
      if (slot.def.id === 'codex') {
        slot.resets = null
        slot.resetsError = null
        this.resetCodexCreditsTracking(slot)
      }
    }
    if (named.kind === 'none') {
      slot.balances = []
      slot.signIn = 'required'
    } else if (!slot.credentialExpired) {
      slot.signIn = 'signed-in'
    }
    if (slot.def.id === 'cursor' && before?.email && before.email !== slot.account.email) {
      this.resetCursorExtraUsage(slot)
      const own = endExtraUsage([...slot.limits.values()], Date.now())
      slot.limits = new Map(own.map((limit) => [limit.window, limit]))
    }
    const identityChanged = accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))
    const modelsMayHaveChanged = accountModelsMayHaveChanged(slot, before, slot.account)
    const codexWorkspaceChanged =
      slot.def.id === 'codex' &&
      before !== null &&
      (identityChanged ||
        (before.kind === 'account' &&
          slot.account.kind === 'account' &&
          before.label !== 'ChatGPT' &&
          slot.account.label !== 'ChatGPT' &&
          before.label !== slot.account.label))
    if (before?.kind !== slot.account?.kind || identityChanged) {
      this.resetLimitsBackoff(slot)
    }
    if (codexWorkspaceChanged) {
      slot.limits.clear()
      slot.limitsReadAt = 0
      slot.balances = []
      slot.resets = null
      slot.resetsError = null
      slot.resetsReadAt = 0
      this.resetCodexCreditsTracking(slot)
    }
    this.emit(slot)
    if (identityChanged) {
      void this.hooks.accountChanged(slot.id)
    }
    if (wasRequired && slot.signIn === 'signed-in') this.hooks.signedIn(slot.id)
    if (modelsMayHaveChanged && !(slot.def.id === 'antigravity' && slot.agyProbingOptions)) {
      this.scheduleOptionsRefresh(slot)
    }
    if (
      slot.def.id === 'claude-code' &&
      account.kind === 'account' &&
      !options?.skipClaudeProfile
    ) {
      void this.readTier(slot, slot.account)
    }
    if (agyWithoutAuthStatus && account.kind === 'account') {
      void this.readSignInMethod(slot)
    }
  }

  private claudeHome(env: Env): string {
    const { platform } = this.deps
    const homeVar = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, platform)?.trim() || this.deps.homeDir || os.homedir()
  }

  /** Adds the subscription's tier, which only Claude Code's own `.claude.json` holds. */
  private async readTier(slot: Slot, account: AgentAccount): Promise<void> {
    const { platform } = this.deps
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    if (slot.account !== account) return
    // CLAUDE_CODE_OAUTH_TOKEN authenticates independently of `.claude.json`'s cached oauthAccount;
    // never fall back to that file's email, plan, or tier for token-authenticated agents.
    if (hasClaudeOAuthToken(env, settings, platform) || slot.claudeAuthStatusOAuthToken) {
      if (account.tier) {
        slot.account = { kind: account.kind, label: account.label, email: account.email }
        this.emit(slot)
      }
      return
    }
    const home = this.claudeHome(env)
    const folder = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      home,
      platform,
      this.chosenFolder(slot),
    ).find((location) => location.id === 'folder')
    if (!folder) return
    const file = claudeJsonPath(folder, home, platform)
    const profile = await readClaudeProfile(file, (level, message) =>
      this.deps.diagnostics.log(level, message),
    )
    // The account may have changed, or the agent been stopped and its account forgotten, meanwhile.
    if (!profile || slot.account !== account) return
    // Do not apply cached `.claude.json` plan/tier metadata when its email belongs to another account.
    if (
      account.email !== null &&
      profile.email !== null &&
      account.email.trim().toLowerCase() !== profile.email.trim().toLowerCase()
    ) {
      return
    }
    const email = account.email ?? profile.email
    // `auth status` has no plan name; the file's display name is the one Settings shows.
    const label =
      account.label === OAUTH_ACCOUNT_LABEL && profile.plan ? profile.plan : account.label
    const tier = profile.tier
    if (account.label === label && account.email === email && (account.tier ?? null) === tier)
      return
    const before = slot.account
    slot.account = { kind: account.kind, label, email }
    if (tier) slot.account.tier = tier
    this.emit(slot)
    if (accountModelsMayHaveChanged(slot, before, slot.account)) {
      this.scheduleOptionsRefresh(slot)
    }
  }

  private claudeSettingsPath(slot: Slot, env: Env): string {
    const { platform } = this.deps
    const home = this.claudeHome(env)
    return (
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        home,
        platform,
        this.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates[0] ?? this.settingsFile(slot)
    )
  }

  private async readClaudeUserSettings(slot: Slot, env: Env): Promise<Record<string, unknown>> {
    const settingsFile = this.claudeSettingsPath(slot, env)
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    const localFile = paths.join(paths.dirname(settingsFile), 'settings.local.json')
    const [base, local] = await Promise.all([
      readSettings(settingsFile).catch(() => ({})),
      readSettings(localFile).catch(() => ({})),
    ])
    return mergeClaudeSettings(base, local)
  }

  /**
   * Detects a Claude Code account configured directly via env or user `settings.json` /
   * `settings.local.json` (such as a custom model gateway using `ANTHROPIC_AUTH_TOKEN`, an API
   * key, or a cloud provider) without requiring the SDK package to be installed or launching a
   * Claude Code subprocess.
   */
  private async syncClaudeConfiguredAccount(slot: Slot): Promise<AgentAccount | null> {
    if (slot.def.id !== 'claude-code' || slot.h.detection?.state !== 'available') return null
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    const configured = configuredClaudeAccount(env, settings, this.deps.platform)
    if (!configured) {
      // Clear unverified cached email/tier (for example restored from disk or kept before
      // CLAUDE_CODE_OAUTH_TOKEN was set) so token-auth agents do not merge under a stale email.
      if (
        hasClaudeOAuthToken(env, settings, this.deps.platform) &&
        !slot.claudeTokenIdentityAuthoritative &&
        slot.account?.kind === 'account' &&
        (slot.account.email !== null || slot.account.tier !== undefined)
      ) {
        this.setAccount(
          slot,
          { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email: null },
          { skipClaudeProfile: true },
        )
      }
      return null
    }
    const current = slot.account
    const withoutPlan = throughGateway(slot) || claudeWithoutSubscription(slot)
    const unchanged =
      current?.kind === configured.kind &&
      current.label === configured.label &&
      current.email === configured.email &&
      slot.signIn === 'signed-in' &&
      (!withoutPlan || (slot.limits.size === 0 && slot.limitsError === null))
    if (!unchanged) this.setAccount(slot, configured)
    return configured
  }

  /**
   * Re-evaluates a Codex slot's account from its effective `config.toml` (e.g. a custom provider
   * section with `requires_openai_auth = false`) without spawning `codex app-server`.
   */
  private async syncCodexConfiguredAccount(
    slot: Slot,
    options?: { clearWhenRemoved?: boolean },
  ): Promise<AgentAccount | null> {
    if (slot.def.id !== 'codex') return null
    if (slot.h.detection !== null && slot.h.detection.state !== 'available') return null
    if (this.deps.settings().agents.codex?.uninstalled === true) return null
    const env = this.startEnv(slot)
    const home = this.openCodeHome(env)
    const chosen = this.chosenFolder(slot)
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const codexHome = chosen
      ? p.resolve(home, chosen)
      : resolveCodexHome(env, this.deps.platform, home)
    const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
    const configured = configuredCodexAccount(config)
    if (!configured) {
      if (options?.clearWhenRemoved && slot.account?.kind === 'gateway') {
        slot.account = null
        slot.signIn = 'unknown'
        this.emit(slot)
      }
      return null
    }
    const current = slot.account
    const unchanged =
      current?.kind === configured.kind &&
      current.label === configured.label &&
      current.email === configured.email &&
      slot.signIn === 'signed-in' &&
      slot.limits.size === 0 &&
      slot.limitsError === null
    if (!unchanged) {
      slot.credentialExpired = false
      this.setAccount(slot, configured)
    }
    return configured
  }

  /**
   * Re-evaluates sign-in state and runtime freshness after Kettu writes or clears an agent's
   * managed terminal configuration file (`config.toml` or `settings.json`).
   */
  async terminalConfigChanged(agentId: AgentId, cleared = false): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot || !this.has(agentId)) return
    if (slot.def.id === 'claude-code') {
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      await this.syncClaudeConfiguredAccount(slot)
      return
    }
    if (slot.def.id !== 'codex') return
    const configured = await this.syncCodexConfiguredAccount(slot, {
      clearWhenRemoved: cleared,
    })
    if (slot.runtime) {
      const check = await this.inspectCodexConfig(slot)
      if (check.runtimeStale || (cleared && configured === null)) {
        await this.reconcileCodexRuntime(slot, { ...check, runtimeStale: true, stale: true })
      }
    }
  }

  /**
   * Asks Claude Code's own `auth status` for its account, at most once a minute unless forced.
   * Non-subscription sign-ins (gateway, API key, external provider) update the slot whenever they
   * differ; signed-out (`none`) is only applied when `reportSignedOut` is set (e.g. from Settings
   * refreshAccount) so silent probes never prompt sign-in for unused agents. Never rejects.
   */
  private readClaudeAuthStatus(
    slot: Slot,
    options?: { force?: boolean; reportSignedOut?: boolean },
  ): Promise<void> {
    if (slot.def.id !== 'claude-code' || !this.has(slot.id) || this.isDisabled(slot.id)) {
      return Promise.resolve()
    }
    const force = options?.force === true
    if (options?.reportSignedOut) slot.claudeAuthStatusReportSignedOut = true
    if (slot.claudeAuthStatusRun) return slot.claudeAuthStatusRun
    if (!force && Date.now() - slot.claudeAuthStatusReadAt < this.timings.limitsMs) {
      slot.claudeAuthStatusReportSignedOut = false
      return Promise.resolve()
    }
    slot.claudeAuthStatusRun = this.claudeAuthStatusRead(slot)
      .catch((error: unknown) => {
        const message = (error as Error).message
        this.deps.diagnostics.log('warn', `${slot.name}: its auth status was not read: ${message}`)
      })
      .finally(() => {
        slot.claudeAuthStatusRun = null
        slot.claudeAuthStatusReportSignedOut = false
      })
    return slot.claudeAuthStatusRun
  }

  private async claudeAuthStatusRead(slot: Slot): Promise<void> {
    const env = this.startEnv(slot)
    const settings = await this.readClaudeUserSettings(slot, env)
    const configured = configuredClaudeAccount(env, settings, this.deps.platform)
    if (configured) {
      // 生效配置已明确指向第三方 API / API Key / 云厂商，直接应用，避免 CLI 漏读 settings.local.json 误报未登录。
      slot.claudeAuthStatusReadAt = Date.now()
      const account = slot.account
      if (
        account === null ||
        account.kind !== configured.kind ||
        slot.signIn !== 'signed-in' ||
        (configured.kind === 'external' && account.label !== configured.label)
      ) {
        this.setAccount(slot, configured)
      }
      return
    }
    const found = await this.harnessProgram(slot.id)
    if (!found) return
    const run = await (this.deps.runProgram ?? runProgram)({
      program: found.program,
      args: ['auth', 'status', '--json'],
      cwd: os.homedir(),
      env,
      platform: this.deps.platform,
      timeoutMs: CLAUDE_AUTH_STATUS_MS,
    })
    slot.claudeAuthStatusReadAt = Date.now()
    if (run.error || run.timedOut || run.aborted) {
      throw new Error(run.error ?? `claude auth status ${run.timedOut ? 'timed out' : 'stopped'}`)
    }
    // Signed out, it exits with 1 and still writes its status.
    const status = mapAuthStatus(run.stdout, {
      authToken: hasClaudeAuthToken(env, settings, this.deps.platform),
      customBaseUrl: hasCustomClaudeBaseUrl(env, settings, this.deps.platform),
    })
    if (!status) return
    const usesOAuthToken =
      hasClaudeOAuthToken(env, settings, this.deps.platform) || isOAuthTokenAuthStatus(run.stdout)
    slot.claudeAuthStatusOAuthToken = status.kind === 'account' && usesOAuthToken
    const account = slot.account
    if (status.kind === 'none') {
      if (isTransientOrProxyNetworkError(run.output.toString())) {
        slot.proxySuppressedAuth = true
        this.noteNetworkError(slot.id, run.output.toString())
        return
      }
      if (slot.claudeAuthStatusReportSignedOut) this.setAccount(slot, status)
      return
    }
    if (status.kind !== 'account') {
      if (
        account === null ||
        account.kind !== status.kind ||
        slot.signIn !== 'signed-in' ||
        (status.kind === 'external' && account.label !== status.label)
      ) {
        this.setAccount(slot, status)
      }
      return
    }
    // 显式账号刷新或登录后回调（claudeAuthStatusReportSignedOut）测得有效订阅时，必须把此前卡在 required 的状态恢复为 signed-in；
    // 静默探测保持谨慎，避免用本地未失效缓存覆盖刚被服务端拒绝的会话状态。
    const recoverRequired = slot.signIn === 'required' && slot.claudeAuthStatusReportSignedOut
    const staleTokenIdentity =
      usesOAuthToken &&
      account?.kind === 'account' &&
      ((status.email === null && account.email !== null) || Boolean(account.tier))
    const accountUpdated =
      account?.kind === 'account' &&
      ((status.email !== null && account.email !== status.email) ||
        (account.label === OAUTH_ACCOUNT_LABEL && status.label !== OAUTH_ACCOUNT_LABEL))
    if (
      recoverRequired ||
      staleTokenIdentity ||
      (account === null && slot.signIn !== 'required') ||
      (account !== null && account.kind !== 'account') ||
      accountUpdated
    ) {
      // No account was reported yet, the auth kind changed, or the stored sign-in is another one.
      this.setAccount(slot, status, usesOAuthToken ? { skipClaudeProfile: true } : undefined)
    }
  }

  private isOfficialDisabled(agentId: AgentId): boolean {
    return this.deps.isOfficialDisabled?.(agentId) === true
  }

  private hasUsableBoundProvider(agentId: AgentId): boolean {
    return this.deps.hasUsableBoundProvider?.(agentId) === true
  }

  /** Re-emits agent statuses whose bound Model API provider availability changed. */
  refreshProviderStates(agentId?: AgentId): void {
    const targets = agentId !== undefined ? [this.slots.get(agentId)] : [...this.slots.values()]
    for (const slot of targets) {
      if (!slot) continue
      if (JSON.stringify(this.status(slot.id)) !== slot.lastStatus) {
        this.emit(slot)
      }
    }
  }

  private clearOfficialLimits(slot: Slot): void {
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.resetLimitsBackoff(slot)
    this.clearLimitsError(slot)
    this.clearAntigravityLimitsDeferred(slot)
    slot.balances = []
    if (slot.def.id === 'deepseek') {
      slot.balance = null
      slot.balanceReadAt = 0
      slot.balanceRoute = null
    }
    if (slot.def.id === 'opencode') {
      slot.providersReadAt = 0
      slot.providersNextReadAt = 0
      slot.providersError = null
      slot.providers = slot.providers.map((provider) =>
        provider.usage !== null ? { ...provider, usage: null } : provider,
      )
    }
    if (slot.resetsRetry) {
      clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    this.resetCodexCreditsTracking(slot)
  }

  /** Clears cached official plan limits when disabled and refreshes emitted agent status. */
  officialDisabledChanged(agentId: AgentId, disabled: boolean): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    if (disabled) {
      this.clearOfficialLimits(slot)
      if (
        JSON.stringify(this.status(slot.id)) !== slot.lastStatus ||
        rememberedJson(slot, true) !== slot.remembered
      ) {
        this.emit(slot)
      }
      return
    }
    if (JSON.stringify(this.status(slot.id)) !== slot.lastStatus) {
      this.emit(slot)
    }
  }

  /** The plan limits the agent reported last, one per window. */
  limitsOf(agentId: AgentId): PlanLimit[] {
    if (this.isOfficialDisabled(agentId)) return []
    return [...(this.slots.get(agentId)?.limits.values() ?? [])]
  }

  setLimit(agentId: AgentId, limit: PlanLimit): void {
    const slot = this.slots.get(agentId)
    if (!slot || throughGateway(slot) || this.isOfficialDisabled(agentId)) return
    const before = slot.limits.get(limit.window)
    // Claude Code often reports a window without its utilization; the use `/usage` read for the
    // same period still holds. `/usage` gives the reset to the minute, the events to the second.
    const samePeriod =
      before?.resetsAt != null &&
      limit.resetsAt !== null &&
      Math.abs(before.resetsAt - limit.resetsAt) < 60_000
    const keep = limit.usedPercent === null && before?.usedPercent != null && samePeriod
    let next = keep ? { ...limit, usedPercent: before.usedPercent } : limit
    const keepExtraUsage =
      before?.extraUsage === true &&
      !next.extraUsage &&
      next.state === 'reached' &&
      (before.resetsAt === null || before.resetsAt > next.observedAt) &&
      (samePeriod || before.resetsAt === null || limit.resetsAt === null)
    if (keepExtraUsage) next = { ...next, extraUsage: true }
    slot.limits.set(limit.window, next)
    if (slot.def.id === 'codex') {
      const current = [...slot.limits.values()]
      const pruned = pruneStaleCodexSpendLimits(current, {
        olderThanObservedAt: limit.observedAt,
      })
      if (pruned.length !== current.length) {
        slot.limits = new Map(pruned.map((item) => [item.window, item]))
      }
      this.syncCodexExhaustionReset(slot)
    }
    this.emit(slot)
  }

  private resetCodexCreditsTracking(slot: Slot): void {
    slot.codexCreditsState = 'unknown'
    slot.codexCreditsObservedAt = 0
    slot.codexWhamAllowedObserved = false
    slot.codexExtraUsageConfirmedByTurnAt = 0
    slot.codexTurnRefreshAt = 0
  }

  private revokeCodexExtraUsage(slot: Slot, now: number): void {
    slot.codexExtraUsageConfirmedByTurnAt = 0
    this.dropExtraUsage(slot, now)
  }

  /** The vendor refused a request: extra usage covers none of the used-up windows any more. */
  private dropExtraUsage(slot: Slot, now: number): void {
    let changed = false
    for (const [window, limit] of slot.limits) {
      if (!limit.extraUsage) continue
      const next = { ...limit, observedAt: Math.max(limit.observedAt, now) }
      delete next.extraUsage
      slot.limits.set(window, next)
      changed = true
    }
    if (changed) this.emit(slot)
  }

  private syncCodexExhaustionReset(slot: Slot): void {
    if (slot.def.id !== 'codex') return
    const anyExhausted = [...slot.limits.values()].some(
      (limit) => isIncludedPlanLimit(limit) && isExhaustedPlanLimit(limit),
    )
    if (!anyExhausted) {
      slot.codexWhamAllowedObserved = false
      slot.codexExtraUsageConfirmedByTurnAt = 0
    }
  }

  /**
   * Records a completed official Codex turn that produced output or consumed tokens.
   * When an included window governing the session's model is still marked exhausted and credits
   * were not freshly reported unavailable during this turn, marks that window covered by extra
   * usage and triggers a background quota refresh if credit availability has not been confirmed.
   */
  noteCodexTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.slots.get(agentId)
    if (
      !slot ||
      slot.def.id !== 'codex' ||
      throughGateway(slot) ||
      codexWithoutChatGptAuth(slot) ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    const now = details.now ?? Date.now()
    const matching = limitsForModel([...slot.limits.values()], details.model)
    const exhausted = matching.filter(
      (limit) =>
        isIncludedPlanLimit(limit) &&
        isExhaustedPlanLimit(limit) &&
        (limit.resetsAt === null || limit.resetsAt > now),
    )
    if (exhausted.length === 0) return

    const hasPositiveBalance = slot.balances.some((item) => item.amount > 0)
    const creditsFreshlyUnavailable =
      slot.codexCreditsState === 'unavailable' &&
      !hasPositiveBalance &&
      slot.codexCreditsObservedAt >= details.turnStartedAt
    if (creditsFreshlyUnavailable) return

    let changed = false
    for (const limit of exhausted) {
      if (limit.extraUsage) continue
      slot.limits.set(limit.window, {
        ...limit,
        state: 'reached',
        extraUsage: true,
        observedAt: Math.max(limit.observedAt, now),
      })
      changed = true
    }
    slot.codexExtraUsageConfirmedByTurnAt = now
    if (changed) this.emit(slot)

    const creditsConfirmed = slot.codexCreditsState === 'available' || hasPositiveBalance
    if (!creditsConfirmed && slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
      slot.codexTurnRefreshAt = now
      slot.resetsReadAt = 0
      void this.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  /**
   * Revokes active Codex extra-usage coverage when the backend rejects a turn for quota or credit
   * exhaustion so blocking limit notices and auto-fallback immediately resume.
   */
  noteCodexLimitRejected(agentId: AgentId, now = Date.now()): void {
    const slot = this.slots.get(agentId)
    if (
      !slot ||
      slot.def.id !== 'codex' ||
      throughGateway(slot) ||
      codexWithoutChatGptAuth(slot) ||
      this.isOfficialDisabled(agentId)
    ) {
      return
    }
    this.revokeCodexExtraUsage(slot, now)
    if (slot.runtime && now - slot.codexTurnRefreshAt >= 30_000) {
      slot.codexTurnRefreshAt = now
      slot.resetsReadAt = 0
      void this.refreshLimits(agentId, { force: true }).catch(() => {})
    }
  }

  private resetCursorExtraUsage(slot: Slot): void {
    slot.cursorExtraLeft = null
    slot.cursorRefused = null
    slot.cursorUsedUpSince.clear()
    slot.cursorAutoModels = null
  }

  /** Applies what a read of Cursor's usage tells of on-demand spending to the windows just read. */
  private syncCursorExtraUsage(slot: Slot, usage: VendorUsage, now: number): void {
    if (usage.limits.length === 0) return
    const usedUp = [...slot.limits.values()].filter(isExhaustedPlanLimit).map((l) => l.window)
    for (const window of slot.cursorUsedUpSince.keys()) {
      if (!usedUp.includes(window)) slot.cursorUsedUpSince.delete(window)
    }
    for (const window of usedUp) {
      if (!slot.cursorUsedUpSince.has(window)) slot.cursorUsedUpSince.set(window, now)
    }
    if (usage.autoModels) slot.cursorAutoModels = usage.autoModels
    const left = usage.extraUsageLeft ?? null
    slot.cursorExtraLeft = left
    if (usedUp.length === 0) slot.cursorRefused = null
    if (left === null) return
    const refused = slot.cursorRefused
    if (refused) {
      refused.left ??= left
      if (left <= refused.left) return
      slot.cursorRefused = null
    }
    const covered = coverWithExtraUsage([...slot.limits.values()], now)
    slot.limits = new Map(covered.map((limit) => [limit.window, limit]))
  }

  /**
   * Records a Cursor turn that was answered: the used-up windows its model counts in, used up
   * before the turn started, are covered by on-demand spending.
   */
  noteCursorTurnSucceeded(
    agentId: AgentId,
    details: { model?: ConfigOption; turnStartedAt: number; now?: number },
  ): void {
    const slot = this.slots.get(agentId)
    if (!slot || slot.def.id !== 'cursor' || throughGateway(slot)) return
    if (this.isOfficialDisabled(agentId)) return
    const now = details.now ?? Date.now()
    const pool = cursorPoolOf(details.model?.value, slot.cursorAutoModels)
    const proven = [...slot.limits.values()].filter(
      (limit) =>
        isExhaustedPlanLimit(limit) &&
        ((limit.window !== 'auto' && limit.window !== 'other_models') || limit.window === pool) &&
        (slot.cursorUsedUpSince.get(limit.window) ?? limit.observedAt) <= details.turnStartedAt,
    )
    if (proven.length === 0) return
    slot.cursorRefused = null
    let changed = false
    for (const limit of coverWithExtraUsage(proven, now)) {
      if (limit === slot.limits.get(limit.window)) continue
      slot.limits.set(limit.window, { ...limit, observedAt: Math.max(limit.observedAt, now) })
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /** Cursor refused a turn for its limit: on-demand spending does not carry the account on. */
  noteCursorLimitRejected(agentId: AgentId, now = Date.now()): void {
    const slot = this.slots.get(agentId)
    if (!slot || slot.def.id !== 'cursor' || throughGateway(slot)) return
    if (this.isOfficialDisabled(agentId)) return
    slot.cursorRefused = { left: slot.cursorExtraLeft }
    this.dropExtraUsage(slot, now)
  }

  /** The plan accepts requests again: a window's block is over unless the window is full. */
  allowLimits(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    let changed = false
    for (const [window, limit] of slot.limits) {
      const allowed = allowedLimit(limit)
      if (allowed === limit) continue
      slot.limits.set(window, allowed)
      changed = true
    }
    if (changed) this.emit(slot)
  }

  /** Extra usage starts or stops covering the plan's used-up windows, as an event says. */
  setExtraUsage(agentId: AgentId, inUse: boolean): void {
    const slot = this.slots.get(agentId)
    if (!slot || this.isOfficialDisabled(agentId)) return
    if (!inUse && slot.def.id === 'codex') slot.codexExtraUsageConfirmedByTurnAt = 0
    const before = [...slot.limits.values()]
    const now = Date.now()
    const after = inUse ? coverWithExtraUsage(before, now) : endExtraUsage(before, now)
    if (after.length === before.length && after.every((limit, i) => limit === before[i])) return
    slot.limits = new Map(after.map((limit) => [limit.window, limit]))
    this.emit(slot)
  }

  /**
   * Notes a session of the agent opening until `start` settles. Meanwhile the agent's own reads
   * wait when each session runs in a process of its own, so they do not compete with the
   * session's start.
   */
  whileOpening<T>(agentId: AgentId, start: Promise<T>): Promise<T> {
    const slot = this.slots.get(agentId)
    if (!slot) return start
    const settled = start.then(
      () => {},
      () => {},
    )
    slot.openings.add(settled)
    void settled.then(() => slot.openings.delete(settled))
    return start
  }

  /** Waits for the agent's sessions that are opening now, at most `openingWaitMs`. */
  private async afterOpenings(slot: Slot): Promise<void> {
    if (!runsPerSession(slot.def) || slot.openings.size === 0) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      Promise.all(slot.openings),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.timings.openingWaitMs)
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  /**
   * Reads the current use of every plan limit from the agent's report (`/usage`, `/status`), at
   * most once a minute, starting the agent if needed; the windows arrive in its status. Rate-limit
   * events report a window only when it changes, so without this most windows would stay unknown.
   */
  async refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; probePlan?: boolean; skipCooldown?: boolean },
  ): Promise<void> {
    if (!this.has(agentId) || this.isDisabled(agentId)) return
    if (this.isOfficialDisabled(agentId)) return
    const slot = this.slot(agentId)
    if (slot.def.id === 'opencode') return this.refreshProviders(slot, options?.force === true)
    if (slot.def.id === 'deepseek') return this.refreshBalance(slot, options?.force === true)
    if (!this.hasLimits(agentId)) return
    await this.detectAll()
    const force = options?.force === true
    const skipCooldown = options?.skipCooldown === true
    const probePlan = options?.probePlan ?? force
    if (force) this.resetLimitsBackoff(slot)
    // A forced read is how a finished sign-in clears "required": the last failure must not stick.
    if (!slot.runtime && slot.h.detection?.state !== 'available') return
    if (slot.def.id === 'claude-code' && slot.signIn === 'required') {
      // 外部重新启用第三方 API（如 Magpie 或编辑 settings.json/settings.local.json）后，先轻量同步配置以自愈。
      await this.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'codex' && slot.signIn === 'required') {
      await this.syncCodexConfiguredAccount(slot)
    }
    if (!force && slot.signIn === 'required') {
      this.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (slot.limitsRun) {
      // A read cancelled by an account switch brings nothing, so it is waited out, not shared.
      const cancelled = slot.agyUsageRead?.abort.signal.aborted === true
      if (
        !cancelled &&
        ((slot.def.id !== 'antigravity' && slot.def.id !== 'codex') ||
          !probePlan ||
          slot.limitsRunProbesPlan)
      ) {
        return slot.limitsRun
      }
      // 强制刷新到达时若已有非套餐探测请求在途，先等待其结束再继续探测最新套餐。
      await slot.limitsRun.catch(() => {})
      if (this.stopped || !this.has(agentId) || this.isDisabled(agentId)) return
      if (slot.limitsRun) return slot.limitsRun
    }
    let now = Date.now()
    let expired = this.hasExpiredLimits(slot, now)
    // 窗口重置时间已过，或调用方（如 Bot 无人值守配额保护核验）要求跳过常规冷却时，改用更短防抖间隔并仍保留忙碌避让保护。
    const minGapOf = (isExpired: boolean): number =>
      isExpired || skipCooldown
        ? Math.min(this.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        : this.timings.limitsMs
    const inCooldown =
      !force &&
      (slot.limitsUnsupported ||
        this.isLimitsInBackoff(slot, now, expired || skipCooldown) ||
        now - slot.limitsReadAt < minGapOf(expired))
    if (inCooldown && slot.def.id === 'antigravity') {
      // Check read-only local files/logs before honoring the cooldown so an external `agy` account
      // switch invalidates cached limits immediately without spawning `agy` when unchanged.
      await this.syncAntigravityIdentity(slot)
      if (slot.limitsRun) return slot.limitsRun
      if (slot.signIn === 'required') {
        this.clearAntigravityLimitsDeferred(slot)
        return
      }
      now = Date.now()
      expired = this.hasExpiredLimits(slot, now)
    }
    if (
      !force &&
      (slot.limitsUnsupported || this.isLimitsInBackoff(slot, now, expired || skipCooldown))
    ) {
      return
    }
    if (!force && now - slot.limitsReadAt < minGapOf(expired)) {
      this.clearAntigravityLimitsDeferred(slot)
      return
    }
    if (!force && this.shouldDeferAntigravityUsage(slot)) {
      if (!inCooldown && slot.def.id === 'antigravity' && !this.ownHome(slot)) {
        await this.syncAntigravityIdentity(slot)
        if (slot.limitsRun) return slot.limitsRun
        if (slot.signIn === 'required' || this.antigravityHasNoPlan(slot)) {
          this.clearAntigravityLimitsDeferred(slot)
          return
        }
      }
      if (this.shouldDeferAntigravityUsage(slot)) {
        this.deferAntigravityLimits(slot)
        return
      }
    }
    this.clearAntigravityLimitsDeferred(slot)
    const probesPlan = (slot.def.id === 'antigravity' || slot.def.id === 'codex') && probePlan
    slot.limitsRunProbesPlan = probesPlan
    slot.limitsRun = this.afterOpenings(slot)
      .then(() => this.limitedRead(slot, this.readLimits(slot, force, probesPlan)))
      .then(
        () => {
          if (this.isOfficialDisabled(slot.id)) return
          if (!slot.limitsDeferred && !slot.limitsUnsupported) {
            this.resetLimitsBackoff(slot)
            this.limitsReadEnded(slot, null)
          }
        },
        (error: unknown) => {
          if (this.isOfficialDisabled(slot.id)) return
          this.noteNetworkError(slot.id, error)
          this.noteLimitsFailure(slot, error)
          this.limitsReadEnded(slot, agentError(error).message, limitsErrorActionOf(error))
          throw error
        },
      )
      .finally(() => {
        slot.limitsRun = null
        slot.limitsRunProbesPlan = false
        if (slot.limitsDeferred && !this.antigravityUsageBusy(slot)) {
          this.scheduleDeferredLimitsFlush(slot)
        }
      })
    return slot.limitsRun
  }

  private resetLimitsBackoff(slot: Slot): void {
    slot.limitsFailures = 0
    slot.limitsNextReadAt = 0
    slot.limitsFailedAt = 0
    slot.limitsUnsupported = false
    slot.agyLimitsReason = null
  }

  private noteLimitsFailure(slot: Slot, error: unknown): void {
    if (isPermanentLimitsError(error)) {
      slot.limitsUnsupported = true
      slot.limitsNextReadAt = 0
      slot.limitsFailedAt = 0
      return
    }
    slot.limitsFailures++
    // 瞬时失败从不超过 1 分钟起步做指数退避，上限 15 分钟，避免单次抖动把刷新锁死 1 小时。
    const base = Math.min(this.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    const wait = Math.min(base * 2 ** (slot.limitsFailures - 1), LIMITS_BACKOFF_MAX_MS)
    const failedAt = Date.now()
    slot.limitsFailedAt = failedAt
    slot.limitsNextReadAt = failedAt + wait
  }

  /** 检查槽位是否已有重置时刻已过但观测值仍停留在重置前的配额窗口。 */
  private hasExpiredLimits(slot: Slot, now: number): boolean {
    for (const limit of slot.limits.values()) {
      if (limit.resetsAt !== null && limit.resetsAt <= now && limit.observedAt < limit.resetsAt) {
        return true
      }
    }
    return false
  }

  /** 判断当前是否处于失败退避期；若窗口已过期，距上次失败满退避基准间隔后即可重试。 */
  private isLimitsInBackoff(slot: Slot, now: number, expired: boolean): boolean {
    if (now >= slot.limitsNextReadAt) return false
    if (!expired) return true
    const retryGap = Math.min(this.timings.limitsBackgroundMs, LIMITS_BACKOFF_BASE_CAP_MS)
    return now - slot.limitsFailedAt < retryGap
  }

  private clearLimitsError(slot: Slot): void {
    slot.limitsError = null
    slot.limitsErrorAction = null
  }

  /**
   * Keeps how the last limits read ended, so a page tells a failed read from an agent that reports
   * no limits; the limits read before stay as they were.
   */
  private limitsReadEnded(
    slot: Slot,
    error: string | null,
    action: LimitsErrorAction | null = null,
  ): void {
    if (this.isOfficialDisabled(slot.id)) return
    const nextAction = error ? action : null
    if (slot.limitsError === error && sameLimitsErrorAction(slot.limitsErrorAction, nextAction)) {
      return
    }
    slot.limitsError = error
    slot.limitsErrorAction = nextAction
    this.emit(slot)
  }

  /**
   * A limits read that fails once `limitsReadMs` pass, so a read the agent never answers holds
   * the refreshes that share it only that long; a later refresh starts a read of its own.
   */
  private limitedRead(slot: Slot, read: Promise<void>): Promise<void> {
    const ms = this.timings.limitsReadMs
    let timer: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void this.cancelAntigravityUsage(slot)
        reject(
          new HostError(
            'agent_error',
            t('agent.noLimits', { agent: slot.name, seconds: String(ms / 1000) }),
          ),
        )
      }, ms)
    })
    return Promise.race([read, late]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  /** Whether the agent tells its plan limits: from its connection, or from its report. */
  hasLimits(agentId: AgentId): boolean {
    const slot = this.slots.get(agentId)
    if (!slot) return false
    // Added Codebuddy Code agents sign in only with an API key (in-memory credentials) and never
    // read the default CLI sign-in file.
    if (slot.def.id === 'codebuddy' && signsInWithKeyOnly(slot.id)) return false
    return (
      slot.def.id === 'opencode' ||
      limitsReport(slot.def.id) !== null ||
      [
        'grok',
        'mistral-vibe',
        'copilot',
        'qoder',
        'qoder-cn',
        'kilo',
        'auggie',
        'antigravity',
      ].includes(slot.def.id) ||
      storedSignInReader(slot.def.id) !== null ||
      this.driver(slot).reads?.limits === true
    )
  }

  /** Whether the agent tells what fills a session's context: from its connection, or its report. */
  hasContext(agentId: AgentId): boolean {
    const slot = this.slots.get(agentId)
    return (
      !!slot &&
      (hasContextReport(slot.def.id) ||
        this.driver(slot).reads?.context === true ||
        slot.def.readsContext === true)
    )
  }

  /** The limits from the connection when it reads them, else from the agent's report. */
  private async readLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    const stored = storedSignInReader(slot.def.id)
    if (stored) {
      if (slot.def.id === 'codebuddy') {
        if (slot.credentialExpired) return
        if (signsInWithKeyOnly(slot.id) || slot.apiKey || throughGateway(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          slot.balances = []
          this.emit(slot)
          return
        }
      }
      return this.readWithStoredSignIn(slot, stored)
    }
    if (slot.def.id === 'antigravity') return this.readAntigravityLimits(slot, force, probePlan)
    if (slot.def.id === 'claude-code') {
      const configured = await this.syncClaudeConfiguredAccount(slot)
      if (configured) {
        // 自定义网关、API key 及第三方云厂商均无 Anthropic 订阅套餐配额，直接完成读取不拉起子进程。
        const now = Date.now()
        slot.limitsReadAt = now
        this.clearLimitsError(slot)
        slot.limits.clear()
        this.emit(slot)
        return
      }
      const hadNonSubscription = claudeWithoutSubscription(slot)
      const neverSignedIn = slot.account === null && slot.signIn !== 'signed-in'
      if (force && hadNonSubscription) {
        await this.readClaudeAuthStatus(slot, { force: true, reportSignedOut: true })
        if (slot.signIn === 'required' || claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          this.emit(slot)
          return
        }
      } else if (!force && hadNonSubscription) {
        const now = Date.now()
        slot.limitsReadAt = now
        this.clearLimitsError(slot)
        slot.limits.clear()
        this.emit(slot)
        return
      } else if (!force && neverSignedIn) {
        // 后台或配额浮层刷新到从未登录的闲置实例时，先做无副作用 CLI 探测：
        // 已登录订阅或配了自定义网关则自动补齐；未登录则静默跳过，避免拉起 SDK 并误弹侧边栏「需要登录」。
        await this.readClaudeAuthStatus(slot, { force: false, reportSignedOut: false })
        if (claudeWithoutSubscription(slot)) {
          const now = Date.now()
          slot.limitsReadAt = now
          this.clearLimitsError(slot)
          slot.limits.clear()
          this.emit(slot)
          return
        }
        if (slot.account === null || slot.account.kind === 'none') {
          slot.limitsReadAt = Date.now()
          return
        }
      }
    }
    if (
      slot.def.id === 'codex' &&
      (!slot.runtime ||
        slot.signIn === 'required' ||
        slot.account === null ||
        slot.account.kind === 'none' ||
        slot.account.kind === 'gateway')
    ) {
      const configured = await this.syncCodexConfiguredAccount(slot)
      if (configured) {
        slot.limitsReadAt = Date.now()
        this.clearLimitsError(slot)
        slot.limits.clear()
        slot.resets = null
        slot.resetsError = null
        this.emit(slot)
        return
      }
    }
    const runtime = await this.ensureReady(slot.id)
    const { connection } = runtime
    if (slot.def.id === 'grok') return this.readGrokLimits(slot, runtime, force)
    if (connection.request && slot.def.id === 'mistral-vibe') {
      const now = Date.now()
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (!version || compareVersions(version, '3.1.0') < 0) return
      let hiddenSession: string | null = null
      let reply: unknown
      try {
        hiddenSession = (await connection.newSession(os.homedir(), { hidden: 'limits' })).sessionId
        reply = await connection.request<unknown>('_account/read', { sessionId: hiddenSession })
      } catch (error) {
        if (this.isMethodNotFoundError(error)) {
          slot.limitsUnsupported = true
          throw this.limitsError(
            slot,
            new Error(t('agent.limitsMethodUnsupported', { agent: slot.name })),
          )
        }
        throw this.limitsError(slot, error)
      } finally {
        if (hiddenSession) await connection.closeSession(hiddenSession).catch(() => {})
      }
      const usage = parseMistralAccount(reply, now)
      if (!usage) throw this.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      this.applyVendorUsage(slot, usage, now)
      return
    }
    if (['copilot', 'qoder', 'qoder-cn', 'kilo', 'auggie'].includes(slot.def.id)) {
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (slot.def.id === 'copilot' && !versionAtLeast(version, '1.0.112')) return
      if (['qoder', 'qoder-cn'].includes(slot.def.id) && !versionAtLeast(version, '1.1.89')) return
      if (slot.def.id === 'auggie' && !versionAtLeast(version, '0.36.0')) return
      if (slot.def.id === 'kilo' && (!version || compareVersions(version, '7.8.28') < 0)) return
      const command = this.display(slot)
      const env = { ...this.deps.env.agentEnv(slot.id), ...command.env } as NodeJS.ProcessEnv
      const args = command.args.filter((arg) => arg !== '--acp')
      const now = Date.now()
      let usage: VendorUsage | null
      if (slot.def.id === 'copilot') {
        let status: Awaited<ReturnType<typeof readCopilotStatus>>
        try {
          status = await readCopilotStatus(command.command, args, env, now, {
            appVersion: this.deps.appVersion,
          })
        } catch (error) {
          if (error instanceof StdioRpcError && error.stderr) {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(error.stderr)}`,
            )
          }
          throw error
        }
        if (status.stderr) {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(status.stderr)}`,
          )
        }
        if (status.signedOut && !status.usage) {
          this.clearLimitsError(slot)
          this.signedOut(slot)
          return
        }
        // 先写入已读到的账号信息，即使后续配额接口失败也不至于账号区一直空白。
        if (status.account && !throughGateway(slot)) {
          this.setAccount(slot, status.account)
        }
        if (status.usage) {
          this.applyVendorUsage(slot, status.usage, now)
          return
        }
        if (status.quotaError) {
          if (
            !status.account &&
            /\b(not authenticated|unauthenticated|not logged in|unauthorized|sign in)\b/i.test(
              status.quotaError,
            ) &&
            !isTransientOrProxyNetworkError(status.quotaError)
          ) {
            this.clearLimitsError(slot)
            this.signedOut(slot, { error: status.quotaError })
            return
          }
          throw this.limitsError(slot, new Error(status.quotaError))
        }
        throw this.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      } else if (slot.def.id === 'qoder' || slot.def.id === 'qoder-cn') {
        const exec = this.deps.runProgram ?? runProgram
        const status = await readQoderStatus(command.command, args, env, now, {
          platform: this.deps.platform,
          runStatus: async (prog, statusArgs, statusEnv, timeoutMs) => {
            const run = await exec({
              program: prog,
              args: statusArgs,
              cwd: os.homedir(),
              env: statusEnv,
              platform: this.deps.platform,
              timeoutMs,
            })
            return { code: run.code, stdout: run.stdout, stderr: run.output.toString() }
          },
        })
        if (status.signedOut && !status.usage) {
          this.clearLimitsError(slot)
          this.signedOut(slot)
          return
        }
        // 先写入已读到的账号身份，即使后续配额接口失败或套餐无正数额度也不拖垮已登录状态。
        if (status.account && !throughGateway(slot)) {
          this.setAccount(slot, status.account)
        }
        if (status.usage) {
          this.applyVendorUsage(slot, status.usage, now)
          return
        }
        if (status.quotaError) {
          if (
            !status.account &&
            /\b(not authenticated|unauthenticated|not logged in|not signed in|unauthorized|sign in|no credentials)\b/i.test(
              status.quotaError,
            ) &&
            !isTransientOrProxyNetworkError(status.quotaError)
          ) {
            this.clearLimitsError(slot)
            this.signedOut(slot, { error: status.quotaError })
            return
          }
          throw this.limitsError(slot, new Error(status.quotaError))
        }
        throw this.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      } else if (slot.def.id === 'kilo') {
        usage = await readKiloProfile(command.command, args, env, {
          platform: this.deps.platform,
        })
      } else {
        usage = await readAuggieAccount(command.command, args, env, os.homedir(), now)
      }
      if (!usage)
        throw this.limitsError(
          slot,
          new Error(t('agent.unknownAccountReply', { agent: slot.name })),
        )
      this.applyVendorUsage(slot, usage, now)
      return
    }
    const report = limitsReport(slot.def.id)
    if (!connection.readLimits && report) {
      const version = runtime.init.version ?? slot.h.binaryVersion
      if (report.version !== undefined && !versionAtLeast(version, report.version)) return
      const read = await this.reportLimits(slot, runtime, report)
      if (read) this.applyVendorUsage(slot, read.usage, read.now)
      return
    }
    if (!connection.readLimits) return
    if (throughGateway(slot) || claudeWithoutSubscription(slot)) {
      const now = Date.now()
      slot.limitsReadAt = now
      this.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.emit(slot)
      return
    }
    if (slot.def.id === 'codex' && probePlan && connection.readAuthStatus) {
      // 强制刷新限额时顺带主动刷新 Codex 账号令牌，确保订阅套餐变更后名称立即更新。
      try {
        await connection.readAuthStatus({ force: true })
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (slot.def.id === 'codex' && slot.signIn === 'required') {
      // 已明确未登录时直接收敛限额状态，避免强行调 account/rateLimits/read 产生多余报错。
      const hadLimits =
        slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null
      slot.limits.clear()
      slot.balances = []
      this.resetCodexCreditsTracking(slot)
      this.clearLimitsError(slot)
      if (hadLimits) this.emit(slot)
      return
    }
    if (codexWithoutChatGptAuth(slot)) {
      // API Key 认证的 Codex 没有 ChatGPT 套餐配额，无论是否强制刷新均直接收敛。
      const now = Date.now()
      slot.limitsReadAt = now
      slot.limitsUnsupported = true
      this.clearLimitsError(slot)
      slot.limits.clear()
      slot.balances = []
      this.resetCodexCreditsTracking(slot)
      this.emit(slot)
      return
    }
    let limits: PlanLimit[]
    try {
      limits = await connection.readLimits()
    } catch (error) {
      throw this.limitsError(slot, error)
    }
    if (this.isOfficialDisabled(slot.id)) return
    const now = Date.now()
    slot.limitsReadAt = now
    this.clearLimitsError(slot)
    const mergedRaw = throughGateway(slot)
      ? []
      : mergeReadLimits([...slot.limits.values()], limits, now)
    const merged =
      slot.def.id === 'codex' && limits.length === 0
        ? pruneStaleCodexSpendLimits(mergedRaw)
        : mergedRaw
    slot.limits.clear()
    for (const limit of merged) slot.limits.set(limit.window, limit)
    this.syncCodexExhaustionReset(slot)
    this.emit(slot)
    // The windows do not wait for the reset credits, which arrive in a status of their own.
    // 当 app-server 未返回任何窗口与余额（例如旧版 Codex CLI 企业版账号）时，等待一次 wham/usage 兜底。
    if (slot.def.id === 'codex') {
      if (slot.limits.size === 0 && slot.balances.length === 0) {
        await this.readResets(slot)
      } else {
        void this.readResets(slot)
      }
    }
  }

  /** Where Codex keeps its ChatGPT sign-in; null for another agent or an unchecked version. */
  private codexPlace(slot: Slot): CodexPlace | null {
    if (slot.def.id !== 'codex' || slot.account?.kind !== 'account') return null
    const version = slot.init?.version ?? slot.h.binaryVersion
    const folder = this.configFolder(slot.id)
    if (!folder || !version || !versionAtLeast(version, CODEX_RESETS_VERSION)) return null
    if (!/^[\w.+-]+$/.test(version)) return null
    return {
      env: this.deps.env.agentEnv(slot.id),
      home: os.homedir(),
      platform: this.deps.platform,
      now: Date.now(),
      folder,
      version,
    }
  }

  /**
   * Reads Codex's reset credits with the windows, never twice within `RESETS_GAP_MS` however
   * often a refresh is pressed. Never rejects: what fell short is kept for the status.
   */
  private readResets(slot: Slot, retried = false): Promise<void> {
    if (slot.resetsRun) return slot.resetsRun
    if (Date.now() - slot.resetsReadAt < RESETS_GAP_MS) return Promise.resolve()
    slot.resetsRun = this.resetsRead(slot, retried).finally(() => {
      slot.resetsRun = null
    })
    return slot.resetsRun
  }

  private async resetsRead(slot: Slot, retried: boolean): Promise<void> {
    if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
    slot.resetsRetry = null
    if (this.isOfficialDisabled(slot.id)) return
    const place = this.codexPlace(slot)
    let resets = place ? slot.resets : null
    let error: ResetsError | null = null
    let whamUsage: CodexWhamUsage | null = null
    if (place) {
      slot.resetsReadAt = place.now
      try {
        const read = await readCodexResets(place)
        resets = read?.resets && read.resets.count > 0 ? read.resets : null
        whamUsage = read?.usage ?? null
        if (read && read.details !== 'read') {
          error = read.details === 'failed' ? 'details' : read.details
        }
      } catch (failed) {
        const status = failed instanceof UsageReadError ? failed.status : undefined
        // A failed count read is told only where credits were shown, or the sign-in ran out.
        error = status === 401 ? 'sign-in-expired' : resets ? 'failed' : null
        const message = failed instanceof Error ? failed.message : String(failed)
        this.deps.diagnostics.log('warn', `${slot.name}: the reset credits read failed: ${message}`)
      }
    }
    if (this.isOfficialDisabled(slot.id)) return
    // The expiries are tried again sooner than the next regular read, once.
    if (!retried && !this.stopped && (error === 'details' || error === 'failed')) {
      slot.resetsRetry = setTimeout(() => {
        slot.resetsRetry = null
        void this.readResets(slot, true)
      }, RESETS_RETRY_MS)
      slot.resetsRetry.unref?.()
    }
    let usageChanged = false
    let planChanged = false
    if (
      whamUsage &&
      !throughGateway(slot) &&
      !codexWithoutChatGptAuth(slot) &&
      slot.account?.kind === 'account'
    ) {
      const observedAt = place?.now ?? Date.now()
      if (whamUsage.creditsUnavailable) {
        slot.codexCreditsState = 'unavailable'
        slot.codexCreditsObservedAt = observedAt
        slot.codexExtraUsageConfirmedByTurnAt = 0
      } else if (whamUsage.creditsAvailable) {
        slot.codexCreditsState = 'available'
        slot.codexCreditsObservedAt = observedAt
      }
      if (!whamUsage.planBlocked && whamUsage.limits.some((item) => item.extraUsage === true)) {
        slot.codexWhamAllowedObserved = true
      }
      const beforeLimits = [...slot.limits.values()]
      const beforeBalances = slot.balances
      const merged = mergeCodexWhamSupplement(beforeLimits, beforeBalances, whamUsage, {
        preserveExtraUsageWhenCreditsAvailable:
          !slot.codexWhamAllowedObserved || slot.codexExtraUsageConfirmedByTurnAt > observedAt,
      })
      if (JSON.stringify(beforeLimits) !== JSON.stringify(merged.limits)) {
        slot.limits.clear()
        for (const limit of merged.limits) slot.limits.set(limit.window, limit)
        usageChanged = true
      }
      this.syncCodexExhaustionReset(slot)
      if (JSON.stringify(beforeBalances) !== JSON.stringify(merged.balances)) {
        slot.balances = merged.balances
        usageChanged = true
      }
      if (
        whamUsage.planType &&
        planName(whamUsage.planType) !== null &&
        slot.account.label === 'ChatGPT'
      ) {
        const nextAccount = { ...slot.account, label: chatGptPlanLabel(whamUsage.planType) }
        planChanged = accountModelsMayHaveChanged(slot, slot.account, nextAccount)
        slot.account = nextAccount
        usageChanged = true
      }
    }
    const resetsChanged =
      JSON.stringify(slot.resets) !== JSON.stringify(resets) || slot.resetsError !== error
    if (!resetsChanged && !usageChanged) {
      return
    }
    slot.resets = resets
    slot.resetsError = error
    this.emit(slot)
    if (planChanged) {
      this.scheduleOptionsRefresh(slot)
    }
  }

  /**
   * Spends one of Codex's reset credits, which cannot be undone, then reads the windows and the
   * credits again: both changed with it, so neither is edited here.
   */
  async spendReset(
    agentId: AgentId,
    creditId: string,
    requestId: string,
  ): Promise<{ code: ResetSpendCode }> {
    const slot = this.registeredSlot(agentId)
    const place = this.codexPlace(slot)
    if (!place) throw new HostError('agent_error', t('agent.noResets', { agent: slot.name }))
    let code: ResetSpendCode
    try {
      code = await spendCodexReset(place, creditId, requestId)
    } catch (error) {
      if (error instanceof UsageReadError && error.status === 401) {
        throw new HostError('agent_error', t('agent.resetSignInExpired', { agent: slot.name }))
      }
      throw agentError(error)
    }
    await slot.resetsRun?.catch(() => {})
    slot.resetsReadAt = 0
    await this.refreshLimits(agentId, { force: true }).catch(() => {})
    await this.readResets(slot)
    return { code }
  }

  /**
   * Reads the plan limits with the sign-in the harness keeps, which needs no agent running, at the
   * version a start runs: the running one's, else the installed package's or program's.
   */
  private async readWithStoredSignIn(slot: Slot, reader: StoredSignInReader): Promise<void> {
    slot.storedSignInMissing = false
    const detection = slot.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const version =
      slot.init?.version ??
      (adapter
        ? (adapter.current?.version ?? adapter.version)
        : (detection?.cli?.version ?? slot.h.binaryVersion))
    if (!readerOpen(reader, version)) return
    // A signed-out Cursor is told by its CLI, before any sign-in of its own is looked for.
    if (
      slot.def.id === 'cursor' &&
      (await this.readCursorSignIn(slot))?.state === 'unauthenticated'
    )
      return
    const now = Date.now()
    let usage: VendorUsage
    try {
      usage = await reader.read({
        env: this.deps.env.agentEnv(slot.id),
        home: this.deps.homeDir ?? os.homedir(),
        platform: this.deps.platform,
        now,
        ...(slot.def.id === 'cursor'
          ? {
              renew: async () => {
                await this.runCursorCli(slot, ['status'])
              },
            }
          : {}),
      })
    } catch (error) {
      if (error instanceof KeychainRefused) {
        throw new HostError('agent_error', t('agent.keychainRefused', { agent: slot.name }))
      }
      if (error instanceof SignInMissingError && this.needsStoredSignIn(slot)) {
        if (this.isOfficialDisabled(slot.id)) return
        slot.storedSignInMissing = true
        this.signedOut(slot, { localOnly: true })
        return
      }
      throw this.limitsError(slot, error)
    }
    this.applyVendorUsage(slot, usage, now)
  }

  /**
   * Whether the agent is signed out when it stores no sign-in: not with a key or a gateway, nor
   * while the process known to be signed in still runs.
   */
  private needsStoredSignIn(slot: Slot): boolean {
    const { account, authenticatedRun } = slot
    if (slot.apiKey || (account && account.kind !== 'account' && account.kind !== 'none')) {
      return false
    }
    return authenticatedRun === null || authenticatedRun !== slot.launched
  }

  /** Runs the user's Cursor CLI with `args` in place of `acp`, with the agent's environment. */
  private async runCursorCli(slot: Slot, args: string[], timeoutMs = 20_000): Promise<ProgramRun> {
    const command = this.display(slot)
    const run = this.deps.runProgram ?? runProgram
    return run({
      program: command.command,
      args: [...command.args.filter((arg) => arg !== 'acp'), ...args],
      cwd: os.homedir(),
      env: { ...this.deps.env.agentEnv(slot.id), ...command.env },
      platform: this.deps.platform,
      timeoutMs,
    })
  }

  /**
   * Populates Cursor's cached models via `cursor-agent --list-models` without creating an ACP
   * session (Cursor ACP does not support deleting probe sessions). Preserves existing ACP options
   * when already known and surfaces auth-required / timeout / failure states cleanly.
   */
  private async readCursorCliModels(
    slot: Slot,
    log: (message: string) => void,
    { strict }: { strict: boolean },
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const timeoutMs = this.timings.optionsMs
    const noOptionsError = () =>
      new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(timeoutMs / 1000),
        }),
      )
    let run: ProgramRun
    try {
      run = await this.runCursorCli(slot, ['--list-models'], timeoutMs)
    } catch (error) {
      log(`could not list models via CLI: ${agentError(error).message}`)
      if (strict) throw agentError(error)
      return null
    }
    const stderr = run.output.toString()
    const authNeeded =
      /authentication required|not logged in|please log in|login required|sign in/i.test(
        `${run.stdout}\n${stderr}`,
      )
    if (run.timedOut) {
      log(`timed out listing models via CLI after ${timeoutMs}ms`)
      if (strict) throw noOptionsError()
      return null
    }
    if (run.code !== 0) {
      if (authNeeded) {
        const combined = `${run.stdout}\n${stderr}`
        if (await this.checkProxyUnreachable(agentId, combined)) {
          slot.proxySuppressedAuth = true
          if (strict) throw noOptionsError()
          return null
        }
        this.authRequired(agentId, { error: combined })
        return null
      }
      log(`--list-models exited with code ${run.code ?? 'null'}`)
      if (strict) throw noOptionsError()
      return null
    }
    const option = cursorModelsConfigOption(parseCursorModelList(run.stdout))
    if (!option) {
      if (authNeeded) {
        const combined = `${run.stdout}\n${stderr}`
        if (await this.checkProxyUnreachable(agentId, combined)) {
          slot.proxySuppressedAuth = true
          if (strict) throw noOptionsError()
          return null
        }
        this.authRequired(agentId, { error: combined })
        return null
      }
      log('--list-models returned no recognizable models')
      if (strict) throw noOptionsError()
      return null
    }
    const config = [option]
    this.hooks.optionsSeen(agentId, config, this.deps.reportsDir)
    this.signedIn(agentId)
    return config
  }

  private hermesConfigOptions(slot: Slot) {
    const env = this.openCodeEnv(slot)
    return {
      env,
      home: this.openCodeHome(env),
      platform: this.deps.platform,
      chosen: this.chosenFolder(slot),
    }
  }

  private async hasStaleHermesConfig(slot: Slot): Promise<boolean> {
    if (!this.hooks.optionsKnown(slot.id)) return false
    const last =
      slot.hermesConfigFingerprint ?? this.hooks.optionsMeta?.(slot.id)?.configFingerprint ?? null
    if (last === null) return false
    const current = await fingerprintHermesConfig(this.hermesConfigOptions(slot))
    return current !== last
  }

  /**
   * Populates Hermes Agent's cached `model` option directly from `config.yaml` without spawning
   * an unprompted ACP session. Degrades cleanly when `config.yaml` is missing, unreadable, or
   * malformed.
   */
  private async readHermesConfigModels(
    slot: Slot,
    log: (message: string) => void,
  ): Promise<ConfigOption[] | null> {
    const read = await readHermesConfigOption(this.hermesConfigOptions(slot))
    if (!read.option) {
      if (read.path) {
        log(`no recognizable models found in ${read.path}`)
      }
      return null
    }
    const config = [read.option]
    this.hooks.optionsSeen(slot.id, config, this.deps.reportsDir)
    slot.hermesConfigFingerprint = read.fingerprint
    this.hooks.optionsFingerprintSeen?.(slot.id, read.fingerprint)
    return config
  }

  private zcodeConfigContext(slot: Slot): { env: Env; home: string; platform: Platform } {
    const rawEnv = this.startEnv(slot)
    const chosen = this.chosenFolder(slot)
    const base: Env =
      chosen && slot.def.configVariable ? { ...rawEnv, [slot.def.configVariable]: chosen } : rawEnv
    const home =
      (this.deps.platform === 'win32'
        ? getEnv(base, 'USERPROFILE', this.deps.platform)
        : getEnv(base, 'HOME', this.deps.platform)
      )?.trim() ||
      this.deps.homeDir ||
      os.homedir()
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    const env = resolveZCodeConfigEnv({
      env: base,
      specEnv,
      home,
      platform: this.deps.platform,
    })
    return { env, home, platform: this.deps.platform }
  }

  /**
   * Checks whether ZCode's cached options lag behind `provider_config.json`, including legacy
   * non-provisional caches that stored only `mode` before `defaultModelSelection` was configured.
   */
  private async inspectZCodeConfig(slot: Slot): Promise<ZCodeConfigCheck> {
    const snapshot = await fingerprintZCodeProviderConfig(this.zcodeConfigContext(slot))
    if (!this.hooks.optionsKnown(slot.id)) {
      return { ...snapshot, stale: false }
    }
    const meta = this.hooks.optionsMeta?.(slot.id) ?? null
    const last = slot.zcodeConfigFingerprint ?? meta?.configFingerprint ?? null
    if (last !== null && last.startsWith('zcode:')) {
      const stale = snapshot.fingerprint !== last
      if (!stale && slot.zcodeConfigFingerprint === null) {
        slot.zcodeConfigFingerprint = snapshot.fingerprint
      }
      return { ...snapshot, stale }
    }
    if (!meta) {
      return { ...snapshot, stale: false }
    }
    const missingModel = meta.hasModelOption === false
    const modifiedAfterObserved =
      snapshot.exists && meta.observedAt > 0 && snapshot.mtimeMs > meta.observedAt
    if (missingModel || modifiedAfterObserved) {
      return { ...snapshot, stale: true }
    }
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return { ...snapshot, stale: false }
  }

  /**
   * Populates ZCode's mode and active default model directly from `provider_config.json` without
   * spawning a CLI process, then persists the file fingerprint so unchanged model-less configs
   * are not re-probed in a tight loop.
   */
  private async readZCodeConfigOptions(slot: Slot): Promise<ConfigOption[]> {
    const ctx = this.zcodeConfigContext(slot)
    const snapshot = await fingerprintZCodeProviderConfig(ctx)
    const config = await buildZCodeConfigOptions(ctx)
    this.hooks.optionsSeen(slot.id, config, this.deps.reportsDir)
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    this.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
    return config
  }

  /** Cursor's sign-in, account and plan from its CLI's `about`; null when that cannot be read. */
  private async readCursorSignIn(slot: Slot): Promise<CursorSignIn | null> {
    const run = await this.runCursorCli(slot, ['about', '--format', 'json'])
    const signIn = parseCursorAbout({
      code: run.code,
      stdout: run.stdout,
      stderr: run.output.toString(),
    })
    if (!signIn) this.deps.diagnostics.ignored(slot.id, null, 'about with an unknown answer')
    else if (signIn.account) this.setAccount(slot, signIn.account)
    else this.signedOut(slot)
    return signIn
  }

  /**
   * Google Antigravity's quota groups, read via `agy usage --json` (1.5.22+) with automatic
   * fallback to `agy -p "/usage" --output-format json` on older CLI versions.
   * Respects version gates, busy-session deferral, and full multi-account file isolation:
   * - Added isolated accounts run with `sanitizeAgyIsolatedEnv`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`,
   *   and `HOME`/`USERPROFILE` pointing at their own folder, and never spawn `agy` when no local
   *   token file is present or when `agy < 1.5.16`.
   * - The default account strips `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` so it continues reading the
   *   system keyring, and probes sign-in via a hidden ACP session first when unknown so signed-out
   *   accounts never trigger a browser window on older `agy` versions.
   * - Non-forced reads stay deferred while sessions sharing the same account home are busy,
   *   because `agy usage --json` still starts the embedded language server and runs startup
   *   interrupted-conversation recovery (`antigravity-cli#1884`, verified on `agy 1.5.23`).
   */
  private async readAntigravityLimits(slot: Slot, force = false, probePlan = false): Promise<void> {
    await slot.h.binaryVersionAsked
    const { ownHome, home } = this.antigravityHome(slot)
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.programVersion(slot.h, detection?.state === 'available' ? detection.spec : null)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (!versionAtLeast(version, ANTIGRAVITY_USAGE_VERSION)) return

    const beforeSync = await this.syncAntigravityIdentity(slot)
    let method = beforeSync.method
    if (beforeSync.accountSwitched || slot.agyPlanNeedsRefresh) {
      await this.releaseAfterAntigravitySwitch(slot)
    }
    // Isolated probe accounts (added accounts and file-backed default accounts) run `agy usage --json`
    // in a probe home without `conversations/`, avoiding races with active ACP sessions. Keyring-backed
    // default accounts prefer in-process ACP `/usage` on agy 1.5.31+ while busy, or defer.
    if (this.antigravityUsageBusy(slot)) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!force && this.antigravityHasNoPlan(slot, method)) return
      let triedAcp = false
      if ((!force || !probePlan) && this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.applyVendorUsage(slot, { limits: liveLimits, balances: slot.balances }, Date.now())
            return
          }
          if (!force || slot.agyLimitsReason === 'administrator-managed') {
            this.noteAntigravityEmptyLiveLimits(slot)
            return
          }
        }
      }
      if (!force) {
        this.deferAntigravityLimits(slot, triedAcp)
        return
      }
    }
    let signInProbed = false
    if (ownHome) {
      if (antigravityLimitsRead(method) === 'none') return
      if (!slot.agyTokenPresent) {
        this.authRequired(slot.id)
        throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
      }
    } else {
      if ((method === null && !slot.signInAnswered) || slot.signIn === 'required') {
        method = await this.askAntigravitySignIn(slot)
        signInProbed = true
      }
      const read = antigravityLimitsRead(method)
      if (read === 'none') return
      if (read === 'unknown') {
        if (!force) return
        throw new HostError('agent_error', t('agent.antigravityNoPlan', { agent: slot.name }))
      }
    }

    const command = this.display(slot)
    const program = this.binaryProgram(slot)
    const args: string[] = []
    for (let i = 0; i < command.args.length; i++) {
      const arg = command.args[i]!
      if (arg === 'acp') continue
      if (arg === '--gemini-dir' || arg === '--gemini_dir' || arg === '--app-data-dir') {
        i++
        continue
      }
      args.push(arg)
    }
    const baseEnv = { ...this.startEnv(slot), ...command.env }
    const env = ownHome ? withHome(baseEnv, ownHome, this.deps.platform) : baseEnv
    await mkdir(this.deps.reportsDir, { recursive: true })
    let isolatedTokenHome: string | null = ownHome
    if (!ownHome && this.antigravityUsesIsolatedProbe(slot)) {
      const tokenSummary = await readAgyHomeTokenSummary(home, this.deps.platform)
      if (tokenSummary.usable) {
        isolatedTokenHome = home
      } else {
        slot.agyUsesFileStorage = false
      }
    }
    // Re-check busy status right before spawning `agy usage --json` (including if a default-account
    // file token became unavailable above and fell back to the shared home).
    if (!force && this.antigravityUsageBusy(slot)) {
      let triedAcp = false
      if (this.canReadAntigravityOverAcp(slot)) {
        triedAcp = true
        const liveLimits = await slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
        if (liveLimits) {
          if (liveLimits.length > 0) {
            this.applyVendorUsage(slot, { limits: liveLimits, balances: slot.balances }, Date.now())
            return
          }
          this.noteAntigravityEmptyLiveLimits(slot)
          return
        }
      }
      this.deferAntigravityLimits(slot, triedAcp)
      return
    }
    // A read that ran out of time may still be removing its copies from the same probe home.
    while (slot.agyUsageRead) await slot.agyUsageRead.done
    if (this.stopped || !this.has(slot.id) || this.isDisabled(slot.id)) return
    const now = Date.now()
    const abort = new AbortController()
    let usage: AntigravityUsageResult
    try {
      const reading = readAntigravityUsage(
        {
          name: slot.name,
          program,
          args,
          env,
          cwd: this.deps.reportsDir,
          platform: this.deps.platform,
          timeoutMs: 30_000,
          version,
          isolatedTokenHome,
          retryDelaysMs: this.timings.antigravityUsageRetryDelaysMs,
          signal: abort.signal,
          ...(this.deps.runProgram ? { run: this.deps.runProgram } : {}),
        },
        now,
      )
      const read = {
        abort,
        done: reading.then(
          () => {},
          () => {},
        ),
      }
      slot.agyUsageRead = read
      void read.done.then(() => {
        if (slot.agyUsageRead === read) slot.agyUsageRead = null
      })
      usage = await reading
    } catch (error) {
      if (abort.signal.aborted) return
      // Numbers read before stay with the error beside them, and the backoff reads again.
      if (
        error instanceof AntigravityRegionError &&
        slot.limits.size === 0 &&
        slot.balances.length === 0
      ) {
        slot.limitsReadAt = now
        slot.agyLimitsReason = 'region-unavailable'
        slot.limitsUnsupported = true
        this.limitsReadEnded(slot, error.message)
        this.emit(slot)
        return
      }
      throw await this.antigravityLimitsError(slot, error, { force, ownHome })
    }
    if (abort.signal.aborted) return
    // `agy -p "/usage"` authenticates with the active keyring/file token and writes the observed
    // email into a fresh CLI log; sync identity before merging limits so an external account switch
    // clears stale limits and plan labels immediately.
    const afterSync = await this.syncAntigravityIdentity(slot)
    if (afterSync.accountSwitched) {
      await this.releaseAfterAntigravitySwitch(slot)
    }
    const beforeLimits = [...slot.limits.values()]
    const adminManaged = usage.adminManaged === true
    if (adminManaged) {
      slot.limitsFailures = 0
      slot.limitsNextReadAt = 0
      slot.limitsFailedAt = 0
      slot.agyLimitsReason = 'administrator-managed'
      slot.limitsUnsupported = true
    } else if (usage.limits.length > 0 || usage.balances.length > 0) {
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
    }
    // 拿到最新配额后先立即推送给前端，避免被后续的套餐探测或空闲进程重启阻塞展示。
    this.applyVendorUsage(slot, usage, now, {
      skipOptionsRefresh: true,
      dropLimits: adminManaged,
    })
    const afterLimits = [...slot.limits.values()]
    const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
    const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
    const catalogStale = force
      ? this.isAntigravityCatalogStaleForLimits(slot)
      : this.shouldAutoReprobeStaleAntigravityCatalog(slot)
    const shouldProbePlan =
      afterSync.accountSwitched ||
      slot.agyPlanNeedsRefresh ||
      (probePlan && !signInProbed) ||
      quotaChanged ||
      catalogStale
    if (shouldProbePlan) {
      if (catalogStale) {
        slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
      }
      const epochBeforeProbe = slot.agyStateEpoch
      const probed = await this.probeAntigravityPlan(slot, {
        restartIdle: probePlan && !afterSync.accountSwitched,
        allowShrink: afterSync.accountSwitched || quotaShrank,
        limitsSnapshot: afterLimits,
        limitsAuthoritative: true,
      })
      if (!probed && slot.runtime?.init.capabilities.authStatus && (quotaChanged || catalogStale)) {
        if (afterSync.accountSwitched || quotaShrank) slot.agyOptionsAllowShrink = true
        this.scheduleOptionsRefresh(slot)
      }
      // Restore freshly read limits, balances, or admin-managed state if a plan change cleared them during the probe.
      if (
        (usage.limits.length > 0 || usage.balances.length > 0 || adminManaged) &&
        slot.signIn !== 'required' &&
        !throughGateway(slot) &&
        (slot.agyStateEpoch !== epochBeforeProbe ||
          (adminManaged
            ? slot.agyLimitsReason !== 'administrator-managed' || slot.limits.size > 0
            : slot.limits.size === 0 && slot.balances.length === 0))
      ) {
        if (adminManaged) {
          slot.agyLimitsReason = 'administrator-managed'
          slot.limitsUnsupported = true
        }
        this.applyVendorUsage(slot, usage, now, {
          skipOptionsRefresh: true,
          dropLimits: adminManaged,
        })
      }
    }
  }

  /**
   * Asks agy how it is signed in without opening a browser: a hidden ACP session names the Google
   * plan when signed in, and refuses the session when signed out.
   */
  private async askAntigravitySignIn(slot: Slot): Promise<string | null> {
    const runtime = await this.ensureReady(slot.id)
    if (!runtime.connection.unpromptedSessions) return slot.signInMethod
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    try {
      if (
        await this.readInHiddenSession(slot, runtime, log, undefined, { retryDegradedAgy: true })
      ) {
        this.signedIn(slot.id)
        await this.syncAntigravityIdentity(slot)
      }
    } catch (error) {
      if (
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        (isAgyTransientNetworkError(error.message) ||
          (await this.checkProxyUnreachable(slot.id, error)))
      ) {
        slot.proxySuppressedAuth = true
        throw new HostError('agent_error', error.message)
      }
      throw this.limitsError(slot, error)
    }
    if (slot.signIn === 'required') {
      throw new HostError('auth_required', t('agent.antigravitySignedOut', { agent: slot.name }))
    }
    return slot.signInMethod
  }

  /**
   * Cancels the `agy usage` read in flight, whose answer would be for an account no longer used.
   * Resolves once its process has ended and its temporary token copies are removed.
   */
  private async cancelAntigravityUsage(slot: Slot, reason?: Error): Promise<void> {
    const read = slot.agyUsageRead
    if (!read) return
    read.abort.abort(reason)
    await read.done
  }

  /**
   * 分类处理 Antigravity 限额读取失败：
   * - 明确凭据失效（`invalid_grant`/`unauthorized_client`/401/403/缺本地 Token 文件）才翻转 `signIn = 'required'`；
   * - 瞬态网络故障或后台轮询遇到无明确 OAuth 拒绝的裸登录提示时，保留既有登录态与账号信息，仅记录 `limitsError` 并退避重试。
   */
  private async antigravityLimitsError(
    slot: Slot,
    error: unknown,
    options: { force: boolean; ownHome: string | null },
  ): Promise<HostError> {
    if (!(error instanceof AgentRequestError) || error.kind !== 'auth_required') {
      const action = antigravityLimitsErrorAction(error)
      if (action) {
        return new HostError('agent_error', agentError(error).message, {
          limitsErrorAction: action,
        })
      }
      return agentError(error)
    }
    if (
      isTransientOrProxyNetworkError(error) ||
      (await this.checkProxyUnreachable(slot.id, error))
    ) {
      slot.proxySuppressedAuth = true
      return new HostError('agent_error', error.message)
    }
    const kind = antigravityAuthFailureKind(error)
    if (kind === 'confirmed') {
      this.authRequired(slot.id)
      return agentError(error)
    }
    if (kind === 'prompt') {
      if (options.ownHome) {
        const summary = await readAgyHomeTokenSummary(options.ownHome, this.deps.platform)
        if (!summary.usable) {
          slot.agyTokenPresent = false
          this.authRequired(slot.id)
          return agentError(error)
        }
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: agy usage printed a sign-in prompt while local token is still usable; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      const hadSignedIn =
        slot.signIn === 'signed-in' ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      if (!options.force && hadSignedIn) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: background agy usage printed a sign-in prompt without explicit credential rejection; keeping signed-in state for retry`,
        )
        return new HostError('agent_error', error.message)
      }
      this.authRequired(slot.id)
      return agentError(error)
    }
    if (isAgyTransientNetworkError(error.message)) {
      return new HostError('agent_error', error.message)
    }
    this.authRequired(slot.id)
    return agentError(error)
  }

  private antigravityHome(slot: Slot): { ownHome: string | null; home: string } {
    const ownHome = this.ownHome(slot)
    const defaultHome =
      getEnv(
        this.deps.env.agentEnv(slot.id),
        this.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME',
        this.deps.platform,
      ) || os.homedir()
    return { ownHome, home: ownHome ?? defaultHome }
  }

  /**
   * Whether `slot` executes `agy usage --json` inside an isolated probe home
   * (`<home>/.kettu-usage-probe`, without `conversations/`), avoiding upstream
   * `antigravity-cli#1884` races with active ACP sessions.
   */
  private antigravityUsesIsolatedProbe(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.ownHome(slot) !== null) return true
    if (!slot.agyUsesFileStorage) return false
    const detection = slot.h.detection
    const version =
      slot.init?.version ??
      this.programVersion(slot.h, detection?.state === 'available' ? detection.spec : null)
    return version === null || supportsAgyIsolation(version)
  }

  /**
   * Whether any Antigravity slot sharing `slot`'s home directory currently has active ACP
   * conversation or turn activity that could race with `agy` CLI startup recovery.
   */
  private antigravityBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const busyCount = this.hooks.activeTurnSessions ?? this.hooks.busySessions
    if (!busyCount) return false
    if (busyCount(slot.id) > 0) return true
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    for (const peer of this.slots.values()) {
      if (peer === slot || peer.def.id !== 'antigravity') continue
      if (pathKey(this.antigravityHome(peer).home, this.deps.platform) !== targetHome) continue
      if (busyCount(peer.id) > 0) return true
    }
    return false
  }

  /**
   * Whether reading `agy usage --json` for `slot` must defer due to active sessions:
   * - Isolated probe accounts (added `antigravity~*` accounts and file-backed default accounts)
   *   run inside `<home>/.kettu-usage-probe` without `conversations/`, so they never trigger
   *   upstream `antigravity-cli#1884` and never defer for busy sessions (per-slot `limitsRun`,
   *   `limitsMs` cooldown, and `afterOpenings()` prevent overlap).
   * - Keyring-backed default accounts share the user's home directory, so they defer while
   *   active ACP turns/activity are running on that home.
   */
  private antigravityUsageBusy(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.antigravityUsesIsolatedProbe(slot)) return false
    return this.antigravityBusy(slot)
  }

  /** 判断该 Antigravity 槽位是否已满足后台静默读取配额的条件（不弹窗、不拉起常驻进程）。 */
  private canReadAntigravityInBackground(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (this.isDisabled(slot.id) || slot.signIn === 'required') return false
    if (!slot.runtime && slot.h.detection && slot.h.detection.state !== 'available') return false
    const ownHome = this.ownHome(slot)
    if (ownHome) {
      // 独立账号在重启恢复后可能尚未同步 agyTokenPresent；只要已有本地 Token 或恢复自已登录快照，即可由 readAntigravityLimits 先验文件再静默读取。
      return (
        slot.agyTokenPresent ||
        slot.limits.size > 0 ||
        slot.balances.length > 0 ||
        slot.account?.kind === 'account' ||
        antigravityLimitsRead(slot.signInMethod) === 'read'
      )
    }
    return antigravityLimitsRead(slot.signInMethod) === 'read'
  }

  /**
   * Whether `slot` can read refreshed plan limits in-process via `agy acp` 1.5.31+'s `/usage`
   * slash command on an already-running session child without spawning a second `agy` process.
   */
  private canReadAntigravityOverAcp(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const runtime = slot.runtime
    if (!runtime || runtime.connection.isClosed || !runtime.connection.readLiveLimits) return false
    if (this.hooks.liveSessions(slot.id) <= 0) return false
    const version =
      runtime.init.version ??
      slot.init?.version ??
      this.programVersion(
        slot.h,
        slot.h.detection?.state === 'available' ? slot.h.detection.spec : null,
      )
    return versionAtLeast(version, ANTIGRAVITY_ACP_USAGE_VERSION)
  }

  /**
   * Whether an Antigravity slot is already known to have no Google subscription plan (for example
   * a gateway, API key, cloud project, or a default account whose ACP session answer named no
   * tier).
   */
  private antigravityHasNoPlan(slot: Slot, method: string | null = slot.signInMethod): boolean {
    if (slot.def.id !== 'antigravity') return false
    if (throughGateway(slot)) return true
    const read = antigravityLimitsRead(method)
    if (read === 'none') return true
    if (read === 'read') return false
    return !this.ownHome(slot) && slot.signInAnswered && slot.signIn !== 'required'
  }

  /**
   * Records an in-process ACP `/usage` response that succeeded without a quota section (such as a
   * third-party gateway) so cooldown applies instead of deferring into a skip-cooldown retry loop.
   */
  private noteAntigravityEmptyLiveLimits(slot: Slot): void {
    slot.limitsReadAt = Date.now()
    this.clearAntigravityLimitsDeferred(slot)
    if (
      slot.signInAnswered &&
      slot.answeredSignIn === null &&
      slot.limits.size === 0 &&
      slot.balances.length === 0 &&
      slot.account?.kind !== 'account'
    ) {
      slot.limitsUnsupported = true
    }
  }

  /**
   * Whether reading Antigravity limits right now must stay deferred due to busy sessions:
   * either ACP `/usage` is unavailable, or an earlier busy-period ACP `/usage` read returned
   * no usable limits and is still within its retry cooldown window.
   */
  private shouldDeferAntigravityUsage(slot: Slot, now = Date.now()): boolean {
    if (!this.antigravityUsageBusy(slot)) return false
    return !this.canReadAntigravityOverAcp(slot) || now < slot.limitsDeferredAfterAcpUntil
  }

  private clearAntigravityLimitsDeferred(slot: Slot): void {
    slot.limitsDeferred = false
    slot.limitsDeferredAfterAcpUntil = 0
    slot.limitsDeferredLoggedAt = 0
  }

  private deferAntigravityLimits(slot: Slot, afterAcp = false): void {
    slot.agyWasBusy = true
    const now = Date.now()
    if (afterAcp) slot.limitsDeferredAfterAcpUntil = now + AGY_ACP_DEFER_COOLDOWN_MS
    if (!slot.limitsDeferred) {
      slot.limitsDeferred = true
      slot.limitsDeferredLoggedAt = now
      this.deps.diagnostics.event(slot.id, 'limits read deferred', 'busy sessions')
      return
    }
    if (now - slot.limitsDeferredLoggedAt >= DEFERRED_LIMITS_LOG_INTERVAL_MS) {
      slot.limitsDeferredLoggedAt = now
      const detail =
        slot.limitsReadAt > 0
          ? `busy sessions (last read ${Math.max(0, Math.round((now - slot.limitsReadAt) / 60_000))}m ago)`
          : 'busy sessions'
      this.deps.diagnostics.event(slot.id, 'limits read still deferred', detail)
    }
  }

  /**
   * 在微任务中补刷 Antigravity 配额，确保连续 turn 切换稳定后再触发：
   * - `triggerFresh = false`：仅补刷之前因忙碌被延后的读取；
   * - `triggerFresh = true`（会话活动状态变化时）：账号进入空闲瞬间，若此前被延后、刚从忙碌转空闲，或已有窗口过期/超冷却，立即跟进刷新。
   */
  private scheduleDeferredLimitsFlush(slot: Slot, triggerFresh = false, becameIdle = false): void {
    if (this.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    let hasCandidate = triggerFresh || becameIdle
    if (!hasCandidate) {
      for (const peer of this.slots.values()) {
        if (peer.def.id !== 'antigravity' || !peer.limitsDeferred) continue
        if (pathKey(this.antigravityHome(peer).home, this.deps.platform) === targetHome) {
          hasCandidate = true
          break
        }
      }
    }
    if (!hasCandidate) return
    const existing = this.deferredLimitsHomes.get(targetHome)
    if (existing !== undefined) {
      if (triggerFresh) existing.triggerFresh = true
      if (becameIdle) existing.becameIdle = true
      return
    }
    this.deferredLimitsHomes.set(targetHome, { triggerFresh, becameIdle })
    queueMicrotask(() => {
      const pending = this.deferredLimitsHomes.get(targetHome)
      this.deferredLimitsHomes.delete(targetHome)
      if (this.stopped || !pending) return
      const now = Date.now()
      for (const peer of this.slots.values()) {
        if (peer.def.id !== 'antigravity') continue
        if (pathKey(this.antigravityHome(peer).home, this.deps.platform) !== targetHome) continue
        if (this.isDisabled(peer.id) || peer.limitsRun) continue
        if (this.shouldDeferAntigravityUsage(peer)) continue
        const expired = this.hasExpiredLimits(peer, now)
        if (
          throughGateway(peer) ||
          this.antigravityHasNoPlan(peer) ||
          peer.limitsUnsupported ||
          peer.signIn === 'required' ||
          this.isLimitsInBackoff(peer, now, expired)
        ) {
          this.clearAntigravityLimitsDeferred(peer)
          continue
        }
        const shortDebounceMs = Math.min(this.timings.limitsMs, EXPIRED_LIMITS_DEBOUNCE_MS)
        const skipCooldown =
          (peer.limitsDeferred && !this.antigravityUsageBusy(peer)) ||
          (pending.becameIdle &&
            this.canReadAntigravityInBackground(peer) &&
            now - peer.limitsReadAt >= shortDebounceMs)
        const freshDue =
          pending.triggerFresh &&
          this.canReadAntigravityInBackground(peer) &&
          ((expired && now - peer.limitsReadAt >= shortDebounceMs) ||
            now - peer.limitsReadAt >= this.timings.limitsMs)
        if (!skipCooldown && !freshDue) continue
        this.refreshLimits(peer.id, skipCooldown ? { skipCooldown: true } : undefined).catch(
          (error: unknown) => {
            const message = (error as Error).message
            this.deps.diagnostics.log(
              'warn',
              `${peer.name}: the deferred plan limits read failed: ${message}`,
            )
          },
        )
      }
    })
  }

  private async captureAgyIdentityKey(slot: Slot): Promise<string | null> {
    if (slot.def.id !== 'antigravity' || this.ownHome(slot)) return null
    const { home } = this.antigravityHome(slot)
    const observed = await readDefaultAgyObservedIdentity(home, this.deps.platform).catch(() => ({
      email: null,
      usesFileStorage: null,
      sourceKey: null,
    }))
    return observed.sourceKey
  }

  /**
   * Releases idle sessions and stops a stale idle Antigravity control process after an account
   * switch so the next plan probe spawns a fresh process with the new credentials.
   */
  private async releaseAfterAntigravitySwitch(slot: Slot): Promise<void> {
    void this.cancelAntigravityUsage(slot)
    await this.hooks.accountChanged(slot.id)
    if (slot.runtime && this.hooks.liveSessions(slot.id) === 0) {
      await this.stopProcess(slot)
    }
  }

  /**
   * Returns true when Antigravity's cached model catalog has at most one model (e.g. a pre-upgrade
   * or degraded Hydrogen-only snapshot) while its observed quota groups already prove multi-model access.
   */
  private isAntigravityCatalogStaleForLimits(slot: Slot): boolean {
    if (slot.def.id !== 'antigravity') return false
    const cachedConfig = this.hooks.optionsMeta?.(slot.id)?.config
    if (!cachedConfig) return false
    const limits = [...slot.limits.values()]
    return (
      antigravityLimitsExpectMultipleModels(limits) &&
      validAgyModelChoices(cachedConfig).length <= 1
    )
  }

  /**
   * Returns true when an automatic (non-forced) refresh should re-probe a stale Antigravity model
   * catalog, throttled to once per observed quota signature to avoid retry loops on persistent flakes.
   */
  private shouldAutoReprobeStaleAntigravityCatalog(slot: Slot): boolean {
    if (!this.isAntigravityCatalogStaleForLimits(slot)) return false
    const signature = antigravityQuotaSignature([...slot.limits.values()])
    return slot.agyStaleCatalogProbedSignature !== signature
  }

  /**
   * Opens a short-lived hidden ACP session to refresh Google Antigravity's plan tier (`label` /
   * `tier`), available model catalog, and observed email. Never interrupts live sessions (restarts
   * only an idle runtime with zero live sessions, and defers while active turns run) and never
   * throws so callers keep any email and limits already read.
   */
  private async probeAntigravityPlan(
    slot: Slot,
    options?: {
      restartIdle?: boolean
      allowShrink?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<boolean> {
    if (slot.def.id !== 'antigravity' || this.isDisabled(slot.id)) return false
    if (slot.runtime?.init.capabilities.authStatus) return false
    await this.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return false
    }
    const ownHome = this.ownHome(slot)
    if (ownHome && !slot.agyTokenPresent) return false
    if (antigravityLimitsRead(slot.signInMethod) === 'none') return false
    if (this.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      if (options?.allowShrink) slot.agyOptionsAllowShrink = true
      return false
    }
    if (slot.runtime && !slot.runtime.connection.unpromptedSessions) return false
    const wasRunning = Boolean(slot.runtime)
    if (options?.restartIdle && slot.runtime && this.hooks.liveSessions(slot.id) === 0) {
      // A long-lived idle `agy acp` process keeps pre-upgrade tier metadata cached; restart it
      // only when no live sessions are attached so existing sessions are never interrupted.
      await this.stopProcess(slot)
      if (this.antigravityBusy(slot)) {
        slot.agyOptionsRefreshPending = true
        if (options?.allowShrink) slot.agyOptionsAllowShrink = true
        return false
      }
    }
    slot.agyPlanNeedsRefresh = false
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    const prevState = slot.state
    const prevDetail = slot.detail
    const prevFailures = [...slot.failures]
    try {
      const runtime = await this.ensureReady(slot.id)
      if (!runtime.connection.unpromptedSessions) return false
      const read = await this.readInHiddenSession(slot, runtime, log, undefined, {
        allowAgyShrink: options?.allowShrink === true,
        retryDegradedAgy: true,
        limitsSnapshot: options?.limitsSnapshot,
        limitsAuthoritative: options?.limitsAuthoritative === true,
      })
      if (read === null) return false
      await this.syncAntigravityIdentity(slot)
      return true
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (
          !isAgyTransientNetworkError(error.message) &&
          !(await this.checkProxyUnreachable(slot.id, error))
        ) {
          this.authRequired(slot.id, { error })
        }
        return false
      }
      // A failed best-effort plan probe must not leave the agent wedged in `failed` when cached
      // account metadata and `/usage` readings should stay usable.
      if (!slot.runtime && prevState !== 'failed' && slot.state === 'failed') {
        slot.failures = prevFailures
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = prevDetail
        this.emit(slot)
      }
      log(`could not refresh its plan tier: ${agentError(error).message}`)
      return false
    } finally {
      if (
        !wasRunning &&
        slot.runtime &&
        this.hooks.liveSessions(slot.id) === 0 &&
        !slot.idleTimer
      ) {
        this.sessionsChanged(slot.id)
      }
    }
  }

  /** The default Antigravity agent, whose sign-in is the one the Antigravity app and `agy` use. */
  private sharesAntigravitySignIn(slot: Slot): boolean {
    return slot.def.id === 'antigravity' && !this.ownHome(slot)
  }

  /** The Google account the default Antigravity agent runs on; null when none is known. */
  private sharedAntigravityEmail(slot: Slot): string | null {
    if (!this.sharesAntigravitySignIn(slot) || slot.signIn === 'required') return null
    if (slot.account ? slot.account.kind !== 'account' : slot.signInMethod === 'gemini-api-key') {
      return null
    }
    return slot.account?.email ?? slot.agyEmail
  }

  /** The user signed in through Kettu, so the account there now needs no confirmation. */
  private acceptSharedAccount(slot: Slot): void {
    if (!this.sharesAntigravitySignIn(slot)) return
    slot.agyAcceptedEmail = this.sharedAntigravityEmail(slot)
  }

  /**
   * The account the default Antigravity agent's shared sign-in was changed to outside Kettu, until
   * the user accepts it with `accept`; null when it is the one they know. An agent with a sign-in
   * of its own never has one. Clients ask before they send a message.
   */
  async checkSharedAccount(agentId: AgentId, accept?: string): Promise<string | null> {
    const slot = this.registeredSlot(agentId)
    if (!this.sharesAntigravitySignIn(slot) || this.isDisabled(agentId)) return null
    const connection = slot.runtime?.connection
    if (connection && !connection.isClosed && slot.runtime?.init.capabilities.authStatus) {
      let timer: ReturnType<typeof setTimeout> | undefined
      // A message waits for this, so a slow or failed answer leaves the account last known.
      await Promise.race([
        connection.readAuthStatus?.().catch(() => {}),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, SHARED_ACCOUNT_READ_MS))),
      ])
      clearTimeout(timer)
    }
    const { accountSwitched } = await this.syncAntigravityIdentity(slot)
    if (accountSwitched) await this.releaseAfterAntigravitySwitch(slot)
    const email = this.sharedAntigravityEmail(slot)
    // Only the account the user was shown is accepted: it may have changed again since.
    if (email !== null && accept !== undefined && sameEmail(accept, email)) {
      slot.agyAcceptedEmail = email
    }
    this.emit(slot)
    const known = slot.agyAcceptedEmail
    return email !== null && known !== null && !sameEmail(known, email) ? email : null
  }

  /**
   * The method a `sharesSignIn` agent is signed in with, its own files read again; it may have
   * changed outside Kettu, in its terminal sign-in or its app.
   */
  private async readSignInMethod(slot: Slot): Promise<string | null> {
    return (await this.syncAntigravityIdentity(slot)).method
  }

  private async syncAntigravityIdentity(
    slot: Slot,
  ): Promise<{ method: string | null; accountSwitched: boolean }> {
    if (slot.def.id !== 'antigravity') return { method: null, accountSwitched: false }
    const epoch = slot.agyStateEpoch
    const { ownHome, home } = this.antigravityHome(slot)
    const text = await readFile(antigravityAuthStateFile(home), 'utf8').catch(() => '')
    if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
    slot.signInFile = antigravitySignInMethod(text)
    let method = this.decideSignIn(slot)
    const beforeSnapshot = accountSnapshot(slot)
    const beforeEmail =
      slot.account?.kind === 'account' ? (slot.account.email ?? slot.agyEmail) : slot.agyEmail
    let changed = false
    let accountSwitched = false

    const tokenTier = (meta: {
      tierDisplayName?: string
      userTier?: string
    }): string | undefined => {
      if (!meta.tierDisplayName && !meta.userTier) return undefined
      return (
        antigravityTierMultiple({
          antigravity: {
            tier: {
              ...(meta.userTier ? { id: meta.userTier } : {}),
              ...(meta.tierDisplayName ? { name: meta.tierDisplayName } : {}),
            },
          },
        }) ?? undefined
      )
    }

    if (ownHome) {
      const summary = await readAgyHomeTokenSummary(ownHome, this.deps.platform)
      let email = summary.email
      if (!email) {
        const logInfo = await readAgyLogIdentity(ownHome, this.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = logInfo.email
      }
      // 独立账号的 `agy usage --json` 跑在隔离探针目录内，若 Token 与主目录日志均未记录邮箱，则补充检查探针目录日志。
      if (!email) {
        const probeHome = antigravityUsageProbeHome(ownHome, this.deps.platform)
        const probeLog = await readAgyLogIdentity(probeHome, this.deps.platform).catch(() => ({
          email: null,
          usesFileStorage: null,
        }))
        email = probeLog.email
      }
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      if (slot.agyTokenPresent !== summary.usable) {
        slot.agyTokenPresent = summary.usable
        changed = true
      }
      if (slot.agyEmail !== email) {
        slot.agyEmail = email
        changed = true
      }
      const hasExplicitApiKey =
        !!slot.def.keySignIn &&
        this.deps.envKeyIsSet?.(slot.id, slot.def.keySignIn.variable) === true
      if (slot.runtime?.init.capabilities.authStatus) {
        // Live `auth/status` is authoritative when the process supports it; avoid clearing its
        // account or toggling sign-in state based on absent local token files.
      } else if (summary.usable) {
        const label = summary.tierDisplayName ?? ''
        const tier = tokenTier(summary)
        if (slot.signIn !== 'signed-in') {
          slot.signIn = 'signed-in'
          changed = true
        }
        const switched = Boolean(beforeEmail && email && beforeEmail !== email)
        if (switched && email) {
          accountSwitched = true
          slot.account = { kind: 'account', label, email, ...(tier ? { tier } : {}) }
          slot.limits.clear()
          slot.limitsReadAt = 0
          this.clearLimitsError(slot)
          this.resetLimitsBackoff(slot)
          slot.answeredSignIn = null
          slot.signInAnswered = false
          slot.agyPlanNeedsRefresh = true
          slot.agyStaleCatalogProbedSignature = null
          method = this.decideSignIn(slot)
          changed = true
        } else if (slot.account) {
          const nextEmail = email && slot.account.email !== email ? email : slot.account.email
          const fillLabel = slot.account.kind === 'account' && !slot.account.label && Boolean(label)
          const nextLabel = fillLabel ? label : slot.account.label
          const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
          if (
            nextEmail !== slot.account.email ||
            nextLabel !== slot.account.label ||
            nextTier !== slot.account.tier
          ) {
            slot.account = {
              ...slot.account,
              email: nextEmail,
              label: nextLabel,
              ...(nextTier ? { tier: nextTier } : {}),
            }
            changed = true
          }
        } else if (!hasExplicitApiKey) {
          slot.account = { kind: 'account', label, email, ...(tier ? { tier } : {}) }
          changed = true
        }
      } else if (!hasExplicitApiKey) {
        if (slot.signIn !== 'required') {
          slot.signIn = 'required'
          changed = true
        }
        if (slot.account && slot.account.kind !== 'api_key') {
          slot.account = null
          changed = true
        }
      }
    } else {
      // Default Antigravity agent: read-only local log/file lookup so external `agy` switches
      // refresh cached identity (and detect file-backed token storage) without triggering OS
      // keychain prompts or overriding live `auth/status` identity.
      const observed = await readDefaultAgyObservedIdentity(home, this.deps.platform).catch(
        (): AgyObservedIdentity => ({
          email: null,
          usesFileStorage: null,
          sourceKey: null,
          tokenUsable: false,
        }),
      )
      if (slot.agyStateEpoch !== epoch) return { method: slot.signInMethod, accountSwitched: false }
      slot.agyUsesFileStorage = observed.usesFileStorage === true && observed.tokenUsable === true
      if (!slot.runtime?.init.capabilities.authStatus) {
        const stalePreLogout =
          observed.sourceKey !== null && observed.sourceKey === slot.agyClearedIdentityKey
        if (!stalePreLogout && observed.email) {
          // The first identity seen after Kettu itself signed in or out is the user's own doing.
          if (slot.agyClearedIdentityKey !== null) slot.agyAcceptedEmail = observed.email
          slot.agyClearedIdentityKey = null
          slot.agyIdentityKey = observed.sourceKey
          if (slot.agyEmail !== observed.email) {
            slot.agyEmail = observed.email
            changed = true
          }
          const isApiKey = slot.account?.kind === 'api_key' || method === 'gemini-api-key'
          if (slot.signIn !== 'required' && !isApiKey) {
            const label = observed.tierDisplayName ?? ''
            const tier = tokenTier(observed)
            const switched = Boolean(beforeEmail && beforeEmail !== observed.email)
            if (switched) {
              accountSwitched = true
              slot.account = {
                kind: 'account',
                label,
                email: observed.email,
                ...(tier ? { tier } : {}),
              }
              slot.limits.clear()
              slot.limitsReadAt = 0
              this.clearLimitsError(slot)
              this.resetLimitsBackoff(slot)
              slot.answeredSignIn = null
              slot.signInAnswered = false
              slot.agyPlanNeedsRefresh = true
              slot.agyStaleCatalogProbedSignature = null
              method = this.decideSignIn(slot)
              changed = true
            } else if (slot.account?.kind === 'account') {
              const nextEmail =
                slot.account.email !== observed.email ? observed.email : slot.account.email
              const fillLabel = !slot.account.label && Boolean(label)
              const nextLabel = fillLabel ? label : slot.account.label
              const nextTier = fillLabel && !slot.account.tier && tier ? tier : slot.account.tier
              if (
                nextEmail !== slot.account.email ||
                nextLabel !== slot.account.label ||
                nextTier !== slot.account.tier
              ) {
                slot.account = {
                  ...slot.account,
                  email: nextEmail,
                  label: nextLabel,
                  ...(nextTier ? { tier: nextTier } : {}),
                }
                changed = true
              }
            } else if (!slot.account && slot.signIn === 'signed-in') {
              slot.account = {
                kind: 'account',
                label,
                email: observed.email,
                ...(tier ? { tier } : {}),
              }
              changed = true
            }
          }
        }
      }
    }

    if (changed) this.emit(slot)
    if (accountSwitched || accountIdentityChanged(beforeSnapshot, accountSnapshot(slot))) {
      void this.hooks.accountChanged(slot.id)
    }
    return { method, accountSwitched }
  }

  /**
   * Google Antigravity's sign-in from what agy showed and the key Kettu holds for it: agy writes
   * its auth state file only when an ACP client calls `authenticate`, so a sign-in in its app or
   * terminal leaves none.
   */
  private decideSignIn(slot: Slot): string | null {
    const key = slot.def.keySignIn
    const method = antigravitySignIn({
      answered: slot.answeredSignIn,
      file: slot.signInFile,
      key: !!key && this.deps.envKeyIsSet?.(slot.id, key.variable) === true,
    })
    if (method !== slot.signInMethod) {
      slot.signInMethod = method
      this.emit(slot)
    }
    return method
  }

  /**
   * Queries Grok's `x.ai/auth/info` without mutating the slot. A running Grok never sees a
   * sign-in made in a terminal, so `reload` has it load the cached token first; null when the
   * reply cannot be read.
   */
  private async queryGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const request = connection.request?.bind(connection)
    if (!request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return null
    const ask = async () => parseGrokAuthInfo(await request<unknown>('_x.ai/auth/info', {}))
    let signIn = await ask()
    if (reload && signIn?.state === 'unauthenticated') {
      // Without a cached token it ends within seconds and opens no browser (1.0.88).
      await connection.authenticate(GROK_CACHED_SIGN_IN).catch(() => {})
      signIn = await ask()
    }
    if (!signIn)
      this.deps.diagnostics.ignored(slot.id, null, 'x.ai/auth/info with an unknown shape')
    return signIn
  }

  /** 通过 CodeBuddy ACP 扩展方法 `_codebuddy.ai/getUserInfo` 读取当前登录账号信息。 */
  private async readCodebuddySignIn(slot: Slot, connection: AgentConnection): Promise<void> {
    const request = connection.request?.bind(connection)
    if (!request) return
    let reply: unknown
    try {
      reply = await request<unknown>('_codebuddy.ai/getUserInfo', {})
    } catch (error) {
      // 旧版本 CodeBuddy 未实现 `_codebuddy.ai/getUserInfo` 时静默忽略。
      if (this.isMethodNotFoundError(error)) return
      throw error
    }
    const account = parseCodebuddyUserInfo(reply)
    if (account) {
      const id = await readCodebuddyAccountId({
        env: this.deps.env.agentEnv(slot.id),
        home: this.deps.homeDir ?? os.homedir(),
        platform: this.deps.platform,
        now: Date.now(),
      })
      if (id) account.id = id
      // `_codebuddy.ai/getUserInfo` reads cached local session metadata without validating the
      // cloud token; while 401 credential expiry is active, never flip back to `'signed-in'`.
      if (slot.credentialExpired) return
      slot.authenticatedRun = slot.launched
      this.setAccount(slot, account)
      if (slot.signIn !== 'signed-in') this.signedIn(slot.id)
    } else if (!slot.apiKey && slot.account?.kind === 'account') {
      if (slot.credentialExpired) {
        slot.account = null
        this.emit(slot)
        return
      }
      // Previously signed in via subscription with no API key, and getUserInfo is now empty.
      this.signedOut(slot)
    }
  }

  /** Reads Grok's sign-in from `x.ai/auth/info` and applies it to `slot`. */
  private async readGrokSignIn(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    reload: boolean,
  ): Promise<GrokSignIn | null> {
    const signIn = await this.queryGrokSignIn(slot, connection, reload)
    if (signIn?.account) {
      if (signIn.account.kind === 'api_key') {
        slot.limits.clear()
        slot.balances = []
      }
      const enriched = await this.enrichGrokAccount(slot, init, signIn.account)
      this.setAccount(slot, enriched)
    } else if (signIn) {
      this.signedOut(slot)
    }
    return signIn
  }

  /** 结合 `initialize.authMethods` 与已知套餐名补全 Grok 账号展示信息。 */
  private grokAccountFor(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
  ): AgentAccount {
    if (account.kind !== 'account') return account
    const provider = grokSignInProvider(init.authMethods)
    const previousLabel = slot.account?.kind === 'account' ? slot.account.label : null
    return formatGrokAccount(account, {
      provider,
      tier: tier && !throughGateway(slot) ? tier : null,
      previousLabel: throughGateway(slot) ? null : previousLabel,
    })
  }

  /**
   * 当 `_x.ai/auth/info` 返回已登录但缺少真实邮箱（如 Sign in with Cursor）时，
   * 回退调用带缓存与超时保护的 `grok whoami` / `grok about` 补全邮箱与套餐等级。
   */
  private async enrichGrokAccount(
    slot: Slot,
    init: AgentInit,
    account: AgentAccount,
    tier?: string | null,
    options: { force?: boolean } = {},
  ): Promise<AgentAccount> {
    if (account.kind !== 'account' || account.email || throughGateway(slot)) {
      return this.grokAccountFor(slot, init, account, tier)
    }
    const identity = await this.readGrokCliIdentity(slot, options)
    const email = identity?.email ?? account.email
    const mergedTier = tier ?? identity?.tier ?? null
    return this.grokAccountFor(slot, init, { ...account, email }, mergedTier)
  }

  /** 解析当前 Grok CLI 去掉 ACP 启动参数后的命令、基础参数与环境变量。 */
  private grokCliBase(slot: Slot): {
    command: string
    baseArgs: string[]
    env: Record<string, string | undefined>
  } {
    const display = this.display(slot)
    const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
    const baseArgs =
      launched.length > 0 &&
      display.args.length >= launched.length &&
      launched.every(
        (arg, index) => display.args[display.args.length - launched.length + index] === arg,
      )
        ? display.args.slice(0, display.args.length - launched.length)
        : display.args
    const env = { ...this.deps.env.agentEnv(slot.id), ...display.env }
    return { command: display.command, baseArgs, env }
  }

  /**
   * 带缓存、在途去重与超时保护地调用 `grok whoami`（缺邮箱或套餐时回退 `grok about`），
   * 用于在 `_x.ai/auth/info` 缺少邮箱时补全真实邮箱与订阅等级。
   */
  private async readGrokCliIdentity(
    slot: Slot,
    options: { force?: boolean } = {},
  ): Promise<GrokCliIdentity | null> {
    const CACHE_TTL_MS = 5 * 60_000
    const RETRY_TTL_MS = 60_000
    const RECENT_DEBOUNCE_MS = 5_000
    const TIMEOUT_MS = 8_000

    const cached = slot.grokIdentityCache
    if (cached) {
      const age = Date.now() - cached.at
      if (options.force) {
        if (age < RECENT_DEBOUNCE_MS) return cached.identity
      } else if (age < (cached.failed ? RETRY_TTL_MS : CACHE_TTL_MS)) {
        return cached.identity
      }
    }
    if (slot.grokIdentityRun) return slot.grokIdentityRun

    const run = (async (): Promise<GrokCliIdentity | null> => {
      const { command, baseArgs, env } = this.grokCliBase(slot)
      const exec = this.deps.runProgram ?? runProgram
      const runSubcommand = async (
        subcommand: 'whoami' | 'about',
      ): Promise<GrokCliIdentity | null> => {
        try {
          const result = await exec({
            program: command,
            args: [...baseArgs, subcommand],
            cwd: os.homedir(),
            env,
            platform: this.deps.platform,
            timeoutMs: TIMEOUT_MS,
          })
          return parseGrokCliIdentity({
            code: result.code,
            stdout: result.stdout,
            stderr: result.output.toString(),
          })
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: grok ${subcommand} failed: ${(error as Error).message}`,
          )
          return null
        }
      }

      const whoami = await runSubcommand('whoami')
      if (whoami?.email && whoami.tier) {
        slot.grokIdentityCache = { at: Date.now(), identity: whoami, failed: false }
        return whoami
      }

      const about = await runSubcommand('about')
      const mergedEmail = whoami?.email ?? about?.email ?? null
      const mergedTier = whoami?.tier ?? about?.tier ?? null
      const identity = mergedEmail || mergedTier ? { email: mergedEmail, tier: mergedTier } : null
      slot.grokIdentityCache = {
        at: Date.now(),
        identity,
        failed: !identity?.email,
      }
      return identity
    })().finally(() => {
      if (slot.grokIdentityRun === run) slot.grokIdentityRun = null
    })

    slot.grokIdentityRun = run
    return run
  }

  /** 判断 ACP RPC 错误是否为 JSON-RPC Method not found（-32601）。 */
  private isMethodNotFoundError(error: unknown): boolean {
    if (!(error instanceof AgentRequestError)) return false
    return error.code === -32601 || /\bmethod not found\b/i.test(error.message)
  }

  /**
   * 当新版 Grok（如 2.0 / 1.0.104 Cursor 统一构建）移除 `_x.ai/billing` 时，回退调用
   * `grok usage --json`（并在必要时再试纯文本 `grok usage`）读取套餐与用量。
   */
  private async readGrokCliUsage(slot: Slot, now: number): Promise<GrokCliUsageResult> {
    const { command, baseArgs, env } = this.grokCliBase(slot)
    const exec = this.deps.runProgram ?? runProgram
    const runUsage = async (extraArgs: string[]): Promise<ProgramRun | null> => {
      try {
        return await exec({
          program: command,
          args: [...baseArgs, 'usage', ...extraArgs],
          cwd: os.homedir(),
          env,
          platform: this.deps.platform,
          timeoutMs: 15_000,
        })
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: grok usage ${extraArgs.join(' ')} failed: ${(error as Error).message}`,
        )
        return null
      }
    }

    const toUsageInput = (run: ProgramRun) => ({
      code: run.code,
      stdout: run.stdout,
      stderr: run.output.toString(),
    })

    const jsonRun = await runUsage(['--json'])
    if (jsonRun) {
      const input = toUsageInput(jsonRun)
      const parsed = parseGrokCliUsage(input, now)
      if (parsed.kind !== 'unavailable') return parsed
      // 若命令明确说明当前路由/后台不支持 `grok usage`，无需重复再跑一次纯文本命令。
      if (
        /can't show your plan's usage|can't report usage yet/i.test(
          `${input.stdout}\n${input.stderr}`,
        )
      ) {
        return parsed
      }
    }
    const plainRun = await runUsage([])
    return plainRun ? parseGrokCliUsage(toUsageInput(plainRun), now) : { kind: 'unavailable' }
  }

  /** Grok's plan from `x.ai/billing`, with CLI `grok usage` fallback when billing RPC is absent. */
  private async readGrokLimits(slot: Slot, runtime: AgentRuntime, force: boolean): Promise<void> {
    const { connection, init } = runtime
    if (!connection.request || !versionAtLeast(runningVersion(slot), GROK_READS_VERSION)) return
    const signIn = await this.queryGrokSignIn(slot, connection, force)
    if (signIn?.state === 'unauthenticated') {
      this.signedOut(slot)
      return
    }
    // API key sign-ins have no subscription plan, and Grok rejects `_x.ai/billing` with
    // auth_required (-32000) for them; calling it would falsely sign the agent out.
    if (signIn?.account?.kind === 'api_key' || (!signIn && slot.account?.kind === 'api_key')) {
      const hadUsage = slot.limits.size > 0 || slot.balances.length > 0
      slot.limits.clear()
      slot.balances = []
      slot.limitsReadAt = Date.now()
      this.clearLimitsError(slot)
      if (signIn?.account) this.setAccount(slot, signIn.account)
      else if (hadUsage) this.emit(slot)
      if (slot.signIn !== 'signed-in') this.signedIn(slot.id)
      return
    }
    const now = Date.now()
    let usage: VendorUsage | null
    try {
      const reply = await connection.request<unknown>('_x.ai/billing', {})
      usage = parseGrokBilling(reply, now)
      if (!usage) {
        if (signIn?.account) {
          this.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        if (signIn && slot.signIn !== 'signed-in') this.signedIn(slot.id)
        throw this.limitsError(slot, new Error(t('agent.unknownUsageReply')))
      }
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        this.signedOut(slot)
        return
      }
      if (this.isMethodNotFoundError(error)) {
        const cli = await this.readGrokCliUsage(slot, now)
        if (cli.kind === 'unauthenticated') {
          this.signedOut(slot)
          return
        }
        if (cli.kind === 'usage') {
          usage = cli.usage
        } else {
          // 团队托管或当前版本无用量接口：保留已确认的登录态与身份，仅在套餐限额区显示友好说明，不再向账号栏抛错。
          if (signIn?.account) {
            this.setAccount(
              slot,
              await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
            )
          }
          if (cli.kind === 'team_managed') {
            slot.limits.clear()
            slot.balances = []
          }
          slot.limitsReadAt = now
          slot.limitsUnsupported = true
          this.limitsReadEnded(
            slot,
            t(
              cli.kind === 'team_managed'
                ? 'agent.grokTeamManagedUsage'
                : 'agent.grokUsageUnavailable',
            ),
          )
          if (signIn && slot.signIn !== 'signed-in') this.signedIn(slot.id)
          return
        }
      } else {
        if (signIn?.account) {
          this.setAccount(
            slot,
            await this.enrichGrokAccount(slot, init, signIn.account, null, { force }),
          )
        }
        throw error
      }
    }
    const baseAccount = signIn?.account ?? (slot.account?.kind === 'account' ? slot.account : null)
    const account = baseAccount
      ? await this.enrichGrokAccount(slot, init, baseAccount, usage.tier, { force })
      : null
    if (account) this.setAccount(slot, account)
    const applied =
      account?.kind === 'account'
        ? { ...usage, ...(account.label ? { tier: account.label } : {}), account }
        : usage
    this.applyVendorUsage(slot, applied, now)
    if (slot.signIn !== 'signed-in') this.signedIn(slot.id)
  }

  /** The agent says it is signed out: its account and the plan it read are gone. */
  private signedOut(slot: Slot, options?: { localOnly?: boolean; error?: unknown }): void {
    this.guardAuthFlip(
      slot,
      () => {
        const before = accountSnapshot(slot)
        slot.signIn = 'required'
        slot.credentialExpired = false
        slot.account = null
        slot.claudeTokenIdentityAuthoritative = false
        slot.claudeAuthStatusOAuthToken = false
        slot.grokIdentityCache = null
        slot.limits.clear()
        this.resetCursorExtraUsage(slot)
        this.clearAntigravityLimitsDeferred(slot)
        slot.agyOptionsAllowShrink = false
        slot.agyStaleCatalogProbedSignature = null
        slot.balances = []
        slot.resets = null
        slot.resetsError = null
        this.emit(slot)
        if (accountIdentityChanged(before, accountSnapshot(slot))) {
          void this.hooks.accountChanged(slot.id)
        }
      },
      options,
    )
  }

  private applyVendorUsage(
    slot: Slot,
    usage: VendorUsage,
    now: number,
    options?: { skipOptionsRefresh?: boolean; dropLimits?: boolean },
  ): void {
    if (this.isOfficialDisabled(slot.id)) return
    const wasRequired = slot.signIn === 'required'
    const beforeAccount = slot.account
    const beforeLimits = [...slot.limits.values()]
    // Keep previously valid balances when a read returns empty limits and empty balances.
    if (options?.dropLimits || usage.balances.length > 0 || usage.limits.length > 0) {
      slot.balances = usage.balances
    }
    if (usage.limits.length > 0 || usage.balances.length > 0) {
      slot.agyLimitsReason = null
    }
    const gateway = throughGateway(slot)
    // Another account's sign-in: the name and email known are those of the one before.
    if (usage.accountId && slot.account?.id && slot.account.id !== usage.accountId) {
      slot.account = null
    }
    if (usage.account && !gateway) {
      slot.account = {
        ...usage.account,
        email: usage.account.email ?? (slot.def.id === 'antigravity' ? slot.agyEmail : null),
      }
    } else if (usage.tier && !gateway) {
      slot.account =
        slot.account && slot.account.kind !== 'none'
          ? { ...slot.account, label: usage.tier, email: slot.account.email ?? slot.agyEmail }
          : { kind: 'account', label: usage.tier, email: slot.agyEmail }
    } else if (slot.account?.kind === 'none') {
      slot.account = null
    }
    if (slot.def.id === 'antigravity' && !gateway && !slot.account && slot.agyEmail) {
      slot.account = { kind: 'account', label: '', email: slot.agyEmail }
    }
    if (usage.accountId && !gateway && (!slot.account || slot.account.kind === 'account')) {
      slot.account = {
        ...(slot.account ?? { kind: 'account', label: '', email: null }),
        id: usage.accountId,
      }
    }
    // 成功读到厂商配额即证明当前凭据有效，需同步翻转登录态避免卡在「需要登录」。
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    slot.limitsReadAt = now
    this.clearAntigravityLimitsDeferred(slot)
    this.clearLimitsError(slot)
    const dropLimits =
      options?.dropLimits === true ||
      gateway ||
      (usage.account?.kind === 'api_key' && usage.limits.length === 0)
    // Qoder usage snapshots authoritatively report resource-pack extraUsage coverage each read,
    // so do not carry forward stale extraUsage flags from an earlier snapshot once packs run out.
    const nextLimits = dropLimits
      ? []
      : (slot.def.id === 'qoder' || slot.def.id === 'qoder-cn') && usage.limits.length > 0
        ? usage.limits
        : mergeReadLimits([...slot.limits.values()], usage.limits, now)
    slot.limits = new Map(nextLimits.map((item) => [item.window, item]))
    if (slot.def.id === 'cursor') this.syncCursorExtraUsage(slot, usage, now)
    this.emit(slot)
    if (wasRequired) this.hooks.signedIn(slot.id)
    if (!options?.skipOptionsRefresh) {
      const modelsChangedByAccount = accountModelsMayHaveChanged(slot, beforeAccount, slot.account)
      if (slot.def.id === 'antigravity') {
        const afterLimits = [...slot.limits.values()]
        const quotaChanged = antigravityQuotaGroupsChanged(beforeLimits, afterLimits)
        const quotaShrank = antigravityQuotaGroupsShrank(beforeLimits, afterLimits)
        const catalogStale = this.shouldAutoReprobeStaleAntigravityCatalog(slot)
        if (modelsChangedByAccount || quotaChanged || catalogStale) {
          if (catalogStale) {
            slot.agyStaleCatalogProbedSignature = antigravityQuotaSignature(afterLimits)
          }
          if (quotaShrank) slot.agyOptionsAllowShrink = true
          if (slot.runtime || slot.starting) {
            this.scheduleOptionsRefresh(slot)
          } else if (quotaChanged || catalogStale) {
            void this.probeAntigravityPlan(slot, {
              allowShrink: quotaShrank,
              limitsSnapshot: afterLimits,
              limitsAuthoritative: true,
            })
          }
        }
      } else if (slot.def.id === 'devin') {
        const missingModels =
          !this.hooks.optionsKnown(slot.id) ||
          this.hooks.optionsMeta?.(slot.id)?.hasModelOption === false
        if (wasRequired || modelsChangedByAccount || missingModels) {
          slot.genericOptionsProbedAt = 0
          slot.genericOptionsProbedFingerprint = null
          if (slot.runtime || slot.starting) {
            this.scheduleOptionsRefresh(slot)
          } else if (
            !this.stopped &&
            !this.isDisabled(slot.id) &&
            !slot.optionsRun &&
            !slot.firstOptionsRun
          ) {
            void this.readOptions(slot.id)
          }
        }
      } else if (modelsChangedByAccount) {
        this.scheduleOptionsRefresh(slot)
      }
    }
  }

  /**
   * Runs the agent's report in a hidden session; null when the agent cannot run one. A report
   * Kettu cannot read is a failed read, whose error never quotes the agent's reply.
   */
  private async reportLimits(
    slot: Slot,
    runtime: AgentRuntime,
    report: LimitsReport,
  ): Promise<{ usage: VendorUsage; now: number } | null> {
    const dir = this.deps.reportsDir
    await mkdir(dir, { recursive: true })
    const log = (message: string): void => this.deps.diagnostics.log('warn', message)
    let messages: string[]
    try {
      messages = await runReport(
        runtime,
        async () => {
          const setup = await runtime.connection.newSession(dir, { hidden: 'limits' })
          const degradedAgy =
            slot.def.id === 'antigravity' &&
            (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
              runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
          // Only while none are known: the empty folder's defaults never replace a session's.
          if (!this.hooks.optionsKnown(slot.id) && !degradedAgy) {
            this.hooks.optionsSeen(slot.id, setup.config, dir, setup.modelLevels, setup.modelSpeeds)
          }
          return setup.sessionId
        },
        report,
        log,
      )
    } catch (error) {
      throw this.limitsError(slot, error)
    }
    const now = Date.now()
    slot.limitsReadAt = now
    const usage = messages
      .map((text) => report.parse(text, now))
      .findLast((parsed) => parsed !== null)
    if (usage) return { usage, now }
    // No hidden session ran the report, which `runReport` logged.
    if (!runtime.connection.hiddenSessions) return null
    log(`${slot.name}: ${report.command} gave no report Kettu can read`)
    throw new HostError(
      'agent_error',
      t('agent.unreadableLimits', { agent: slot.name, command: report.command }),
    )
  }

  private limitsError(slot: Slot, error: unknown): HostError {
    if (error instanceof AgentRequestError && error.kind === 'auth_required') {
      if (isTransientOrProxyNetworkError(error) || this.isProxyUnreachable(slot.id)) {
        slot.proxySuppressedAuth = true
        this.noteNetworkError(slot.id, error)
        return new HostError('agent_error', error.message, error.data)
      }
      this.authRequired(slot.id, { error })
    } else {
      this.noteNetworkError(slot.id, error)
    }
    return agentError(error)
  }

  private flushPendingAntigravityOptions(slot: Slot): void {
    if (this.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(this.antigravityHome(slot).home, this.deps.platform)
    for (const candidate of this.slots.values()) {
      if (candidate.def.id !== 'antigravity' || !candidate.agyOptionsRefreshPending) continue
      if (pathKey(this.antigravityHome(candidate).home, this.deps.platform) !== targetHome) continue
      if (this.antigravityBusy(candidate)) continue
      candidate.agyOptionsRefreshPending = false
      this.scheduleOptionsRefresh(candidate)
    }
  }

  /**
   * Schedules a background options re-read after a meaningful account or subscription-plan change
   * on a signed-in running agent. Coalesces concurrent requests so an in-flight read runs one
   * fresh follow-up instead of looping or dropping the newer plan's model list.
   */
  private scheduleOptionsRefresh(slot: Slot): void {
    if (this.stopped || !this.has(slot.id) || this.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (slot.def.id === 'antigravity' && this.antigravityBusy(slot)) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!slot.runtime) {
      if (slot.starting) slot.optionsRefreshPending = true
      return
    }
    if (!slot.runtime.connection.unpromptedSessions) return
    if (slot.optionsRun) {
      slot.optionsRefreshPending = true
      return
    }
    void this.readOptions(slot.id)
  }

  /**
   * Reads a running agent's config options for the agent menu again, from `session/new` in a
   * hidden session in `folder`, or in the hidden folder, that is removed at once. An agent that is
   * not running is not started for it, and only one whose hidden sessions can be removed without
   * a trace is read. Never rejects: a failure, or no answer within `optionsMs`, is logged.
   */
  readOptions(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.slot(agentId)
    slot.optionsRun ??= this.openForOptions(slot, folder)
      .then(() => {})
      .finally(() => {
        slot.optionsRun = null
        if (slot.optionsRefreshPending) {
          slot.optionsRefreshPending = false
          this.scheduleOptionsRefresh(slot)
        }
      })
    return slot.optionsRun
  }

  /**
   * The config options a hidden session in `folder` reports now, starting the agent when it is
   * not running. Null when it reads none unprompted, must sign in, answered nothing in time or
   * failed; a failure is logged.
   */
  async readConfig(agentId: AgentId, folder: string): Promise<ConfigOption[] | null> {
    if (!this.has(agentId) || this.isDisabled(agentId)) return null
    const slot = this.slots.get(agentId)
    if (!slot) return null
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    return this.openForOptions(slot, folder, true)
  }

  private async openForOptions(
    slot: Slot,
    folder: string | undefined,
    start = false,
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    await this.afterOpenings(slot)
    // A limits report running meanwhile reads them too.
    await slot.limitsRun?.catch(() => {})
    if (slot.signIn === 'required') return null
    if (slot.def.id === 'antigravity' && this.antigravityBusy(slot)) {
      // Spawning a temporary hidden `agy acp` process in the shared `appDataDir` while active
      // turns or subagents are running triggers startup SQLite recovery on
      // `conversation_summaries.db`. Defer until the Antigravity home becomes idle.
      slot.agyOptionsRefreshPending = true
      return null
    }
    const prevState = slot.state
    const prevDetail = slot.detail
    const prevFailures = [...slot.failures]
    const wasRunning = Boolean(slot.runtime)
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    let shouldStart = start
    let autoStartedForConfig = false
    try {
      if (slot.def.id === 'opencode') {
        openCodeCheck = await this.inspectOpenCodeConfig(slot, folder)
        if (openCodeCheck.stale) {
          await this.reconcileOpenCodeRuntime(slot, folder, openCodeCheck)
          if (!slot.runtime && (await this.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'codex') {
        codexCheck = await this.inspectCodexConfig(slot)
        if (codexCheck.stale) {
          await this.reconcileCodexRuntime(slot, codexCheck)
          if (!slot.runtime && (await this.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (slot.def.id === 'claude-code') {
        claudeCheck = await this.inspectClaudeConfig(slot, folder)
        if (claudeCheck.stale) {
          await this.reconcileClaudeRuntime(slot, claudeCheck)
          const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
          if (slot.runtime && busyCount > 0 && !start) {
            // 存在忙碌会话时延迟后台刷新，避免在回合执行中抢占资源或干扰正在运行的会话。
            slot.claudeRefreshPending = true
            slot.claudeProbedFingerprint = claudeCheck.probeKey
            return null
          }
          if (!slot.runtime && (await this.canStartOpenCodeForRefresh(slot))) {
            shouldStart = true
            autoStartedForConfig = !start
          }
        }
      } else if (this.usesGenericOptionsFreshness(slot)) {
        genericCheck = await this.inspectGenericOptions(slot)
        if (genericCheck.stale && !slot.runtime && (await this.canStartOpenCodeForRefresh(slot))) {
          shouldStart = true
          autoStartedForConfig = !start
        }
      }
      if (slot.def.id === 'cursor') {
        if (this.hooks.optionsKnown(agentId)) return null
        if (slot.h.detection === null) await this.detectAll()
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) {
          if (!shouldStart) return null
          await this.ensureReady(agentId)
          if (this.hooks.optionsKnown(agentId) || (slot.signIn as string) === 'required')
            return null
        }
        return await this.readCursorCliModels(slot, log, { strict: false })
      }
      if (slot.def.id === 'hermes') {
        const stale = await this.hasStaleHermesConfig(slot)
        if (!start && this.hooks.optionsKnown(agentId) && !stale) return null
        return await this.readHermesConfigModels(slot, log)
      }
      if (slot.def.id === 'zcode') {
        if (slot.h.detection === null) await this.detectAll()
        if ((slot.signIn as string) === 'required') return null
        const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
        if (!hasSpec && !slot.runtime) return null
        const check = await this.inspectZCodeConfig(slot)
        if (!start && this.hooks.optionsKnown(agentId) && !check.stale) return null
        return await this.readZCodeConfigOptions(slot)
      }
      const runtime = shouldStart ? await this.ensureReady(agentId) : this.runtime(agentId)
      if (!runtime?.connection.unpromptedSessions) {
        if (runtime && genericCheck) {
          const current = await this.computeGenericOptionsFingerprint(slot)
          slot.genericOptionsUnsupportedFingerprint =
            current.fingerprint ?? genericCheck.fingerprint
        }
        return null
      }
      const config = await this.readInHiddenSession(slot, runtime, log, folder, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
      if (slot.def.id === 'opencode' && config && config.length > 0) {
        this.recordOpenCodeOptionsObserved(slot, folder, openCodeCheck)
      } else if (slot.def.id === 'codex' && config && config.length > 0) {
        this.recordCodexOptionsObserved(slot, codexCheck)
      } else if (slot.def.id === 'claude-code' && config && config.length > 0) {
        this.recordClaudeOptionsObserved(slot, folder, claudeCheck)
      } else if (this.usesGenericOptionsFreshness(slot)) {
        if (config && config.length > 0) {
          const healthyModels =
            hasModelOption(config) &&
            !(
              slot.def.id === 'antigravity' &&
              antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
              validAgyModelChoices(config).length <= 1
            )
          await this.recordGenericOptionsObserved(slot, genericCheck, healthyModels)
        } else if (genericCheck?.stale) {
          slot.genericOptionsProbedAt = Date.now()
          slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
        }
      }
      return config
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (await this.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          return null
        }
        this.authRequired(agentId, { error })
        return null
      }
      this.noteNetworkError(agentId, error)
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      // A background config-change refresh (e.g. mid-edit invalid JSON) must not wedge the slot
      // in `failed` and block subsequent refreshes once the user saves valid config.
      if (
        autoStartedForConfig &&
        !slot.runtime &&
        prevState !== 'failed' &&
        slot.state === 'failed'
      ) {
        slot.failures = prevFailures
        slot.state = slot.h.detection?.state ?? 'available'
        slot.detail = prevDetail
        this.emit(slot)
      }
      log(`could not read its options: ${agentError(error).message}`)
      return null
    } finally {
      if (
        autoStartedForConfig &&
        !wasRunning &&
        slot.runtime &&
        this.hooks.liveSessions(agentId) === 0
      ) {
        this.sessionsChanged(agentId)
      }
    }
  }

  /**
   * Reads the config options of an agent none are cached for, for the agent menu while New
   * session has no folder or for a newly opened agent settings page: starts the agent if it is not
   * running, installing what its first start needs, then reads them as readOptions does in the
   * hidden folder. Unlike readOptions it rejects with the reason, which the menu shows. Concurrent
   * callers share a single in-flight probe. An agent that must sign in first, or whose hidden
   * sessions would leave a trace, is not read.
   */
  readFirstOptions(agentId: AgentId): Promise<void> {
    if (this.isDisabled(agentId)) return Promise.resolve()
    const slot = this.slot(agentId)
    slot.firstOptionsRun ??= this.runReadFirstOptions(slot).finally(() => {
      slot.firstOptionsRun = null
    })
    return slot.firstOptionsRun
  }

  private async runReadFirstOptions(slot: Slot): Promise<void> {
    const agentId = slot.id
    const wasKnown = this.hooks.optionsKnown(agentId)
    if (slot.def.id === 'cursor') {
      if (slot.h.detection === null) await this.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (this.hooks.optionsKnown(agentId) || slot.signIn === 'required') return
      const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
      if (!hasSpec && !slot.runtime) {
        await this.ensureReady(agentId)
        if (this.hooks.optionsKnown(agentId) || (slot.signIn as string) === 'required') return
      }
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await this.readCursorCliModels(slot, log, { strict: true })
      return
    }
    if (slot.def.id === 'hermes') {
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const stale = await this.hasStaleHermesConfig(slot)
      if (this.hooks.optionsKnown(agentId) && !stale) return
      const log = (message: string): void =>
        this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
      await this.readHermesConfigModels(slot, log)
      return
    }
    if (slot.def.id === 'zcode') {
      if (slot.h.detection === null) await this.detectAll()
      await this.afterOpenings(slot)
      await slot.limitsRun?.catch(() => {})
      await slot.optionsRun?.catch(() => {})
      if (slot.signIn === 'required') return
      const check = await this.inspectZCodeConfig(slot)
      if (this.hooks.optionsKnown(agentId) && !check.stale) return
      const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
      if (!hasSpec && !slot.runtime) {
        await this.ensureReady(agentId)
        if ((slot.signIn as string) === 'required') return
        const afterReady = await this.inspectZCodeConfig(slot)
        if (this.hooks.optionsKnown(agentId) && !afterReady.stale) return
      }
      await this.readZCodeConfigOptions(slot)
      return
    }
    let openCodeCheck: OpenCodeConfigCheck | null = null
    let codexCheck: CodexConfigCheck | null = null
    let claudeCheck: ClaudeConfigCheck | null = null
    let genericCheck: GenericOptionsCheck | null = null
    if (slot.def.id === 'opencode') {
      openCodeCheck = await this.inspectOpenCodeConfig(slot, undefined)
      if (openCodeCheck.stale) {
        await this.reconcileOpenCodeRuntime(slot, undefined, openCodeCheck)
      }
    } else if (slot.def.id === 'codex') {
      codexCheck = await this.inspectCodexConfig(slot)
      if (codexCheck.stale) {
        await this.reconcileCodexRuntime(slot, codexCheck)
      }
    } else if (slot.def.id === 'claude-code') {
      claudeCheck = await this.inspectClaudeConfig(slot, undefined)
      if (claudeCheck.stale) {
        await this.reconcileClaudeRuntime(slot, claudeCheck)
      }
    } else if (this.usesGenericOptionsFreshness(slot)) {
      genericCheck = await this.inspectGenericOptions(slot)
    }
    const runtime = await this.ensureReady(agentId)
    await this.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (genericCheck?.stale && this.hooks.optionsKnown(agentId)) {
      genericCheck = await this.inspectGenericOptions(slot)
    }
    if (
      !wasKnown &&
      this.hooks.optionsKnown(agentId) &&
      !openCodeCheck?.stale &&
      !codexCheck?.stale &&
      !claudeCheck?.stale &&
      !genericCheck?.stale
    ) {
      return
    }
    if (slot.signIn === 'required') return
    if (
      slot.def.id === 'antigravity' &&
      this.antigravityBusy(slot) &&
      this.hooks.optionsKnown(agentId)
    ) {
      slot.agyOptionsRefreshPending = true
      return
    }
    if (!runtime.connection.unpromptedSessions) {
      if (genericCheck) {
        const current = await this.computeGenericOptionsFingerprint(slot)
        slot.genericOptionsUnsupportedFingerprint = current.fingerprint ?? genericCheck.fingerprint
      }
      return
    }
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    let read: ConfigOption[] | null
    try {
      read = await this.readInHiddenSession(slot, runtime, log, undefined, {
        retryDegradedAgy: slot.def.id === 'antigravity',
        externalConfigChanged: Boolean(codexCheck?.stale),
      })
    } catch (error) {
      if (error instanceof AgentRequestError && error.kind === 'auth_required') {
        if (await this.checkProxyUnreachable(agentId, error)) {
          slot.proxySuppressedAuth = true
          throw new HostError('agent_error', agentError(error).message)
        }
        this.authRequired(agentId, { error })
        return
      }
      this.noteNetworkError(agentId, error)
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      throw agentError(error)
    }
    if (!read) {
      if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
      throw new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(this.timings.optionsMs / 1000),
        }),
      )
    }
    if (slot.def.id === 'opencode' && read.length > 0) {
      this.recordOpenCodeOptionsObserved(slot, undefined, openCodeCheck)
    } else if (slot.def.id === 'codex' && read.length > 0) {
      this.recordCodexOptionsObserved(slot, codexCheck)
    } else if (slot.def.id === 'claude-code' && read.length > 0) {
      this.recordClaudeOptionsObserved(slot, undefined, claudeCheck)
    } else if (this.usesGenericOptionsFreshness(slot)) {
      if (read.length > 0) {
        const healthyModels =
          hasModelOption(read) &&
          !(
            slot.def.id === 'antigravity' &&
            antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
            validAgyModelChoices(read).length <= 1
          )
        await this.recordGenericOptionsObserved(slot, genericCheck, healthyModels)
      } else if (genericCheck?.stale) {
        slot.genericOptionsProbedAt = Date.now()
        slot.genericOptionsProbedFingerprint = genericCheck.fingerprint
      }
    }
  }

  /**
   * `session/new` in the folder, bounded by `optionsMs`, then the session's removal. The options
   * it answered with, or null when no answer came in time.
   */
  private async readInHiddenSession(
    slot: Slot,
    runtime: AgentRuntime,
    log: (message: string) => void,
    folder: string | undefined,
    options?: {
      allowAgyShrink?: boolean
      retryDegradedAgy?: boolean
      externalConfigChanged?: boolean
      limitsSnapshot?: readonly PlanLimit[]
      limitsAuthoritative?: boolean
    },
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const isAgy = slot.def.id === 'antigravity'
    const remove = (sessionId: string): Promise<void> =>
      runtime.connection.removeHidden(sessionId, (message) =>
        log(`could not remove the session its options were read in: ${message}`),
      )
    const dir = folder ?? this.deps.reportsDir
    if (!folder) await mkdir(dir, { recursive: true })

    const limitsBefore = options?.limitsSnapshot ?? [...slot.limits.values()]
    const limitsAuthoritative = options?.limitsAuthoritative === true
    const cachedConfig = isAgy ? (this.hooks.optionsMeta?.(agentId)?.config ?? []) : []
    const beforePlan =
      isAgy && slot.account?.kind === 'account'
        ? { label: slot.account.label, tier: slot.account.tier ?? null }
        : null
    const beforeEmail =
      isAgy && slot.account?.kind === 'account'
        ? (slot.account.email ?? slot.agyEmail)
        : slot.agyEmail
    const epochBefore = slot.agyStateEpoch
    const maxAttempts =
      isAgy && options?.retryDegradedAgy === true && runtime.init.capabilities.closeSession ? 2 : 1

    if (isAgy) slot.agyProbingOptions = true
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const opening = runtime.connection.newSession(dir, { hidden: 'options' })
        let timer: ReturnType<typeof setTimeout> | null = null
        const setup = await Promise.race([
          opening,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), this.timings.optionsMs)
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (!setup) {
          log(`gave no options within ${this.timings.optionsMs / 1000} s`)
          // A late answer still opened a session, which goes like any other.
          void opening.then(
            (late) => remove(late.sessionId),
            () => {},
          )
          return null
        }

        const emptyAgyConfig =
          isAgy &&
          (hasEmptyAgyModelTable(setup.config, { requireModelOption: true }) ||
            runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
        const afterPlan =
          isAgy && slot.account?.kind === 'account'
            ? { label: slot.account.label, tier: slot.account.tier ?? null }
            : null
        const planTierChanged =
          isAgy &&
          beforePlan !== null &&
          afterPlan !== null &&
          beforePlan.label !== '' &&
          afterPlan.label !== '' &&
          beforePlan.label !== afterPlan.label
        const effectiveLimits =
          slot.limits.size > 0
            ? [...slot.limits.values()]
            : limitsAuthoritative || !planTierChanged
              ? limitsBefore
              : []
        const limitsExpectMultiple =
          isAgy &&
          (limitsAuthoritative || !planTierChanged) &&
          antigravityLimitsExpectMultipleModels(effectiveLimits)
        const allowShrink =
          isAgy &&
          (options?.allowAgyShrink === true ||
            slot.agyOptionsAllowShrink ||
            (planTierChanged && !limitsExpectMultiple))
        const contradictsLimits =
          isAgy &&
          !emptyAgyConfig &&
          limitsExpectMultiple &&
          validAgyModelChoices(setup.config).length <= 1
        const suspiciousShrink =
          isAgy &&
          !emptyAgyConfig &&
          !allowShrink &&
          isSuspiciousAgyModelShrink(cachedConfig, setup.config)
        const willRetry =
          (emptyAgyConfig || contradictsLimits || suspiciousShrink) &&
          attempt + 1 < maxAttempts &&
          !this.stopped &&
          !runtime.connection.isClosed &&
          !this.antigravityBusy(slot)

        const emptyDevinModels = slot.def.id === 'devin' && !hasModelOption(setup.config)

        try {
          if (willRetry) {
            log(
              emptyAgyConfig
                ? 'hidden session returned an empty or missing model table; retrying once'
                : 'hidden session returned a degraded single-model list; retrying once',
            )
          } else if (emptyAgyConfig) {
            log('hidden session returned an empty or missing model table; keeping cached options')
          } else if (suspiciousShrink) {
            log('hidden session returned a degraded single-model subset; keeping cached options')
          } else if (emptyDevinModels) {
            log('hidden session returned no selectable models; keeping cached options')
          } else {
            slot.agyOptionsRefreshPending = false
            slot.agyOptionsAllowShrink = false
            if (isAgy && !contradictsLimits) {
              slot.agyStaleCatalogProbedSignature = null
            }
            if (setup.config.length > 0) {
              const seenOptions =
                allowShrink || options?.externalConfigChanged
                  ? {
                      ...(allowShrink ? { allowAgyShrink: true } : {}),
                      ...(options?.externalConfigChanged ? { externalConfigChanged: true } : {}),
                    }
                  : undefined
              this.hooks.optionsSeen(
                agentId,
                setup.config,
                dir,
                setup.modelLevels,
                setup.modelSpeeds,
                seenOptions,
              )
            }
          }
          if (!willRetry && !emptyDevinModels) this.signedIn(agentId)
        } finally {
          const removing = remove(setup.sessionId)
          slot.optionsRemoval = removing
          try {
            await removing
          } finally {
            slot.optionsRemoval = null
          }
        }

        if (willRetry) continue

        if (isAgy && slot.agyStateEpoch !== epochBefore && slot.signIn !== 'required') {
          await this.syncAntigravityIdentity(slot)
          if (
            slot.limits.size === 0 &&
            !slot.limitsRun &&
            limitsBefore.length > 0 &&
            beforeEmail !== null &&
            slot.agyEmail === beforeEmail &&
            !throughGateway(slot) &&
            !this.isOfficialDisabled(slot.id)
          ) {
            slot.limits = new Map(limitsBefore.map((item) => [item.window, item]))
            this.emit(slot)
          }
        }

        if (emptyAgyConfig) {
          if (!runtime.init.capabilities.closeSession) {
            await this.recycleUnhealthy(agentId, 'empty model table on hidden session/new').catch(
              () => {},
            )
          }
          return []
        }
        if (suspiciousShrink) {
          slot.agyOptionsRefreshPending = false
          return []
        }
        return setup.config
      }
      return null
    } finally {
      if (isAgy) slot.agyProbingOptions = false
    }
  }

  private usesGenericOptionsFreshness(slot: Slot): boolean {
    return (
      slot.def.id !== 'opencode' &&
      slot.def.id !== 'codex' &&
      slot.def.id !== 'claude-code' &&
      slot.def.id !== 'hermes' &&
      slot.def.id !== 'zcode' &&
      slot.def.id !== 'cursor'
    )
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent so updates to the
   * installed binary, Windows shim, or adapter invalidate cached options.
   */
  private async computeGenericOptionsFingerprint(
    slot: Slot,
    options?: { waitForBinaryVersion?: boolean },
  ): Promise<{ fingerprint: string | null; binaryMtimeMs: number }> {
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, binaryMtimeMs: 0 }
    }
    const program = binaryProgramOf(slot.def, detection)
    const adapter = detection.adapter
    const adapterVersion = adapter?.current?.version ?? adapter?.fallback?.version ?? null
    if (
      options?.waitForBinaryVersion === true &&
      slot.h.binaryVersion === null &&
      !detection.cli?.version &&
      slot.h.binaryVersionAsked
    ) {
      await slot.h.binaryVersionAsked
    }
    const version =
      slot.h.binaryVersion ??
      detection.cli?.version ??
      slot.h.installedCli ??
      adapterVersion ??
      slot.init?.version ??
      null

    let binaryPart = ''
    let binaryMtimeMs = 0
    if (program) {
      const resolved = await realpath(program).catch(() => program)
      const info = await stat(resolved, { bigint: true }).catch(() => null)
      if (info) {
        binaryMtimeMs =
          Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
        binaryPart = `bin:${pathKey(resolved, this.deps.platform)}:${info.ino}:${info.size}:${info.mtimeNs}`
      } else {
        binaryPart = `cmd:${pathKey(program, this.deps.platform)}`
      }
    } else if (adapterVersion) {
      binaryPart = `adapter:${adapterVersion}`
    }
    const fingerprint = version || binaryPart ? `runtime:${version ?? ''}|${binaryPart}` : null
    return { fingerprint, binaryMtimeMs }
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent and checks whether its
   * persisted options cache is stale due to a CLI/adapter update, age past `optionsStaleMs`, or
   * cold-start absence for agents that support safe unprompted option probing (Devin).
   */
  private async inspectGenericOptions(slot: Slot): Promise<GenericOptionsCheck> {
    if (!this.usesGenericOptionsFreshness(slot)) {
      return { fingerprint: null, stale: false }
    }
    const meta = this.hooks.optionsMeta?.(slot.id) ?? null
    const known = meta !== null && this.hooks.optionsKnown(slot.id)
    if (!known && slot.def.id !== 'devin') {
      return { fingerprint: null, stale: false }
    }
    if (slot.h.detection === null) await this.detectAll()
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, stale: false }
    }
    const storedHasVersion =
      known && meta.configFingerprint !== null && /^runtime:[^|]+\|/.test(meta.configFingerprint)
    const { fingerprint, binaryMtimeMs } = await this.computeGenericOptionsFingerprint(slot, {
      waitForBinaryVersion: storedHasVersion,
    })

    const now = Date.now()
    const coldUncached = !known
    const versionChanged =
      !coldUncached &&
      fingerprint !== null &&
      (slot.genericOptionsFingerprint !== null
        ? fingerprint !== slot.genericOptionsFingerprint
        : meta.configFingerprint !== null
          ? fingerprint !== meta.configFingerprint
          : binaryMtimeMs > 0 && meta.observedAt > 0 && binaryMtimeMs > meta.observedAt)
    const ageStale =
      !coldUncached && meta.observedAt > 0 && now - meta.observedAt >= this.timings.optionsStaleMs
    const missingModel = !coldUncached && meta.hasModelOption === false
    const agyCatalogContradictsLimits =
      !coldUncached &&
      slot.def.id === 'antigravity' &&
      meta.config !== undefined &&
      antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
      validAgyModelChoices(meta.config).length <= 1
    if (
      !coldUncached &&
      !versionChanged &&
      !ageStale &&
      !missingModel &&
      !agyCatalogContradictsLimits
    ) {
      if (
        fingerprint !== null &&
        slot.genericOptionsFingerprint === null &&
        meta.configFingerprint === null &&
        meta.observedAt > 0
      ) {
        slot.genericOptionsFingerprint = fingerprint
        this.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsUnsupportedFingerprint !== null &&
      slot.genericOptionsUnsupportedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsProbedAt > 0 &&
      now - slot.genericOptionsProbedAt < this.timings.optionsStaleRetryMs &&
      slot.genericOptionsProbedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    return { fingerprint, stale: true }
  }

  private async recordGenericOptionsObserved(
    slot: Slot,
    check: GenericOptionsCheck | null,
    hasModel = true,
  ): Promise<void> {
    if (!this.usesGenericOptionsFreshness(slot)) return
    let fingerprint = check?.fingerprint ?? null
    if (fingerprint === null || /^runtime:\|/.test(fingerprint)) {
      const computed = await this.computeGenericOptionsFingerprint(slot, {
        waitForBinaryVersion: true,
      })
      fingerprint = computed.fingerprint ?? fingerprint
    }
    if (hasModel) {
      if (fingerprint !== null) {
        slot.genericOptionsFingerprint = fingerprint
        this.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      slot.genericOptionsProbedAt = 0
      slot.genericOptionsProbedFingerprint = null
    } else {
      if (fingerprint !== null && this.hooks.optionsKnown(slot.id)) {
        slot.genericOptionsFingerprint = fingerprint
        this.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      // Throttle retries when a live probe still reports no model option.
      slot.genericOptionsProbedAt = Date.now()
      slot.genericOptionsProbedFingerprint = fingerprint
    }
    slot.genericOptionsUnsupportedFingerprint = null
  }

  /**
   * Returns true when `agentId`'s cached model options are stale because an external config file
   * changed (OpenCode/Codex/Claude/Hermes) or a non-config-watched agent's binary/cache aged out.
   */
  async hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.slots.get(agentId)
    if (!slot || slot.def.id === 'cursor') return false
    if (
      !this.has(agentId) ||
      this.stopped ||
      this.isDisabled(agentId) ||
      this.isOfficialDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.state === 'failed') return false
    if (slot.def.id === 'hermes') {
      return await this.hasStaleHermesConfig(slot)
    }
    if (slot.def.id === 'zcode') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      }
      const check = await this.inspectZCodeConfig(slot)
      return check.stale
    }
    if (this.usesGenericOptionsFreshness(slot)) {
      const check = await this.inspectGenericOptions(slot)
      return check.stale
    }
    if (slot.def.id === 'claude-code') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.hooks.optionsKnown(agentId) && !slot.claudeOptionsDirty) return false
      }
      const check = await this.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
      if (slot.runtime && busyCount > 0 && slot.claudeProbedFingerprint === check.probeKey) {
        return false
      }
      const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(agentId)
      if (
        slot.runtime &&
        check.runtimeConfigDirChanged &&
        activeCount > 0 &&
        slot.claudeProbedFingerprint === check.probeKey
      ) {
        return false
      }
      return true
    }
    if (slot.def.id === 'codex') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.hooks.optionsKnown(agentId) && !slot.codexOptionsDirty) return false
      }
      const check = await this.inspectCodexConfig(slot)
      if (!check.stale) return false
      const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(agentId)
      if (slot.runtime && busyCount > 0 && slot.codexProbedFingerprint === check.probeKey) {
        return false
      }
      return true
    }
    if (!slot.runtime) {
      if (slot.h.detection === null) await this.detectAll()
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      if (!this.hooks.optionsKnown(agentId) && !slot.openCodeOptionsDirty) return false
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (!check.stale) return false
    const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(agentId)
    if (slot.runtime && activeCount > 0 && slot.openCodeProbedFingerprint === check.probeKey) {
      return false
    }
    return true
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists (bounded concurrency for generic non-running agents).
   */
  async refreshStaleConfigOptions(): Promise<void> {
    if (this.stopped) return
    let runningGeneric = 0
    for (const slot of this.slots.values()) {
      if (
        this.usesGenericOptionsFreshness(slot) &&
        (slot.optionsRun !== null || slot.firstOptionsRun !== null)
      ) {
        runningGeneric++
      }
    }
    let hasDeferredGeneric = false
    for (const slot of this.slots.values()) {
      if (slot.def.id === 'cursor') continue
      if (!this.has(slot.id)) continue
      if (slot.optionsRun || slot.firstOptionsRun) continue
      const isGeneric = this.usesGenericOptionsFreshness(slot)
      if (isGeneric) {
        const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id)
        if (busyCount > 0) continue
      }
      if (!(await this.hasStaleConfigOptions(slot.id))) continue
      if (isGeneric) {
        if (runningGeneric >= MAX_CONCURRENT_GENERIC_OPTIONS_REFRESH) {
          hasDeferredGeneric = true
          continue
        }
        runningGeneric++
        void this.readOptions(slot.id).finally(() => {
          if (hasDeferredGeneric && !this.stopped) void this.refreshStaleConfigOptions()
        })
      } else {
        void this.readOptions(slot.id)
      }
    }
  }

  /**
   * 在创建或复用会话前将 `agentId` 的运行态与外部配置变更对齐：
   * 空闲时清理预备草稿并按需重启连接，忙碌时延后刷新/重启并避免打断进行中的会话。
   */
  async syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.slots.get(agentId)
    if (
      !slot ||
      (slot.def.id !== 'opencode' && slot.def.id !== 'codex' && slot.def.id !== 'claude-code')
    ) {
      return false
    }
    if (
      !this.has(agentId) ||
      this.stopped ||
      this.isDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      await this.reconcileClaudeRuntime(slot, check)
      return true
    }
    if (slot.def.id === 'codex') {
      const check = await this.inspectCodexConfig(slot)
      if (!check.stale) return false
      await this.reconcileCodexRuntime(slot, check)
      return true
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (!check.stale) return false
    await this.reconcileOpenCodeRuntime(slot, folder, check)
    return true
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  async noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.slots.get(agentId)
    if (!slot || slot.def.id === 'cursor') return
    if (this.usesGenericOptionsFreshness(slot)) {
      const hasModel = this.hooks.optionsMeta?.(slot.id)?.hasModelOption !== false
      await this.recordGenericOptionsObserved(slot, null, hasModel)
      return
    }
    if (slot.def.id === 'hermes') {
      const fingerprint = await fingerprintHermesConfig(this.hermesConfigOptions(slot))
      slot.hermesConfigFingerprint = fingerprint
      this.hooks.optionsFingerprintSeen?.(slot.id, fingerprint)
      return
    }
    if (slot.def.id === 'zcode') {
      const snapshot = await fingerprintZCodeProviderConfig(this.zcodeConfigContext(slot))
      slot.zcodeConfigFingerprint = snapshot.fingerprint
      this.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
      return
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.inspectClaudeConfig(slot, folder)
      if (slot.claudeRestartPending || (slot.runtime && check.runtimeConfigDirChanged)) {
        slot.claudeRestartPending = true
        slot.claudeProbedFingerprint = check.probeKey
        return
      }
      this.recordClaudeOptionsObserved(slot, folder, check)
      return
    }
    if (slot.def.id === 'codex') {
      const check = await this.inspectCodexConfig(slot)
      if (slot.codexRestartPending || (slot.runtime && check.runtimeStale)) {
        slot.codexRestartPending = true
        slot.codexProbedFingerprint = check.probeKey
        return
      }
      this.recordCodexOptionsObserved(slot, check)
      return
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (slot.openCodeRestartPending || (slot.runtime && check.runtimeStale)) {
      slot.openCodeRestartPending = true
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    this.recordOpenCodeOptionsObserved(slot, folder, check)
  }

  /**
   * Watches OpenCode's user config directories for installed OpenCode agents so editing
   * `opencode.json(c)` refreshes cached models automatically even without a prepared session.
   */
  startOpenCodeConfigWatch(): void {
    if (this.stopped) return
    this.openCodeWatchEnabled = true
    this.syncOpenCodeWatchers()
  }

  private syncOpenCodeWatchers(): void {
    for (const unwatch of this.openCodeWatchers.values()) unwatch()
    this.openCodeWatchers.clear()
    if (this.stopped || !this.openCodeWatchEnabled) return
    for (const slot of this.slots.values()) {
      if (this.isDisabled(slot.id)) continue
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) continue
      if (slot.def.id === 'zcode') {
        const ctx = this.zcodeConfigContext(slot)
        const file = zcodeProviderConfigFile(ctx.env, ctx.home, ctx.platform)
        const p = ctx.platform === 'win32' ? path.win32 : path.posix
        const unwatch = watchSettings(
          [{ dir: p.dirname(file), names: [p.basename(file)] }],
          () => {
            if (this.stopped || this.isDisabled(slot.id)) return
            void this.onZCodeProviderConfigChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id !== 'opencode') continue
      const env = this.openCodeEnv(slot)
      const targets = openCodeUserWatchTargets(
        (name) => getEnv(env, name, this.deps.platform),
        this.openCodeHome(env),
        this.deps.platform,
      )
      if (targets.length === 0) continue
      const unwatch = watchSettings(
        targets,
        () => {
          if (this.stopped || this.isDisabled(slot.id)) return
          if (this.has(slot.id)) {
            void this.refreshProviders(slot, true).catch(() => {})
          }
          if (slot.signIn === 'required') return
          if (!slot.runtime && !this.hooks.optionsKnown(slot.id)) return
          void this.readOptions(slot.id)
        },
        OPENCODE_WATCH_DEBOUNCE_MS,
        (message) => this.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
      )
      this.openCodeWatchers.set(slot.id, unwatch)
    }
  }

  private async onZCodeProviderConfigChanged(slot: Slot): Promise<void> {
    if (this.stopped || !this.has(slot.id) || this.isDisabled(slot.id)) return
    if (slot.signIn === 'required') {
      await this.readZCodeSignIn(slot).catch(() => {})
    }
    if ((slot.signIn as string) === 'required') return
    if (!slot.runtime && !this.hooks.optionsKnown(slot.id)) return
    await this.readOptions(slot.id)
  }

  private clearOpenCodeRuntimeState(slot: Slot): void {
    slot.openCodeRuntimeFingerprint = null
    slot.openCodeRuntimeProjectFingerprints.clear()
    slot.openCodeRestartPending = false
    slot.openCodeProbedFingerprint = null
  }

  private clearCodexRuntimeState(slot: Slot): void {
    slot.codexRuntimeFingerprint = null
    slot.codexRestartPending = false
    slot.codexProbedFingerprint = null
  }

  private clearClaudeRuntimeState(slot: Slot): void {
    slot.claudeRuntimeFingerprint = null
    slot.claudeRuntimeConfigDir = null
    slot.claudeRuntimeProjectFingerprints.clear()
    slot.claudeRefreshPending = false
    slot.claudeRestartPending = false
    slot.claudeProbedFingerprint = null
  }

  private openCodeHome(env: Env): string {
    if (this.deps.homeDir) return this.deps.homeDir
    const homeVar = this.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, this.deps.platform)?.trim() || os.homedir()
  }

  private openCodeEnv(slot: Slot): Env {
    const base = this.startEnv(slot)
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    return specEnv ? { ...base, ...specEnv } : base
  }

  private async canStartOpenCodeForRefresh(slot: Slot): Promise<boolean> {
    if (this.stopped || this.isDisabled(slot.id) || slot.signIn === 'required') return false
    if (slot.state === 'failed') return false
    if (slot.h.detection === null) await this.detectAll()
    return slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
  }

  private invalidateOpenCodeOffers(connection: AgentConnection, folder?: string): void {
    if (connection instanceof OpenCodeFolders) {
      connection.invalidateOffers(folder)
    }
  }

  private async inspectOpenCodeConfig(slot: Slot, folder?: string): Promise<OpenCodeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.deps.platform
    const user = await fingerprintOpenCodeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
    })
    const projectFolder =
      folder && !samePath(folder, this.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintOpenCodeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.hooks.optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.openCodeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.openCodeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.openCodeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.openCodeOptionsFingerprint = user.fingerprint
          this.hooks.optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.openCodeOptionsFingerprint = user.fingerprint
      }
    } else if (this.hooks.optionsKnown(slot.id)) {
      slot.openCodeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.openCodeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.openCodeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeStale = false
    if (slot.runtime) {
      const userRuntimeChanged =
        slot.openCodeRuntimeFingerprint !== null &&
        user.fingerprint !== slot.openCodeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.openCodeRuntimeProjectFingerprints.has(folderKey) &&
        slot.openCodeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.openCodeRestartPending ||
        slot.openCodeOptionsDirty ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.openCodeOptionsDirty
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeStale,
      stale,
      probeKey,
    }
  }

  private async reconcileOpenCodeRuntime(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck,
  ): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(slot.id)
    if (activeCount === 0) {
      if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
        await this.hooks.dropPrepared(slot.id)
      }
      if (this.hooks.liveSessions(slot.id) === 0) {
        await this.stopProcess(slot)
        return
      }
    }
    // Active user sessions are running: never disrupt them; invalidate offer caches and defer
    // the runtime restart until all live sessions finish.
    slot.openCodeRestartPending = true
    if (slot.runtime) this.invalidateOpenCodeOffers(slot.runtime.connection, folder)
  }

  private recordOpenCodeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'opencode') return
    if (check && slot.openCodeRestartPending) {
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = slot.openCodeRuntimeFingerprint ?? check?.user.fingerprint ?? null
    if (observedUserFp !== null) {
      slot.openCodeOptionsFingerprint = observedUserFp
      this.hooks.optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.openCodeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.openCodeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.deps.reportsDir, this.deps.platform)) {
      const folderKey = pathKey(folder, this.deps.platform)
      void fingerprintOpenCodeProjectConfig(folder, this.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.openCodeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.openCodeOptionsDirty = false
    slot.openCodeProbedFingerprint = null
  }

  private scheduleOpenCodePendingFlush(slot: Slot): void {
    if (slot.openCodeIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.openCodeIdleFlush = (async () => {
      try {
        if (this.stopped || !slot.openCodeRestartPending) return
        if (this.hooks.liveSessions(slot.id) > 0) return
        slot.openCodeOptionsDirty = true
        if (slot.runtime) await this.stopProcess(slot)
        if (this.stopped || this.isDisabled(slot.id) || slot.signIn === 'required') return
        if (this.hooks.liveSessions(slot.id) > 0) return
        if (this.hooks.optionsKnown(slot.id) || slot.openCodeOptionsDirty) {
          await this.readOptions(slot.id)
        }
      } finally {
        slot.openCodeIdleFlush = null
      }
    })()
  }

  private async inspectCodexConfig(slot: Slot): Promise<CodexConfigCheck> {
    const env = this.openCodeEnv(slot)
    const snapshot = await fingerprintCodexCatalog(env, {
      platform: this.deps.platform,
      home: this.openCodeHome(env),
    })
    const meta = this.hooks.optionsMeta?.(slot.id) ?? null

    let optionsChanged = false
    if (slot.codexOptionsFingerprint !== null) {
      optionsChanged = snapshot.fingerprint !== slot.codexOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        optionsChanged = snapshot.fingerprint !== meta.configFingerprint
        if (!optionsChanged) slot.codexOptionsFingerprint = snapshot.fingerprint
      } else if (meta.observedAt > 0) {
        optionsChanged = snapshot.exists && snapshot.latestMtimeMs > meta.observedAt
        if (!optionsChanged) {
          slot.codexOptionsFingerprint = snapshot.fingerprint
          this.hooks.optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
        }
      } else {
        slot.codexOptionsFingerprint = snapshot.fingerprint
      }
    } else if (this.hooks.optionsKnown(slot.id)) {
      slot.codexOptionsFingerprint = snapshot.fingerprint
    }

    let runtimeStale = false
    if (slot.runtime) {
      const runtimeChanged =
        slot.codexRuntimeFingerprint !== null &&
        snapshot.fingerprint !== slot.codexRuntimeFingerprint
      runtimeStale = slot.codexRestartPending || slot.codexOptionsDirty || runtimeChanged
    }

    const stale = optionsChanged || runtimeStale || slot.codexOptionsDirty
    return {
      snapshot,
      optionsChanged,
      runtimeStale,
      stale,
      probeKey: snapshot.fingerprint,
    }
  }

  /**
   * Applies a proxy change for `slot` without interrupting running turns: drops prepared sessions,
   * releases idle sessions and stops an idle process now, or defers process recycling until all
   * busy turns finish.
   */
  private async reconcileProxyRuntime(slot: Slot): Promise<void> {
    if (this.hooks.liveSessions(slot.id) > 0) {
      await this.hooks.accountChanged(slot.id)
    }
    if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
      await this.hooks.dropPrepared(slot.id)
    }
    if (!slot.runtime) {
      slot.proxyRestartPending = false
      return
    }
    if (this.hooks.liveSessions(slot.id) === 0) {
      slot.proxyRestartPending = false
      await this.stopProcess(slot)
      return
    }
    slot.proxyRestartPending = true
  }

  private scheduleProxyPendingFlush(slot: Slot): void {
    if (slot.proxyIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.proxyIdleFlush = (async () => {
      try {
        if (this.stopped || !slot.proxyRestartPending) return
        if ((this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id) > 0) return
        if (this.hooks.liveSessions(slot.id) > 0) {
          await this.hooks.accountChanged(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
          await this.hooks.dropPrepared(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) > 0) return
        slot.proxyRestartPending = false
        if (slot.runtime) await this.stopProcess(slot)
      } finally {
        slot.proxyIdleFlush = null
      }
    })()
  }

  private async reconcileCodexRuntime(slot: Slot, check: CodexConfigCheck): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id)
    if (busyCount === 0) {
      // 无正在执行的回合/审批/后台任务：优雅释放空闲会话与 prepared 草稿后停止旧 app-server，
      // 以便拉起新进程加载最新的 model_catalog_json。
      if (this.hooks.liveSessions(slot.id) > 0) {
        await this.hooks.accountChanged(slot.id)
      }
      if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
        await this.hooks.dropPrepared(slot.id)
      }
      if (this.hooks.liveSessions(slot.id) === 0) {
        await this.stopProcess(slot)
        return
      }
    }
    // 仍有忙碌会话：绝不打断正在进行的对话，待其全部空闲后再自动重启并刷新模型列表。
    slot.codexRestartPending = true
  }

  private recordCodexOptionsObserved(slot: Slot, check: CodexConfigCheck | null): void {
    if (slot.def.id !== 'codex') return
    if (check && slot.codexRestartPending) {
      slot.codexProbedFingerprint = check.probeKey
      return
    }
    const observedFp = slot.codexRuntimeFingerprint ?? check?.snapshot.fingerprint ?? null
    if (observedFp !== null) {
      slot.codexOptionsFingerprint = observedFp
      this.hooks.optionsFingerprintSeen?.(slot.id, observedFp)
    }
    slot.codexOptionsDirty = false
    slot.codexProbedFingerprint = null
  }

  private scheduleCodexPendingFlush(slot: Slot): void {
    if (slot.codexIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.codexIdleFlush = (async () => {
      try {
        if (this.stopped || !slot.codexRestartPending) return
        if ((this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id) > 0) return
        if (this.hooks.liveSessions(slot.id) > 0) {
          await this.hooks.accountChanged(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
          await this.hooks.dropPrepared(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) > 0) return
        slot.codexOptionsDirty = true
        if (slot.runtime) await this.stopProcess(slot)
        if (this.stopped || this.isDisabled(slot.id)) return
        const wasRequired = slot.signIn === 'required'
        // The process that said so is gone, and a sign-in may be what the restart waited for.
        if (wasRequired) await this.ensureReady(slot.id).catch(() => {})
        if (this.stopped || slot.signIn === 'required') return
        // The process just started has the current configuration; no second restart.
        if (wasRequired) slot.codexOptionsDirty = false
        if (this.hooks.liveSessions(slot.id) > 0) return
        if (this.hooks.optionsKnown(slot.id) || slot.codexOptionsDirty) {
          await this.readOptions(slot.id)
        }
      } finally {
        slot.codexIdleFlush = null
      }
    })()
  }

  /** 检查 Claude Code（含附加配置账号）的用户级与可选项目级 settings*.json 指纹是否失效。 */
  private async inspectClaudeConfig(slot: Slot, folder?: string): Promise<ClaudeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.deps.platform
    const user = await fingerprintClaudeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
      chosen: this.chosenFolder(slot),
    })
    const projectFolder =
      folder && !samePath(folder, this.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintClaudeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.hooks.optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.claudeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.claudeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.claudeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        // 首次升级尚无持久化指纹：以 mtime > observedAt 兼容判断是否已变更，未变更则补写指纹基线避免无谓冷启。
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.claudeOptionsFingerprint = user.fingerprint
          this.hooks.optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.claudeOptionsFingerprint = user.fingerprint
      }
    } else if (this.hooks.optionsKnown(slot.id)) {
      slot.claudeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.claudeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.claudeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeConfigDirChanged = false
    let runtimeStale = false
    if (slot.runtime) {
      runtimeConfigDirChanged =
        slot.claudeRuntimeConfigDir !== null &&
        !samePath(user.configDir, slot.claudeRuntimeConfigDir, platform)
      const userRuntimeChanged =
        slot.claudeRuntimeFingerprint !== null && user.fingerprint !== slot.claudeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.claudeRuntimeProjectFingerprints.has(folderKey) &&
        slot.claudeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.claudeRefreshPending ||
        slot.claudeRestartPending ||
        slot.claudeOptionsDirty ||
        runtimeConfigDirChanged ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.claudeOptionsDirty
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeConfigDirChanged,
      runtimeStale,
      stale,
      probeKey,
    }
  }

  /**
   * 对齐运行中的 Claude Code 连接：
   * - 无活跃会话时先清理预备草稿并停止旧连接，以便拉起干净实例；
   * - 有空闲会话时保留会话不打断，仅清理多余预备草稿（配置目录本身变更时延后重启）；
   * - 有忙碌会话时绝不打断进行中的回合，延后至空闲后刷新。
   */
  private async reconcileClaudeRuntime(slot: Slot, check: ClaudeConfigCheck): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id)
    const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(slot.id)
    if (busyCount > 0) {
      slot.claudeRefreshPending = true
      if (check.runtimeConfigDirChanged) slot.claudeRestartPending = true
      return
    }
    if (activeCount === 0) {
      if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
        await this.hooks.dropPrepared(slot.id)
      }
      if (this.hooks.liveSessions(slot.id) === 0) {
        await this.stopProcess(slot)
        return
      }
    } else if (this.hooks.liveSessions(slot.id) > activeCount && this.hooks.dropPrepared) {
      // 保留已打开的用户空闲会话，仅丢弃基于旧配置创建的未采用预备草稿。
      await this.hooks.dropPrepared(slot.id)
    }
    if (check.runtimeConfigDirChanged) {
      slot.claudeRestartPending = true
    }
  }

  /** 将已成功观测到的 Claude Code 选项对应的配置指纹同步到内存与 agent-options.json。 */
  private recordClaudeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: ClaudeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'claude-code') return
    if (check && slot.claudeRestartPending) {
      slot.claudeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = check?.user.fingerprint ?? slot.claudeRuntimeFingerprint ?? null
    if (observedUserFp !== null) {
      slot.claudeOptionsFingerprint = observedUserFp
      if (slot.runtime) slot.claudeRuntimeFingerprint = observedUserFp
      this.hooks.optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.claudeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.claudeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.deps.reportsDir, this.deps.platform)) {
      const folderKey = pathKey(folder, this.deps.platform)
      void fingerprintClaudeProjectConfig(folder, this.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.claudeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.claudeRefreshPending = false
    slot.claudeOptionsDirty = false
    slot.claudeProbedFingerprint = null
  }

  /** 忙碌会话归零（或需要重启时活跃会话归零）后自动补刷 Claude Code 模型列表。 */
  private scheduleClaudePendingFlush(slot: Slot): void {
    if (slot.claudeIdleFlush || this.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.claudeIdleFlush = (async () => {
      try {
        if (this.stopped || (!slot.claudeRefreshPending && !slot.claudeRestartPending)) return
        const busyCount = (this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id)
        if (busyCount > 0) return
        const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(slot.id)
        if (slot.claudeRestartPending) {
          if (activeCount > 0) return
          if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
            await this.hooks.dropPrepared(slot.id)
          }
          if (this.hooks.liveSessions(slot.id) > 0) return
          slot.claudeRestartPending = false
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
          if (slot.runtime) await this.stopProcess(slot)
        } else {
          if (activeCount === 0) {
            if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
              await this.hooks.dropPrepared(slot.id)
            }
            if (this.hooks.liveSessions(slot.id) === 0 && slot.runtime) {
              await this.stopProcess(slot)
            }
          }
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
        }
        if (
          this.stopped ||
          !this.has(slot.id) ||
          this.isDisabled(slot.id) ||
          slot.signIn === 'required'
        ) {
          return
        }
        if ((this.hooks.busySessions ?? this.hooks.liveSessions)(slot.id) > 0) {
          slot.claudeRefreshPending = true
          return
        }
        if (this.hooks.optionsKnown(slot.id) || slot.claudeOptionsDirty) {
          await this.readOptions(slot.id)
        }
      } finally {
        slot.claudeIdleFlush = null
        if (
          !this.stopped &&
          slot.runtime &&
          this.hooks.liveSessions(slot.id) === 0 &&
          !slot.idleTimer
        ) {
          this.sessionsChanged(slot.id)
        }
      }
    })()
  }

  /** Where the agent reads its configuration and which CLI its adapter runs, for its page. */
  async details(agentId: AgentId): Promise<AgentDetails> {
    const slot = this.slot(agentId)
    await this.detectAll()
    const { launch, id: harnessId } = slot.def
    const adapter = slot.h.detection?.state === 'available' ? slot.h.detection.adapter : null
    // The install in use, as for diagnostics: the one a start picks, or the fallback until then.
    const inUse = adapter?.current?.dir ?? adapter?.fallback?.dir
    return readAgentDetails(harnessId, {
      getEnv: (name) => this.deps.env.get(name, agentId),
      chosen: this.chosenFolder(slot),
      home: os.homedir(),
      platform: this.deps.platform,
      adapterDir:
        launch.kind === 'package'
          ? (inUse ??
            (adapter ? path.join(this.deps.adaptersDir, harnessId, adapter.version) : null))
          : null,
      log: (level, message) => this.deps.diagnostics.log(level, message),
    })
  }

  mcpDiscoveryAgents(): { id: AgentId; harness: HarnessId; folder: string | null }[] {
    return [...this.slots.values()]
      .filter((slot) => this.has(slot.id))
      .map((slot) => ({
        id: slot.id,
        harness: slot.def.id,
        folder: this.chosenFolder(slot),
      }))
  }

  /** The places, one per agent with an `mcpConfig`, where each keeps MCP servers of its own. */
  async mcpPlaces(): Promise<McpStatus['places']> {
    const { platform } = this.deps
    const places: McpStatus['places'] = []
    for (const slot of this.slots.values()) {
      const config = slot.def.mcpConfig
      if (!config) continue
      const location = await mcpLocation(
        slot.def.id,
        (name) => this.deps.env.get(name, slot.id),
        os.homedir(),
        platform,
        this.chosenFolder(slot),
        (level, message) => this.deps.diagnostics.log(level, message),
      )
      if (!location) continue
      places.push({
        agentId: slot.id,
        path: location.path,
        exists: location.exists,
        env: location.env,
        chosen: location.chosen,
        project: config.project,
        listCommand: config.listCommand ?? null,
      })
    }
    return places
  }

  /** What the agents reported in an earlier run, shown until each reports again. */
  restore(file: AgentsFile): void {
    let pruned = false
    for (const [agentId, entry] of Object.entries(file.agents) as [
      AgentId,
      AgentsFile['agents'][AgentId],
    ][]) {
      const slot = this.slots.get(agentId)
      if (!slot || !entry) continue
      slot.account = entry.account
      slot.claudeTokenIdentityAuthoritative = false
      slot.claudeAuthStatusOAuthToken = false
      // Drop persisted limits for harnesses that do not read plan limits, agents whose official
      // source is disabled, and any window an earlier run kept under one of Claude Code's other
      // names.
      const officialDisabled = this.isOfficialDisabled(agentId)
      const keptRaw =
        !officialDisabled && this.hasLimits(agentId)
          ? entry.limits.filter((limit) => planWindow(limit.window) === limit.window)
          : []
      const kept =
        slot.def.id === 'codex'
          ? pruneStaleCodexSpendLimits(keptRaw)
          : slot.def.id === 'antigravity'
            ? pruneFabricatedAntigravityLimits(keptRaw)
            : keptRaw
      if (kept.length !== entry.limits.length) pruned = true
      slot.limits = new Map(kept.map((limit) => [limit.window, limit]))
      if (slot.def.id === 'antigravity' && kept.length > 0) {
        // Carry over the latest persisted reading timestamp so app restarts honor the cooldown.
        slot.limitsReadAt = Math.max(0, ...kept.map((limit) => limit.observedAt))
      }
      const keptBalances =
        !officialDisabled && this.hasLimits(agentId) ? (entry.balances ?? []) : []
      if (keptBalances.length !== (entry.balances?.length ?? 0)) pruned = true
      slot.balances = keptBalances
      this.resetCodexCreditsTracking(slot)
      slot.initRecord = entry.init ?? null
      slot.apiKey = entry.apiKey === true
      slot.answeredSignIn = entry.signIn ?? null
      if (this.sharesAntigravitySignIn(slot)) {
        slot.agyAcceptedEmail = entry.acceptedEmail ?? entry.account?.email ?? null
      }
      slot.remembered = rememberedJson(slot, officialDisabled)
      if (slot.def.id === 'antigravity') this.decideSignIn(slot)
      this.emit(slot)
    }
    if (pruned) this.remember()
  }

  /**
   * Brings an agent's account and plan limits up to date for Settings › Agents, starting an agent
   * that reports them. Never installs: an agent that would need an install first is left alone.
   */
  async refreshAccount(
    agentId: AgentId,
    options?: { force?: boolean; afterSignIn?: boolean },
  ): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (this.isDisabled(agentId)) return
    const before = accountSnapshot(slot)
    const afterSignIn = options?.afterSignIn === true
    let failed: unknown
    let hasError = false
    try {
      await this.runRefreshAccount(slot, options?.force === true, afterSignIn)
    } catch (error) {
      failed = error
      hasError = true
    }
    if (afterSignIn) {
      this.acceptSharedAccount(slot)
      this.emit(slot)
    }
    if (afterSignIn || accountIdentityChanged(before, accountSnapshot(slot))) {
      await this.hooks.accountChanged(slot.id)
    }
    if (hasError) throw failed
  }

  /** 判断终端登录结束后是否应先停掉无活跃会话的空转进程，避免旧进程缓存登录前的未登录态。 */
  private shouldRestartIdleAfterSignIn(slot: Slot): boolean {
    if (!slot.runtime || this.hooks.liveSessions(slot.id) > 0) return false
    return ![
      'codex',
      'claude-code',
      'opencode',
      'deepseek',
      'glm',
      'zcode',
      'antigravity',
      'grok',
    ].includes(slot.def.id)
  }

  /** 将无法直接探测的 required 状态在终端登录完成后温和复位为 unknown，避免永久卡在需登录横幅。 */
  private clearUnverifiableRequiredAfterSignIn(slot: Slot): void {
    if (slot.signIn !== 'required' || slot.storedSignInMissing) return
    slot.signIn = 'unknown'
    slot.accountRefused = false
    if (slot.account?.kind === 'none') slot.account = null
    this.emit(slot)
  }

  private async runRefreshAccount(slot: Slot, force: boolean, afterSignIn: boolean): Promise<void> {
    const agentId = slot.id
    if (slot.def.id === 'opencode') return this.refreshProviders(slot, force)
    if (slot.def.id === 'deepseek') {
      // A model route set up in dsh's own pages tells Kettu nothing.
      if (force && slot.signIn === 'required') await this.checkSignIn(slot)
      return this.refreshBalance(slot, force)
    }
    if (slot.def.id === 'glm') {
      await this.detectAll()
      await this.readGlmSignIn(slot, { afterSignIn })
      return
    }
    if (slot.def.id === 'zcode') {
      await this.detectAll()
      await this.readZCodeSignIn(slot)
      if (slot.signIn !== 'required' && (await this.hasStaleConfigOptions(agentId))) {
        void this.readOptions(agentId)
      }
      return
    }
    const wasRequired = slot.signIn === 'required'
    const hadAuthStatus = slot.runtime?.init.capabilities.authStatus === true
    if (afterSignIn && this.shouldRestartIdleAfterSignIn(slot)) {
      await this.stopProcess(slot)
    } else if (afterSignIn && slot.def.id === 'codex' && slot.runtime) {
      // app-server reads auth.json only as it starts, so a running one keeps the old credentials.
      const check = await this.inspectCodexConfig(slot)
      await this.reconcileCodexRuntime(slot, { ...check, runtimeStale: true, stale: true })
    }
    let authStatusRead = false
    if (
      slot.runtime &&
      !slot.runtime.connection.isClosed &&
      slot.runtime.init.capabilities.authStatus &&
      slot.runtime.connection.readAuthStatus
    ) {
      try {
        await slot.runtime.connection.readAuthStatus(force ? { force: true } : undefined)
        if (!slot.runtime.connection.isClosed) authStatusRead = true
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      }
    }
    if (!slot.def.reportsAccount) {
      if (slot.def.id === 'antigravity') {
        const sync = await this.syncAntigravityIdentity(slot)
        let planProbed = false
        if (sync.accountSwitched || slot.agyPlanNeedsRefresh) {
          await this.releaseAfterAntigravitySwitch(slot)
          await this.probeAntigravityPlan(slot, { allowShrink: sync.accountSwitched })
          planProbed = true
        }
        if (force && wasRequired && slot.signIn === 'required') {
          await this.checkSignIn(slot)
          await this.syncAntigravityIdentity(slot)
          planProbed = true
        }
        const ownHome = this.ownHome(slot)
        const canReadLimits =
          this.hasLimits(agentId) &&
          (afterSignIn || slot.signIn !== 'required') &&
          (ownHome ? slot.agyTokenPresent : antigravityLimitsRead(slot.signInMethod) === 'read')
        if (canReadLimits) {
          if (afterSignIn) slot.limitsReadAt = 0
          const shouldProbe = (force || afterSignIn) && !planProbed
          let limitsFailed = false
          let limitsTransientNetworkFailure = false
          await this.refreshLimits(agentId, {
            force: force || afterSignIn,
            probePlan: shouldProbe,
          }).catch((error: unknown) => {
            limitsFailed = true
            const message = agentError(error).message
            const rawMessage = error instanceof Error ? error.message : ''
            limitsTransientNetworkFailure =
              isAgyTransientNetworkError(message) ||
              (rawMessage !== '' && isAgyTransientNetworkError(rawMessage))
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: the plan limits read failed: ${message}`,
            )
          })
          // If `/usage` failed before `readAntigravityLimits` could probe the plan tier, still
          // refresh the plan badge and model catalog on an explicit forced account refresh, unless
          // the failure was a transient network error where probing would hit the same outage window.
          if (
            limitsFailed &&
            !limitsTransientNetworkFailure &&
            shouldProbe &&
            slot.signIn !== 'required'
          ) {
            await this.probeAntigravityPlan(slot, {
              restartIdle: true,
              allowShrink: afterSignIn || sync.accountSwitched,
            })
          }
        } else if (
          (force || afterSignIn) &&
          !planProbed &&
          slot.signIn !== 'required' &&
          antigravityLimitsRead(slot.signInMethod) !== 'none'
        ) {
          await this.probeAntigravityPlan(slot, {
            restartIdle: true,
            allowShrink: afterSignIn || sync.accountSwitched,
          })
        }
        if (
          (force || afterSignIn) &&
          slot.runtime?.init.capabilities.authStatus &&
          slot.signIn !== 'required' &&
          this.isAntigravityCatalogStaleForLimits(slot)
        ) {
          this.scheduleOptionsRefresh(slot)
        }
        return
      }
      if (slot.def.id === 'pi') {
        if (force && wasRequired && slot.signIn === 'required') await this.checkSignIn(slot)
        else if (afterSignIn || force || slot.modelProviders === null) {
          await this.readModelProviders(slot)
        }
        return
      }
      let signInVerified = authStatusRead
      if (afterSignIn && hadAuthStatus && !slot.runtime) {
        await this.detectAll()
        if (slot.h.detection?.state === 'available' && slot.h.detection.spec) {
          const restarted = await this.ensureReady(agentId).catch(() => null)
          if (restarted?.init.capabilities.authStatus) signInVerified = true
        }
      }
      if (force && wasRequired && slot.signIn === 'required') {
        if ((await this.checkSignIn(slot)) === 'verified') signInVerified = true
      }
      // A stored sign-in that was missing may be there now, which only reading it again shows.
      const readAgain = afterSignIn || (force && slot.storedSignInMissing)
      if (this.hasLimits(agentId) && (readAgain || slot.signIn !== 'required')) {
        if (afterSignIn) slot.limitsReadAt = 0
        await this.refreshLimits(agentId, { force: force || afterSignIn }).catch(
          (error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
            )
          },
        )
      }
      if (afterSignIn && wasRequired && slot.signIn === 'required' && !signInVerified) {
        this.clearUnverifiableRequiredAfterSignIn(slot)
      }
      if (slot.def.id === 'devin' && (force || afterSignIn)) {
        slot.genericOptionsProbedAt = 0
        slot.genericOptionsProbedFingerprint = null
      }
      if (
        this.usesGenericOptionsFreshness(slot) &&
        slot.signIn !== 'required' &&
        (await this.hasStaleConfigOptions(agentId))
      ) {
        void this.readOptions(agentId)
      }
      return
    }
    await this.detectAll()
    if (
      slot.def.id === 'codex' &&
      (!authStatusRead ||
        slot.signIn === 'required' ||
        slot.account === null ||
        slot.account.kind === 'none')
    ) {
      const configured = await this.syncCodexConfiguredAccount(slot)
      if (configured) {
        if (slot.runtime) {
          const check = await this.inspectCodexConfig(slot)
          if (check.runtimeStale) await this.reconcileCodexRuntime(slot, check)
        }
        this.limitsReadEnded(slot, null)
        return
      }
    }
    if (slot.def.id === 'claude-code') {
      const configured = await this.syncClaudeConfiguredAccount(slot)
      if (configured) {
        this.limitsReadEnded(slot, null)
        return
      }
      const wasNonSubscription = slot.account !== null && slot.account.kind !== 'account'
      const probeAuth =
        force || slot.account === null || wasNonSubscription || slot.signIn === 'required'
      const beforeReadAt = slot.claudeAuthStatusReadAt
      const probe = this.readClaudeAuthStatus(slot, { force: probeAuth, reportSignedOut: true })
      // 先等待轻量 CLI 状态解析完成：若是已确认未登录或第三方自定义网关（如仅配置 ANTHROPIC_BASE_URL），
      // 无需再启动 SDK 子进程查询不存在的套餐配额；若 CLI 探测失败且为 force，仍允许走后续回退。
      await probe
      const authProbed = slot.claudeAuthStatusReadAt > beforeReadAt
      if (claudeWithoutSubscription(slot)) {
        this.limitsReadEnded(slot, null)
        return
      }
      try {
        if ((!force || authProbed) && slot.signIn === 'required') return
        if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec))
          return
        if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
        if (this.hasLimits(agentId)) {
          await this.refreshLimits(agentId, { force: force || afterSignIn })
        } else {
          await this.ensureReady(agentId)
        }
      } catch (error) {
        // Still signed out: the notice stays, and opening the page is not an error.
        if (force && error instanceof HostError && error.code === 'auth_required') return
        throw error
      }
      return
    }
    try {
      const canStart =
        !!slot.runtime || (slot.h.detection?.state === 'available' && !!slot.h.detection.spec)
      if (
        (!slot.runtime || slot.runtime.connection.isClosed) &&
        !authStatusRead &&
        canStart &&
        ((afterSignIn && hadAuthStatus) ||
          (slot.def.id === 'cline' && (force || afterSignIn || slot.account === null)))
      ) {
        const started = await this.ensureReady(agentId)
        if (started.init.capabilities.authStatus) authStatusRead = true
      }
      if ((!force || authStatusRead) && slot.signIn === 'required') {
        if (slot.limits.size > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          this.clearLimitsError(slot)
          this.emit(slot)
        }
        return
      }
      if (
        codexWithoutChatGptAuth(slot) ||
        (slot.def.id === 'cline' && slot.account?.kind === 'api_key')
      ) {
        if (slot.def.id === 'codex') slot.limitsUnsupported = true
        if (slot.limits.size > 0 || slot.limitsError !== null) {
          slot.limits.clear()
          this.clearLimitsError(slot)
          this.emit(slot)
        }
        return
      }
      if (!canStart) return
      if (afterSignIn || (wasRequired && slot.signIn === 'signed-in')) slot.limitsReadAt = 0
      const beforeLimitsReadAt = slot.limitsReadAt
      if (slot.def.id === 'codebuddy') {
        const wasRunning = !!slot.runtime
        const runtime = await this.ensureReady(agentId)
        // A freshly started process already ran readCodebuddySignIn in startProcess; only re-read
        // when reusing an existing process.
        if (wasRunning && !signsInWithKeyOnly(agentId)) {
          await this.readCodebuddySignIn(slot, runtime.connection).catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `${slot.name}: its user info read failed: ${(error as Error).message}`,
            )
          })
        }
        if (slot.signIn === 'required' || slot.apiKey || throughGateway(slot)) {
          if (slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null) {
            slot.limits.clear()
            slot.balances = []
            this.clearLimitsError(slot)
            this.emit(slot)
          }
        } else if (!slot.credentialExpired && this.hasLimits(agentId)) {
          await this.refreshLimits(agentId, { force: force || afterSignIn }).catch(
            (error: unknown) => {
              this.deps.diagnostics.log(
                'warn',
                `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
              )
            },
          )
        }
        if (
          slot.signIn !== 'required' &&
          !slot.optionsRun &&
          runtime.connection.unpromptedSessions &&
          (afterSignIn ||
            !this.hooks.optionsKnown(agentId) ||
            (await this.hasStaleConfigOptions(agentId)))
        ) {
          this.scheduleOptionsRefresh(slot)
        }
      } else if (this.hasLimits(agentId)) {
        const forceLimits = force || afterSignIn
        await this.refreshLimits(agentId, {
          force: forceLimits,
          ...(slot.def.id === 'codex' ? { probePlan: forceLimits && !authStatusRead } : {}),
        })
        if (
          afterSignIn &&
          wasRequired &&
          slot.signIn === 'required' &&
          !authStatusRead &&
          slot.limitsReadAt === beforeLimitsReadAt
        ) {
          // CLI 版本低于用量读取门槛等原因未执行实际探测时，避免卡死在需登录状态。
          this.clearUnverifiableRequiredAfterSignIn(slot)
        }
      } else {
        await this.ensureReady(agentId)
      }
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (force && error instanceof HostError && error.code === 'auth_required') return
      throw error
    }
  }

  /**
   * Pi names no account, only the providers its models come from, which it lists when a session
   * starts: before any did, a hidden session reads them, once for all who ask meanwhile.
   */
  private async readModelProviders(slot: Slot): Promise<void> {
    await this.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) return
    if (slot.providersRun) return slot.providersRun
    slot.providersRun = this.readFirstOptions(slot.id).finally(() => {
      slot.providersRun = null
    })
    return slot.providersRun
  }

  /**
   * Asks a signed-out agent that reports no account whether it still is, in a hidden session: a
   * sign-in made in its terminal or files, such as Pi's providers, tells Kettu nothing otherwise.
   */
  private async checkSignIn(slot: Slot): Promise<'verified' | 'unsupported'> {
    await this.detectAll()
    if (!slot.runtime && (slot.h.detection?.state !== 'available' || !slot.h.detection.spec)) {
      return 'unsupported'
    }
    await slot.optionsRun?.catch(() => {})
    await slot.firstOptionsRun?.catch(() => {})
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    try {
      const runtime = await this.ensureReady(slot.id)
      if (!runtime.connection.unpromptedSessions) return 'unsupported'
      await this.readInHiddenSession(slot, runtime, log, undefined)
    } catch (error) {
      // Still signed out: the notice stays, and opening the page is not an error.
      if (error instanceof AgentRequestError && error.kind === 'auth_required') return 'verified'
      if (error instanceof HostError && error.code === 'auth_required') return 'verified'
      throw agentError(error)
    }
    if (slot.signIn === 'signed-in') {
      await this.hooks.accountChanged(slot.id)
      this.hooks.signedIn(slot.id)
    }
    return 'verified'
  }

  /**
   * What reads an OpenCode agent's stored sessions; null for another agent. The server that runs
   * its sessions reads them while it runs, else OpenCode's own client does.
   */
  openCode(agentId: AgentId): OpenCodeSessions | null {
    const slot = this.slots.get(agentId)
    if (!slot || harnessOf(agentId) !== 'opencode') return null
    const connection = slot.stopping ? null : slot.runtime?.connection
    return connection instanceof OpenCodeFolders && !connection.isClosed
      ? connection.stored
      : this.openCodeClient(slot)
  }

  private openCodeProgram(slot: Slot): { command: string; env?: Env } {
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const running = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
      const spec = running ?? detection.spec
      if (spec) return { command: spec.command, env: spec.env }
      if (detection.cli?.path) return { command: detection.cli.path }
    }
    return { command: this.display(slot).command }
  }

  private openCodeClient(slot: Slot): OpenCodeClient {
    const { command, env } = this.openCodeProgram(slot)
    return new OpenCodeClient({
      program: command,
      env: { ...this.deps.env.agentEnv(slot.id), ...env },
      platform: this.deps.platform,
      ...(this.deps.runProgram ? { runProgram: this.deps.runProgram } : {}),
    })
  }

  private async refreshProviders(slot: Slot, force: boolean): Promise<void> {
    await this.detectAll()
    if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return
    if (slot.providersRun) return slot.providersRun
    if (!force && Date.now() < slot.providersNextReadAt) {
      if (await this.hasStaleConfigOptions(slot.id)) await this.readOptions(slot.id)
      return
    }
    slot.providersRun = this.limitedRead(slot, this.readProviders(slot)).finally(() => {
      slot.providersRun = null
    })
    await slot.providersRun
    if (await this.hasStaleConfigOptions(slot.id)) await this.readOptions(slot.id)
  }

  private async readProviders(slot: Slot): Promise<void> {
    const before = accountSnapshot(slot)
    try {
      const display = this.display(slot)
      const coldStart = slot.providersReadAt === 0
      const providers = (await this.openCodeClient(slot).providers()).map((provider) => {
        const previous = slot.providers.find((p) => p.id === provider.id)
        const sameAccounts = previous
          ? sameOpenCodeAccounts(previous.accounts, provider.accounts)
          : false
        // 当新快照未查凭证表而省略 `active` 时，只要凭证列表一致就延续上次已知的 `active`，避免在 true/undefined 间反复抖动。
        const accounts =
          sameAccounts && previous
            ? provider.accounts.map((account, index) =>
                account.active === undefined && previous.accounts[index]?.active !== undefined
                  ? { ...account, active: previous.accounts[index]!.active }
                  : account,
              )
            : provider.accounts
        if (provider.usage?.state === 'error' && previous?.usage && sameAccounts) {
          return {
            ...provider,
            accounts,
            usage: {
              ...provider.usage,
              limits: previous.usage.limits,
              balances: previous.usage.balances,
              observedAt: previous.usage.observedAt,
            },
          }
        }
        // On cold start, `slot.providers` is empty while persisted limits are already restored in
        // `slot.limits`; preserve matching historical limits on a transient usage read error.
        if (
          provider.usage?.state === 'error' &&
          !previous &&
          coldStart &&
          accounts.some((account) => !account.needsAuth)
        ) {
          const prefix = `${provider.id}:`
          const labelPrefix = `${provider.name} · `
          const restoredLimits = [...slot.limits.values()]
            .filter((limit) => limit.window.startsWith(prefix))
            .map((limit) => ({
              ...limit,
              window: limit.window.slice(prefix.length),
              label: limit.label.startsWith(labelPrefix)
                ? limit.label.slice(labelPrefix.length)
                : limit.label,
            }))
          if (restoredLimits.length > 0) {
            return {
              ...provider,
              accounts,
              usage: {
                ...provider.usage,
                limits: restoredLimits,
                observedAt: Math.max(...restoredLimits.map((limit) => limit.observedAt)),
              },
            }
          }
        }
        return accounts === provider.accounts ? provider : { ...provider, accounts }
      })
      const officialDisabled = this.isOfficialDisabled(slot.id)
      slot.providers = providers.map((provider) => ({
        ...provider,
        ...(officialDisabled ? { usage: null } : {}),
        loginCommand: formatCommand(
          {
            command: display.command,
            args: ['auth', 'login', provider.id],
            env: display.env,
          },
          this.deps.platform,
          this.terminalShellKind(),
        ),
      }))
      slot.providersError = null
      const now = Date.now()
      slot.providersReadAt = now
      const hasUsageError =
        !officialDisabled && providers.some((provider) => provider.usage?.state === 'error')
      slot.providersNextReadAt = hasUsageError ? 0 : now + this.timings.limitsMs
      slot.limits.clear()
      if (!officialDisabled) {
        for (const provider of providers) {
          for (const limit of provider.usage?.limits ?? []) {
            const window = `${provider.id}:${limit.window}`
            slot.limits.set(window, {
              ...limit,
              window,
              label: `${provider.name} · ${limit.label}`,
            })
          }
        }
      }
      const connected = providers
        .filter((provider) => provider.accounts.some((a) => !a.needsAuth))
        .sort((a, b) => a.id.localeCompare(b.id))
      slot.account =
        connected.length > 0
          ? { kind: 'external', label: connected.map((p) => p.name).join(', '), email: null }
          : null
      const wasRequired = slot.signIn === 'required'
      // Free and local models work without a connected account.
      slot.signIn = connected.length > 0 ? 'signed-in' : 'unknown'
      if (accountIdentityChanged(before, accountSnapshot(slot))) {
        await this.hooks.accountChanged(slot.id)
      }
      if (wasRequired && connected.length > 0) this.hooks.signedIn(slot.id)
    } catch {
      slot.providersError = t('agent.providersFailed')
      throw new HostError('agent_unavailable', slot.providersError)
    } finally {
      this.emit(slot)
    }
  }

  private async refreshBalance(slot: Slot, force: boolean): Promise<void> {
    if (slot.balanceRun) return slot.balanceRun
    if (!force && Date.now() - slot.balanceReadAt < this.timings.limitsMs) return
    slot.balanceRun = this.limitedRead(slot, this.readBalance(slot)).finally(() => {
      slot.balanceRun = null
    })
    return slot.balanceRun
  }

  /**
   * Asks DeepSeek for the balance of the sign-in the agent's dsh home holds: an API key's at its
   * API, an account's at its platform. The credential is read for this one request and never kept.
   * The route is read again here too, since dsh tells Kettu nothing when the user signs in in its
   * own page or a terminal.
   */
  private async readBalance(slot: Slot): Promise<void> {
    if (this.isOfficialDisabled(slot.id)) return
    await this.detectAll()
    if (this.isOfficialDisabled(slot.id)) return
    const env = { ...this.deps.env.agentEnv(slot.id), DSH_HOME: this.dshFolder(slot) }
    const route = await readDshProvider(env)
    // A route that is gone is left to the next session: only dsh's model list tells whether
    // another one still works.
    if (route && (slot.account?.kind !== routeAccount(route).kind || slot.signIn !== 'signed-in')) {
      this.setAccount(slot, routeAccount(route))
    }
    const now = Date.now()
    const agentNet = proxyFetch(() => this.deps.env.agentEnv(slot.id), this.deps.platform)
    let read: AccountBalance | null = null
    if (route === 'deepseek-official') {
      const key = await readDshKey(env)
      if (key) {
        read = {
          usage: await readProviderUsage({ providerId: 'deepseek', key, now, fetch: agentNet }),
          expired: false,
        }
      }
    } else if (route === 'deepseek-account') {
      const token = await readDshAccountToken(env)
      if (token) read = await readAccountBalance({ token, now, fetch: agentNet })
    }
    if (this.isOfficialDisabled(slot.id)) return
    const previous = slot.balanceRoute === route ? slot.balance : null
    // A failed read keeps the last balance of the same route, marked as old by its time; an
    // expired sign-in keeps none, since only signing in again shows it.
    slot.balance =
      read?.usage.state === 'error' && !read.expired && previous && previous.balances.length > 0
        ? { ...read.usage, balances: previous.balances, observedAt: previous.observedAt }
        : (read?.usage ?? null)
    slot.balanceRoute = route
    slot.balanceReadAt = now
    this.emit(slot)
  }

  async providerAction(input: AgentProviderAction): Promise<void> {
    const slot = this.registeredSlot(input.agentId)
    if (slot.def.id !== 'opencode') throw invalidParams(t('agent.noProviders'))
    if (slot.providerActionRun) throw new HostError('busy', t('agent.providerBusy'))
    const run = async (): Promise<void> => {
      await this.detectAll()
      const detection = slot.h.detection
      if (detection?.state !== 'available' || !detection.spec) {
        throw new HostError(
          'agent_unavailable',
          detection && detection.state !== 'available'
            ? detection.detail
            : t('agent.notAvailable', { agent: slot.def.name }),
        )
      }
      await slot.providersRun
      await this.openCodeClient(slot).action(input)
      slot.openCodeOptionsDirty = true
      await this.credentialsChanged(slot)
      await this.refreshProviders(slot, true)
    }
    slot.providerActionRun = run().finally(() => {
      slot.providerActionRun = null
    })
    return slot.providerActionRun
  }

  /** Synchronous check for whether `agentId` is currently behind a known-unreachable proxy. */
  isProxyUnreachable(agentId: AgentId): boolean {
    return this.deps.proxyHealth?.isKnownUnreachableFor(agentId) === true
  }

  /**
   * Triggers a coalesced lightweight proxy TCP probe when a transient/proxy network error is
   * observed so unreachable proxy notices surface promptly even on non-auth failures.
   */
  noteNetworkError(agentId: AgentId, error: unknown): void {
    const monitor = this.deps.proxyHealth
    if (!monitor || !monitor.mightHaveActiveProxy(agentId)) return
    if (!isTransientOrProxyNetworkError(error)) return
    void monitor.checkForAgent(agentId).catch(() => {})
  }

  /**
   * Async proxy/transient disconnect guard: returns true when `error` is a transient/proxy
   * network error or a lightweight TCP probe confirms the agent's active proxy is unreachable.
   */
  async checkProxyUnreachable(agentId: AgentId, error?: unknown): Promise<boolean> {
    const monitor = this.deps.proxyHealth
    if (error !== undefined && isTransientOrProxyNetworkError(error)) {
      if (monitor?.mightHaveActiveProxy(agentId)) {
        await monitor.checkForAgent(agentId).catch(() => {})
      }
      return true
    }
    if (!monitor) return false
    if (monitor.isKnownUnreachableFor(agentId)) return true
    if (!monitor.mightHaveActiveProxy(agentId)) return false
    const check = await monitor.checkForAgent(agentId).catch(() => null)
    return check?.unreachable === true
  }

  /**
   * Guards non-explicit transitions into `signIn = 'required'` against transient/proxy failures.
   * Runs synchronously when no proxy is configured; probes via TCP before flipping otherwise.
   */
  private guardAuthFlip(
    slot: Slot,
    apply: () => void,
    options?: { error?: unknown; localOnly?: boolean },
  ): void {
    if (options?.localOnly) {
      slot.proxyAuthGuardSeq++
      apply()
      return
    }
    if (options?.error !== undefined && isTransientOrProxyNetworkError(options.error)) {
      slot.proxySuppressedAuth = true
      this.noteNetworkError(slot.id, options.error)
      return
    }
    const monitor = this.deps.proxyHealth
    if (monitor?.isKnownUnreachableFor(slot.id)) {
      slot.proxySuppressedAuth = true
      return
    }
    if (monitor?.mightHaveActiveProxy(slot.id)) {
      const seq = ++slot.proxyAuthGuardSeq
      void monitor.checkForAgent(slot.id).then(
        (check) => {
          if (this.stopped || slot.proxyAuthGuardSeq !== seq) return
          if (check.unreachable) {
            slot.proxySuppressedAuth = true
            return
          }
          apply()
        },
        () => {
          if (this.stopped || slot.proxyAuthGuardSeq !== seq) return
          apply()
        },
      )
      return
    }
    slot.proxyAuthGuardSeq++
    apply()
  }

  /**
   * Silently refreshes affected running or previously erroring agents after a proxy outage
   * recovers so limits and auth states converge without starting unused agents.
   */
  onProxyRecovered(info: { scope: 'global' | 'agent'; affectedAgents: AgentId[] }): void {
    if (this.stopped) return
    const settings = this.deps.settings()
    const recoveredAgents = new Set(info.affectedAgents)
    const syntheticOutage = {
      state: 'unreachable' as const,
      proxyUrl: null,
      source: null,
      scope: info.scope,
      affectedAgents: info.affectedAgents,
      errorCode: null,
      checkedAt: Date.now(),
    }
    for (const slot of this.slots.values()) {
      if (!this.has(slot.id) || this.isDisabled(slot.id)) continue
      if (this.isOfficialDisabled(slot.id)) continue
      if (this.isProxyUnreachable(slot.id)) continue
      const agentProxyMode = settings.agentProxies?.[slot.id]?.mode ?? 'follow'
      const affected =
        recoveredAgents.has(slot.id) ||
        isAgentAffectedByProxyOutage(slot.id, syntheticOutage, settings) ||
        (info.scope === 'global' && agentProxyMode === 'follow' && settings.proxy.mode === 'off')
      if (!affected) continue
      const shouldRefresh =
        slot.proxySuppressedAuth ||
        slot.limitsError !== null ||
        slot.runtime !== null ||
        slot.limits.size > 0
      slot.proxySuppressedAuth = false
      if (!shouldRefresh) continue
      this.resetLimitsBackoff(slot)
      if (
        slot.runtime &&
        !slot.runtime.connection.isClosed &&
        slot.runtime.init.capabilities.authStatus &&
        slot.runtime.connection.readAuthStatus
      ) {
        void slot.runtime.connection.readAuthStatus().catch(() => {})
      } else if (slot.def.id === 'claude-code') {
        void this.readClaudeAuthStatus(slot, { force: true, reportSignedOut: false })
      }
      if (this.hasLimits(slot.id) && slot.signIn !== 'required') {
        void this.refreshLimits(slot.id, { skipCooldown: true }).catch(() => {})
      }
    }
  }

  authRequired(agentId: AgentId, options?: { credentialExpired?: boolean; error?: unknown }): void {
    const slot = this.slots.get(agentId)
    if (!slot || slot.signInCheck) return
    this.guardAuthFlip(
      slot,
      () => {
        const expired =
          options?.credentialExpired === true ||
          slot.signIn === 'signed-in' ||
          (slot.account !== null && slot.account.kind !== 'none')
        if (this.checksSavedSignIn(slot)) {
          slot.signInCheck = this.checkSavedSignIn(slot, expired).finally(() => {
            slot.signInCheck = null
          })
          return
        }
        const nextExpired = slot.credentialExpired || expired
        if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
        slot.signIn = 'required'
        slot.credentialExpired = nextExpired
        this.clearAntigravityLimitsDeferred(slot)
        this.emit(slot)
      },
      { error: options?.error },
    )
  }

  /**
   * Whether a refused sign-in is first checked against the Google sign-in agy holds: once per
   * process of the default Antigravity agent, whose sign-in is the user's terminal `agy`'s.
   */
  private checksSavedSignIn(slot: Slot): boolean {
    return (
      slot.def.id === 'antigravity' &&
      !!slot.def.configFlag &&
      !this.ownHome(slot) &&
      !!slot.runtime &&
      slot.launched !== null &&
      slot.signInChecked !== slot.launched
    )
  }

  /**
   * agy refused a session though it may still hold a Google sign-in: its ACP mode keeps to the
   * method its last ACP client chose, such as an API key that is gone since. When a scratch agy
   * shows that sign-in, the running one is signed in with it, which opens no browser; otherwise
   * the agent must sign in.
   */
  private async checkSavedSignIn(slot: Slot, expired = false): Promise<void> {
    const { runtime, launched } = slot
    slot.signInChecked = launched
    const log = (level: 'info' | 'warn', message: string): void =>
      this.deps.diagnostics.log(level, `${slot.name}: ${message}`)
    try {
      const method = await savedGoogleSignIn({
        parent: this.deps.reportsDir,
        launch: (folder) => this.launchSignInCheck(slot, folder),
      })
      // A process started since is checked on its own refusal.
      if (!runtime || slot.runtime !== runtime) return
      if (method) {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), SIGN_IN_CHECK_MS)
        try {
          // A page to open means a new sign-in, which is the user's to start.
          await runtime.connection.authenticate(method, {
            openLink: () => abort.abort(),
            signal: abort.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        log('info', `signed in again with the Google sign-in agy holds (${method})`)
        slot.signIn = 'signed-in'
        slot.credentialExpired = false
        slot.accountRefused = false
        await this.syncAntigravityIdentity(slot)
        this.emit(slot)
        await this.hooks.accountChanged(slot.id)
        this.hooks.signedIn(slot.id)
        if (this.hasLimits(slot.id)) {
          this.refreshLimits(slot.id, { force: true }).catch((error: unknown) => {
            log('warn', `the plan limits read failed: ${agentError(error).message}`)
          })
        }
        return
      }
      log('info', 'refused a session and holds no Google sign-in')
    } catch (error) {
      log('warn', `could not sign in again with its Google sign-in: ${agentError(error).message}`)
    }
    const nextExpired = slot.credentialExpired || expired
    if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
    slot.signIn = 'required'
    slot.credentialExpired = nextExpired
    this.clearAntigravityLimitsDeferred(slot)
    this.emit(slot)
  }

  /** The user's `agy acp` as the agent runs it, with its folder in `folder` instead. */
  private launchSignInCheck(slot: Slot, folder: string): LaunchedAgent | Promise<LaunchedAgent> {
    const words = this.display(slot)
    const program = this.binaryProgram(slot)
    const flag = slot.def.configFlag!
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    const args = [...words.args, flag.flag, paths.join(folder, flag.under)]
    const base = this.deps.env.agentEnv(slot.id)
    const env = this.deps.launchEnv?.(slot.id, base) ?? base
    const spec: LaunchSpec = {
      command: program,
      args,
      env: words.env,
      shell: needsShell(program, this.deps.platform),
      display: { ...words, args },
    }
    const output = { stderr: () => {}, event: () => {} }
    return this.deps.launcher.launchAsync
      ? this.deps.launcher.launchAsync(slot.def, spec, env, output)
      : this.deps.launcher.launch(slot.def, spec, env, output)
  }

  /**
   * Marks the agent as signed in after a session request succeeded.
   * When `slot.credentialExpired` is set (after a 401/`auth_required`), unverified local setup
   * calls such as `session/new` or prepared sessions are ignored so they cannot falsely restore
   * `'signed-in'`; only real authentication or a verified prompt completion clears expiry.
   */
  signedIn(agentId: AgentId, options?: { verified?: boolean }): void {
    const slot = this.slots.get(agentId)
    if (!slot) return
    if (slot.credentialExpired && options?.verified !== true) return
    const staleNone = slot.account?.kind === 'none'
    if (
      slot.signIn === 'signed-in' &&
      !slot.accountRefused &&
      !staleNone &&
      !slot.credentialExpired
    ) {
      return
    }
    const wasRequired = slot.signIn === 'required'
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    if (staleNone) slot.account = null
    this.emit(slot)
    if (wasRequired && options?.verified === true) this.hooks.signedIn(slot.id)
    if (slot.def.id === 'claude-code' && slot.account === null) {
      void this.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'codex' && slot.account === null) {
      void this.syncCodexConfiguredAccount(slot)
    }
  }

  /**
   * Runs one of the agent's own sign-in methods for the client that asked, where a page the agent
   * hands over opens. A paired device may not start one that opens a browser on this computer
   * instead, which nobody there may see. A new sign-in stops one still in progress.
   */
  async authenticate(
    agentId: AgentId,
    methodId: string,
    client: { device: boolean; openLink(url: string): void },
  ): Promise<void> {
    const runtime = await this.ensureReady(agentId)
    const method = runtime.init.authMethods.find((m) => m.id === methodId)
    if (!method) {
      throw invalidParams(
        t('agent.noSignInMethod', { agent: this.name(agentId), method: methodId }),
      )
    }
    if (method.type === 'env') {
      throw invalidParams(
        t('agent.keyInSettings', { method: method.name, agent: this.name(agentId) }),
      )
    }
    if (method.type !== 'agent') {
      throw invalidParams(t('agent.signInInTerminal', { method: method.name }))
    }
    const slot = this.slot(agentId)
    if (client.device && !handsOverPage(slot.def, methodId)) {
      throw new HostError('forbidden', t('agent.signInOnComputer', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    const abort = new AbortController()
    slot.signInAbort = abort
    const isAntigravity = slot.def.id === 'antigravity'
    const prevAgyEmail = slot.agyEmail
    const prevClearedKey = slot.agyClearedIdentityKey
    if (isAntigravity) {
      void this.cancelAntigravityUsage(slot)
      slot.agyStateEpoch++
      if (!this.ownHome(slot) && !slot.agyClearedIdentityKey) {
        slot.agyClearedIdentityKey = await this.captureAgyIdentityKey(slot)
      }
      slot.agyEmail = null
    }
    try {
      await runtime.connection.authenticate(methodId, {
        openLink: client.openLink,
        signal: abort.signal,
      })
    } catch (error) {
      if (isAntigravity) {
        slot.agyEmail = prevAgyEmail
        slot.agyClearedIdentityKey = prevClearedKey
      }
      if (abort.signal.aborted) {
        throw new HostError('agent_error', t('agent.signInCancelled', { agent: slot.name }))
      }
      throw agentError(error)
    } finally {
      if (slot.signInAbort === abort) {
        slot.signInAbort = null
        this.sessionsChanged(agentId)
      }
    }
    if (isAntigravity) {
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.clearLimitsError(slot)
      this.resetLimitsBackoff(slot)
    } else {
      slot.limitsReadAt = 0
      this.resetLimitsBackoff(slot)
    }
    if (slot.account?.kind === 'none') slot.account = null
    slot.authenticatedRun = slot.launched
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    await this.syncAntigravityIdentity(slot)
    if (runtime.init.capabilities.authStatus && runtime.connection.readAuthStatus) {
      await runtime.connection.readAuthStatus().catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      })
    }
    if (slot.def.id === 'grok') {
      slot.grokIdentityCache = null
      await this.readGrokSignIn(slot, runtime.connection, runtime.init, false).catch(
        (error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
          )
        },
      )
    }
    this.acceptSharedAccount(slot)
    if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
      await this.readCodebuddySignIn(slot, runtime.connection).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: its user info read failed: ${(error as Error).message}`,
        )
      })
    }
    this.emit(slot)
    await this.hooks.accountChanged(agentId)
    this.hooks.signedIn(agentId)
    // 浏览器或委托 OAuth 完成后在后台补刷一次套餐限额，避免 Settings 停留空配额或旧缓存。
    const shouldRefreshLimits =
      this.hasLimits(agentId) &&
      (!isAntigravity ||
        (this.ownHome(slot)
          ? slot.agyTokenPresent
          : antigravityLimitsRead(slot.signInMethod ?? methodId) === 'read')) &&
      !(slot.def.id === 'cline' && slot.account?.kind === 'api_key')
    if (shouldRefreshLimits) {
      this.refreshLimits(agentId, { force: true }).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
        )
      })
    }
    if (
      (slot.def.id === 'codebuddy' || slot.def.id === 'devin') &&
      !slot.optionsRun &&
      runtime.connection.unpromptedSessions
    ) {
      if (slot.def.id === 'devin') {
        slot.genericOptionsProbedAt = 0
        slot.genericOptionsProbedFingerprint = null
      }
      this.scheduleOptionsRefresh(slot)
    }
  }

  /** Stops the agent's sign-in in progress, whose `authenticate` then rejects. */
  cancelSignIn(agentId: AgentId): void {
    this.slots.get(agentId)?.signInAbort?.abort()
  }

  async logout(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.cancelAntigravityUsage(slot)
    const ownHome = slot.def.id === 'antigravity' ? this.ownHome(slot) : null
    if (ownHome) {
      this.agyLogin.cancel(agentId)
      const prevSignIn = slot.signIn
      const prevAccount = slot.account
      const prevTokenPresent = slot.agyTokenPresent
      const prevEmail = slot.agyEmail
      let remoteLogoutSucceeded = false
      let remoteLogoutError: unknown = null
      if (slot.runtime?.init.capabilities.logout) {
        try {
          await slot.runtime.connection.logout()
          remoteLogoutSucceeded = true
        } catch (error) {
          remoteLogoutError = error
        }
      }
      // Stop an idle runtime before removing local credentials so the child process does not
      // hold token files open (especially on Windows without delete sharing).
      if (
        (slot.runtime || slot.launched || slot.starting) &&
        this.hooks.liveSessions(agentId) === 0
      ) {
        await this.stopProcess(slot)
      }
      try {
        await removeAgyLocalSignIn(ownHome, this.deps.platform)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: failed to remove local Antigravity sign-in files: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        const summary = await readAgyHomeTokenSummary(ownHome, this.deps.platform)
        let changed = false
        if (summary.usable) {
          if (!slot.agyTokenPresent) {
            slot.agyTokenPresent = true
            changed = true
          }
          if (slot.signIn !== 'signed-in') {
            slot.signIn = 'signed-in'
            changed = true
          }
          if (summary.email && slot.agyEmail !== summary.email) {
            slot.agyEmail = summary.email
            changed = true
          }
          if (!slot.account) {
            slot.account =
              prevAccount ??
              (summary.email || summary.tierDisplayName
                ? {
                    kind: 'account',
                    label: summary.tierDisplayName ?? '',
                    email: summary.email,
                  }
                : null)
            if (slot.account) changed = true
          }
        } else if (slot.signIn === 'required' && prevSignIn === 'signed-in') {
          slot.signIn = prevSignIn
          slot.account = prevAccount
          slot.agyTokenPresent = prevTokenPresent
          slot.agyEmail = prevEmail
          changed = true
        }
        if (changed) this.emit(slot)
        throw this.agyLocalLogoutError(slot, error, { remoteLogoutSucceeded, remoteLogoutError })
      }
      slot.proxyAuthGuardSeq++
      slot.proxySuppressedAuth = false
      slot.signIn = 'required'
      slot.credentialExpired = false
      slot.account = null
      slot.agyStateEpoch++
      slot.agyTokenPresent = false
      slot.agyEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.signInFile = null
      slot.answeredSignIn = null
      slot.signInAnswered = false
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.clearAntigravityLimitsDeferred(slot)
      this.emit(slot)
      await this.hooks.accountChanged(agentId)
      if (remoteLogoutError !== null) {
        throw this.agyRemoteLogoutError(slot, remoteLogoutError)
      }
      return
    }
    const runtime = await this.ensureReady(agentId)
    if (!runtime.init.capabilities.logout) {
      throw new HostError('agent_unavailable', t('agent.noLogout', { agent: this.name(agentId) }))
    }
    try {
      await runtime.connection.logout()
    } catch (error) {
      throw agentError(error)
    }
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.authenticatedRun = null
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    slot.grokIdentityCache = null
    slot.limits.clear()
    slot.balances = []
    this.clearLimitsError(slot)
    slot.limitsReadAt = 0
    this.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    if (slot.def.id === 'antigravity') {
      slot.agyStateEpoch++
      slot.agyUsesFileStorage = false
      slot.agyEmail = null
      slot.agyAcceptedEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyLimitsReason = null
      slot.limitsUnsupported = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.agyClearedIdentityKey = await this.captureAgyIdentityKey(slot)
    }
    this.emit(slot)
    await this.hooks.accountChanged(agentId)
  }

  private agyLocalLogoutError(
    slot: Slot,
    error: unknown,
    remote: { remoteLogoutSucceeded: boolean; remoteLogoutError: unknown },
  ): HostError {
    const failedPaths =
      error instanceof AgyLocalSignInRemovalError
        ? error.failures.map((failure) => failure.path)
        : []
    const detail =
      error instanceof AgyLocalSignInRemovalError
        ? error.failures
            .map((failure) =>
              failure.code
                ? `${failure.path} (${failure.code})`
                : `${failure.path} (${failure.message})`,
            )
            .join(', ')
        : error instanceof Error
          ? error.message
          : String(error)
    const data = {
      ...(failedPaths.length > 0 ? { failedPaths } : {}),
      remoteLogoutSucceeded: remote.remoteLogoutSucceeded,
    }
    if (remote.remoteLogoutSucceeded) {
      return new HostError(
        'agent_error',
        t('agent.agyLocalLogoutFailedAfterRemote', { agent: slot.name, detail }),
        data,
      )
    }
    if (remote.remoteLogoutError !== null) {
      const remoteError = agentError(remote.remoteLogoutError).message
      return new HostError(
        'agent_error',
        t('agent.agyLocalLogoutFailedWithRemote', { agent: slot.name, remoteError, detail }),
        data,
      )
    }
    return new HostError(
      'agent_error',
      t('agent.agyLocalLogoutFailed', { agent: slot.name, detail }),
      data,
    )
  }

  private agyRemoteLogoutError(slot: Slot, error: unknown): HostError {
    const remoteError = agentError(error).message
    return new HostError(
      'agent_error',
      t('agent.agyRemoteLogoutFailedAfterLocal', { agent: slot.name, remoteError }),
      { localRemoved: true, remoteLogoutSucceeded: false },
    )
  }

  /** Whether Kettu supports explicit local credential cleanup for this slot right now. */
  private canClearCredentials(slot: Slot): boolean {
    return slot.credentialExpired && slot.def.id === 'codebuddy' && !signsInWithKeyOnly(slot.id)
  }

  /**
   * Explicitly removes expired local credential files for an agent (currently default Codebuddy
   * Code) after a 401 failure so the user can sign in cleanly without stale cached credentials.
   */
  async clearCredentials(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy' || signsInWithKeyOnly(agentId)) {
      throw invalidParams(t('agent.noClearCredentials', { agent: slot.name }))
    }
    if (!slot.credentialExpired) {
      throw invalidParams(t('agent.credentialsNotExpired', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    await this.hooks.accountChanged(agentId)
    if (slot.runtime && this.hooks.liveSessions(agentId) === 0) {
      await this.stopProcess(slot)
    }
    const env = this.deps.env.agentEnv(agentId)
    const home = this.openCodeHome(env)
    const { removed } = await clearCodebuddyLocalCredentials({
      env,
      home,
      platform: this.deps.platform,
    })
    this.deps.diagnostics.event(
      agentId,
      'credentials cleared',
      removed.length > 0 ? `${removed.length} file(s)` : 'already absent',
    )
    slot.proxyAuthGuardSeq++
    slot.proxySuppressedAuth = false
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.accountRefused = false
    slot.limits.clear()
    slot.balances = []
    this.clearLimitsError(slot)
    slot.limitsReadAt = 0
    this.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    this.emit(slot)
  }

  /** Starts an in-app `agy acp --login` flow for an Antigravity agent and returns its Google OAuth URL. */
  async startAntigravityLogin(agentId: AgentId): Promise<{ url: string }> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    await this.detectAll()
    await slot.h.binaryVersionAsked
    const detection = slot.h.detection
    if (!detection || detection.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notInstalled', { agent: slot.name }),
      )
    }
    const ownHome = this.ownHome(slot)
    const version = this.programVersion(slot.h, detection.spec)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (ownHome && slot.added?.sharedConfig) {
      await ensureSharedAgyConfig(ownHome, { platform: this.deps.platform })
    }
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const program = this.binaryProgram(slot)
    const geminiDir = ownHome ? p.join(ownHome, '.gemini') : null
    return await this.agyLogin.start({
      agentId,
      program,
      geminiDir,
      env: this.startEnv(slot),
      platform: this.deps.platform,
    })
  }

  /** Completes an in-app `agy acp --login` flow by delivering the authorization code or callback URL. */
  async finishAntigravityLogin(agentId: AgentId, code: string): Promise<{ email: string | null }> {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    const ownHome = this.ownHome(slot)
    const prevClearedKey = slot.agyClearedIdentityKey
    if (!ownHome && !slot.agyClearedIdentityKey) {
      slot.agyClearedIdentityKey = await this.captureAgyIdentityKey(slot)
    }
    try {
      await this.agyLogin.finish(agentId, code)
    } catch (error) {
      slot.agyClearedIdentityKey = prevClearedKey
      throw error
    }
    if (ownHome) {
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await rm(p.join(ownHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'), {
        force: true,
      }).catch(() => {})
    }
    await this.releaseAfterAntigravitySwitch(slot)
    this.resetAntigravityAccountCache(slot, 'signed-in')
    await this.syncAntigravityIdentity(slot)
    if (slot.agyPlanNeedsRefresh || !slot.account?.label || !slot.account?.email) {
      await this.probeAntigravityPlan(slot, { allowShrink: true })
    }
    this.acceptSharedAccount(slot)
    this.emit(slot)
    this.hooks.signedIn(agentId)
    if (this.hasLimits(agentId)) {
      this.refreshLimits(agentId, { force: true, probePlan: false }).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
        )
      })
    }
    return { email: slot.account?.email ?? slot.agyEmail }
  }

  /** Clears cached Antigravity account/plan/limits fields before re-reading fresh sign-in state. */
  private resetAntigravityAccountCache(slot: Slot, signIn?: AgentStatus['signIn']): void {
    slot.accountRefused = false
    slot.credentialExpired = false
    if (signIn !== undefined) slot.signIn = signIn
    slot.agyStateEpoch++
    slot.agyUsesFileStorage = false
    slot.account = null
    slot.agyEmail = null
    slot.answeredSignIn = null
    slot.signInAnswered = false
    slot.agyPlanNeedsRefresh = true
    slot.agyOptionsAllowShrink = false
    slot.agyStaleCatalogProbedSignature = null
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.clearAntigravityLimitsDeferred(slot)
    this.clearLimitsError(slot)
    this.resetLimitsBackoff(slot)
  }

  /** Cancels an active in-app `agy acp --login` process for `agentId`. */
  cancelAntigravityLogin(agentId: AgentId): void {
    this.agyLogin.cancel(agentId)
  }

  /** Probes an existing folder for Antigravity OAuth tokens, config and sessions. */
  async probeAntigravityFolder(folder: string): Promise<AgyFolderProbe> {
    return await probeAntigravityFolder(folder, this.deps.platform)
  }

  // Status.

  /**
   * The resolved executable for a binary harness: the active launch's program when running, else
   * detection's resolved CLI or spec executable, falling back to the display command.
   */
  private binaryProgram(slot: Slot): string {
    const running = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
    if (running && slot.def.launch.kind === 'binary') {
      return running.program ?? running.command
    }
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const resolved = binaryProgramOf(slot.def, detection)
      if (resolved) return resolved
    }
    return slot.h.binaryProgram ?? this.display(slot).command
  }

  private display(slot: Slot): CommandWords {
    const detection = slot.h.detection
    if (detection?.state === 'available') {
      const spec = slot.state === 'ready' || slot.state === 'starting' ? slot.launchSpec : null
      const shown = spec ?? detection.spec
      if (shown) return shown.display
    }
    const override = this.deps.settings().agents[slot.def.id]?.binaryPath ?? null
    return displayCommand(
      slot.def,
      this.deps.nodeRuntime,
      override,
      this.deps.adaptersDir,
      this.deps.sessionRouterPath ?? null,
      this.versionChoice(slot.h)?.wanted ?? null,
    )
  }

  /**
   * The agent's own folder, which Kettu sets in its harness's variable or flag: an added agent's,
   * or one a default agent was given before agents could be added; null at the harness's default.
   */
  private chosenFolder(slot: Slot): string | null {
    if (!carriesAgents(slot.def)) return null
    if (slot.added) return slot.added.configDir
    if (!slot.def.configVariable) return null
    return this.deps.settings().agents[slot.def.id]?.configDir ?? null
  }

  /**
   * The home folder of an agent whose harness moves its folder with a flag, for its commands that
   * take none: its own folder; null for the user's home folder.
   */
  private ownHome(slot: Slot): string | null {
    return slot.def.configFlag ? this.chosenFolder(slot) : null
  }

  /** The launch's words with the flag that gives the process the agent's own folder, if any. */
  private folderArgs(slot: Slot): string[] {
    const home = this.ownHome(slot)
    const flag = slot.def.configFlag
    if (!home || !flag) return []
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    return [flag.flag, paths.join(home, flag.under)]
  }

  /** Whether Kettu's MCP server is on for this agent, from the settings. */
  private kettuOn(agentId: AgentId): boolean {
    return !this.deps.settings().mcp.kettu.off.includes(agentId)
  }

  // API keys.

  /** 旧版按智能体独立填写的 API Key 迁移至统一模型服务商库后，清除历史标记位。 */
  clearLegacyApiKeyFlag(agentId: AgentId): void {
    const slot = this.slots.get(agentId)
    if (!slot || !slot.apiKey) return
    slot.apiKey = false
    this.remember()
    this.emit(slot)
  }

  /**
   * 为厂商专属智能体（DeepSeek Harness、Codebuddy Code、GLM Agent）写入独立 API Key。
   * Claude Code 与 Codex 统一使用模型服务商库管理。
   */
  async setApiKey(agentId: AgentId, input: ApiKeyInput): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    const wasRequired = slot.signIn === 'required'
    const checked = checkApiKey(input)
    if (slot.def.id === 'deepseek') {
      await writeDshKey(this.dshFolder(slot), checked.key)
    } else if (slot.def.id === 'codebuddy') {
      await writeCodebuddyKey(this.settingsFile(slot), checked)
    } else if (slot.def.id === 'glm') {
      await writeGlmKey(this.glmCredentialsPath(slot), checked.key)
    } else {
      throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    }
    this.deps.diagnostics.event(agentId, 'api key', 'set')
    slot.apiKey = true
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
  }

  /** 清理通过 `setApiKey` 为厂商专属智能体写入的 API Key。 */
  async clearApiKey(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    if (slot.def.id === 'deepseek') await clearDshKey(this.dshFolder(slot))
    else if (slot.def.id === 'codebuddy') await clearCodebuddyKey(this.settingsFile(slot))
    else if (slot.def.id === 'glm') await clearGlmKey(this.glmCredentialsPath(slot))
    else throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    this.deps.diagnostics.event(agentId, 'api key', 'cleared')
    slot.apiKey = false
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot)
  }

  async agentEnvChanged(agentId: AgentId): Promise<void> {
    const slot = this.registeredSlot(agentId)
    const wasRequired = slot.signIn === 'required'
    const key = slot.def.keySignIn
    slot.keySignInPending =
      key !== undefined && this.deps.envKeyIsSet?.(agentId, key.variable) === true
    // The next start signs in with the key, so a Google plan shown before no longer holds.
    if (slot.keySignInPending) slot.answeredSignIn = null
    if (slot.def.id === 'antigravity') this.decideSignIn(slot)
    await this.credentialsChanged(slot)
    if (slot.def.id === 'opencode' && slot.runtime) {
      const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(slot.id)
      if (activeCount === 0) {
        if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
          await this.hooks.dropPrepared(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) === 0) {
          await this.stopProcess(slot)
        } else {
          slot.openCodeRestartPending = true
        }
      } else {
        slot.openCodeRestartPending = true
      }
    }
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
    if (slot.def.id === 'claude-code') await this.syncClaudeConfiguredAccount(slot)
    if (slot.def.id === 'codex') await this.syncCodexConfiguredAccount(slot)
  }

  /**
   * 内置或托管 Skills 变更后刷新 OpenCode 进程环境变量：空闲时立即回收以重新加载
   * `OPENCODE_CONFIG_CONTENT` 中的最新技能目录，有活跃会话时延后至空闲回收。
   */
  async openCodeSkillsChanged(): Promise<void> {
    for (const slot of this.slots.values()) {
      if (slot.def.id !== 'opencode' || !slot.runtime) continue
      const activeCount = (this.hooks.activeSessions ?? this.hooks.liveSessions)(slot.id)
      if (activeCount === 0) {
        if (this.hooks.liveSessions(slot.id) > 0 && this.hooks.dropPrepared) {
          await this.hooks.dropPrepared(slot.id)
        }
        if (this.hooks.liveSessions(slot.id) === 0) {
          await this.stopProcess(slot)
        } else {
          slot.openCodeRestartPending = true
        }
      } else {
        slot.openCodeRestartPending = true
      }
    }
  }

  private glmCredentialsPath(slot: Slot): string {
    return glmCredentialsFile(this.deps.env.agentEnv(slot.id), os.homedir(), this.deps.platform)
  }

  /**
   * Reads GLM Agent's sign-in state from `Z_AI_API_KEY` or `credentials.json` without launching
   * the process. Stops an idle running process when credentials change so the next turn uses them.
   */
  private async readGlmSignIn(
    slot: Slot,
    options?: { afterSignIn?: boolean; wasRequired?: boolean },
  ): Promise<void> {
    const env = this.deps.env.agentEnv(slot.id)
    const hasEnvKey = this.deps.envKeyIsSet?.(slot.id, GLM_API_KEY_VAR) === true
    const state = await readGlmSignInState({
      env,
      home: os.homedir(),
      platform: this.deps.platform,
      hasEnvKey,
    })
    const prevFileKey = slot.apiKey
    const prevSignIn = slot.signIn
    slot.apiKey = state.fileKey
    if (
      (options?.afterSignIn || prevFileKey !== state.fileKey) &&
      slot.runtime &&
      this.hooks.liveSessions(slot.id) === 0
    ) {
      await this.stopProcess(slot)
    }
    if (state.signedIn) {
      this.setAccount(slot, { kind: 'api_key', label: t('glm.account.apiKey'), email: null })
      if (options?.wasRequired && prevSignIn !== 'required') {
        this.hooks.signedIn(slot.id)
      }
    } else {
      this.signedOut(slot, { localOnly: true })
    }
  }

  /**
   * 零解密探测 ZCode 的 OAuth/个人配置登录态，并在多账号隔离目录首次登录前排他初始化受管密钥文件。
   */
  private async readZCodeSignIn(slot: Slot): Promise<void> {
    const { env, home, platform } = this.zcodeConfigContext(slot)
    await ensureZCodeIsolatedSecret({
      env,
      home,
      platform,
    }).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `${slot.name}: isolated credential secret setup failed: ${(error as Error).message}`,
      )
    })
    const credsFile = zcodeCredentialsFile(env, home, platform)
    const kettuDir = path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
    const cacheFile = zcodeAccountCacheFile(kettuDir, credsFile, platform)
    const state = await inspectZCodeSignIn({
      env,
      home,
      platform,
      cacheFile,
    })
    if (state.signedIn && state.account) {
      this.setAccount(slot, state.account)
    } else {
      this.signedOut(slot, { localOnly: true })
    }
  }

  /**
   * Signs in with the key Kettu keeps once it changed: the agent reads it from its environment
   * only when asked to sign in with it. A failure is logged and leaves the sign-in to the user.
   */
  private async signInWithKey(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    env: Env,
  ): Promise<void> {
    const key = slot.def.keySignIn
    if (!key || !slot.keySignInPending) return
    if (!getEnv(env, key.variable, this.deps.platform)) return
    if (!init.authMethods.some((method) => method.id === key.method)) return
    slot.keySignInPending = false
    try {
      await connection.authenticate(key.method, {
        openLink: () => {},
        signal: AbortSignal.timeout(this.timings.initializeMs),
      })
      slot.signIn = 'signed-in'
      slot.credentialExpired = false
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${slot.name}: signing in with its key failed: ${(error as Error).message}`,
      )
    }
  }

  // Claude Code's common settings.

  /**
   * Whether `agentId` can offer Full access on this host right now. Claude Code disables
   * `bypassPermissions` when running as root unless `IS_SANDBOX=1` is set in its environment;
   * Antigravity depends on the initialized session router flag.
   */
  offersFullAccess(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return false
    if (harness === 'claude-code') {
      const slot = this.slots.get(agentId)
      const live = slot?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
      return allowsBypassPermissions(slot ? this.startEnv(slot) : this.deps.env.agentEnv(agentId))
    }
    if (harness === 'antigravity') {
      const live = this.slots.get(agentId)?.runtime?.connection
      if (live?.offersFullAccess) return live.offersFullAccess()
    }
    return true
  }

  /**
   * The permission mode a new session of `agentId` opens with in `cwd` when Settings > Agents sets
   * none, or null for an unranked harness. For Claude Code and Codex this prefers the live
   * connection's config resolution and falls back to reading their settings files from disk.
   */
  async defaultMode(agentId: AgentId, cwd: string | null): Promise<string | null> {
    const harness = harnessOf(agentId)
    if (!isRanked(harness)) return null
    if (harness === 'pi' && !piPermissionModesEnabled(this.deps.settings())) return null
    if (harness === 'codex') {
      const slot = this.slots.get(agentId)
      if (!slot) return harnessDefaultMode(harness)
      const live = slot.runtime?.connection
      if (live?.defaultMode && cwd !== null) {
        try {
          return await live.defaultMode(cwd)
        } catch {
          // Fall through to reading config.toml from disk.
        }
      }
      try {
        const env = this.openCodeEnv(slot)
        return await readCodexDefaultMode(env, {
          platform: this.deps.platform,
          home: this.openCodeHome(env),
        })
      } catch {
        return harnessDefaultMode(harness)
      }
    }
    if (harness !== 'claude-code') return harnessDefaultMode(harness)
    const slot = this.slots.get(agentId)
    if (!slot) return harnessDefaultMode(harness)
    const live = slot.runtime?.connection
    if (live?.defaultMode && cwd !== null) {
      try {
        return await live.defaultMode(cwd)
      } catch {
        // Fall through to reading settings from disk.
      }
    }
    try {
      return await readClaudeDefaultMode(
        this.settingsFile(slot),
        cwd,
        this.offersFullAccess(agentId),
      )
    } catch {
      return harnessDefaultMode(harness)
    }
  }

  /** A Claude Code agent's auto-compact windows and prompt cache duration, from its settings file. */
  async claudeSettings(agentId: AgentId, listed: readonly ListedModel[]): Promise<ClaudeSettings> {
    const slot = this.claudeSlot(agentId)
    await this.detectAll()
    return readClaudeSettings(this.settingsFile(slot), listed)
  }

  /** Writes one of them into the settings file; a session opened later reads it. */
  async setClaudeSetting(agentId: AgentId, change: ClaudeSettingChange): Promise<void> {
    const slot = this.claudeSlot(agentId)
    await this.detectAll()
    await writeClaudeSetting(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'claude setting', change.setting)
  }

  private claudeSlot(agentId: AgentId): Slot {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'claude-code') {
      throw invalidParams(t('agent.noSettings', { agent: slot.def.name }))
    }
    return slot
  }

  // When an agent's harness compacts on its own.

  /** The agent's auto-compact setting, from its harness's own configuration. */
  async autoCompact(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<AutoCompactSettings> {
    return readAutoCompact(await this.compactPlace(agentId, config, codex))
  }

  /** Writes one value there; a session opened later reads it. */
  async setAutoCompact(
    agentId: AgentId,
    change: AutoCompactChange,
    codex: () => Promise<CodexRequest>,
  ): Promise<void> {
    await writeAutoCompact(await this.compactPlace(agentId, undefined, codex), change)
    this.deps.diagnostics.event(agentId, 'auto-compact', change.model === null ? 'all' : 'model')
  }

  private async compactPlace(
    agentId: AgentId,
    config: readonly ConfigOption[] | undefined,
    codex: () => Promise<CodexRequest>,
  ): Promise<CompactPlace> {
    const slot = this.registeredSlot(agentId)
    if (!takesAutoCompact(agentId)) {
      throw invalidParams(t('agent.noAutoCompact', { agent: slot.def.name }))
    }
    await this.detectAll()
    return {
      harness: slot.def.id,
      file: slot.def.id === 'codex' ? '' : await this.existingSettingsFile(slot),
      version: this.status(agentId).version,
      config,
      codex,
    }
  }

  // Codebuddy Code's site.

  /** A Codebuddy Code agent's site, from its settings file, and the shell variables over it. */
  async codebuddySettings(agentId: AgentId): Promise<CodebuddySettings> {
    const slot = this.codebuddySlot(agentId)
    await this.detectAll()
    const env = this.deps.env.agentEnv(slot.id)
    return {
      ...(await readCodebuddySite(this.settingsFile(slot))),
      shellOverrides: shellOverrides((name) => getEnv(env, name, this.deps.platform)),
    }
  }

  /** Writes the site into the settings file; the next start of the agent talks to it. */
  async setCodebuddySite(agentId: AgentId, change: CodebuddySiteChange): Promise<void> {
    const slot = this.codebuddySlot(agentId)
    await this.detectAll()
    await writeCodebuddySite(this.settingsFile(slot), change)
    this.deps.diagnostics.event(agentId, 'codebuddy site', change.site)
    await this.credentialsChanged(slot)
  }

  private codebuddySlot(agentId: AgentId): Slot {
    const slot = this.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy') {
      throw invalidParams(t('agent.noSite', { agent: slot.def.name }))
    }
    return slot
  }

  /** The agent's dsh home, where its `.credentials.yaml` lives. */
  private dshFolder(slot: Slot): string {
    const folder = this.configFolder(slot.id)
    if (!folder) throw new Error(t('agent.noConfigFolder', { agent: slot.name }))
    return folder
  }

  /** The first of the agent's settings files that exists, else the one it reads first. */
  private async existingSettingsFile(slot: Slot): Promise<string> {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const candidates =
      configLocations(
        slot.def.id,
        (name) => getEnv(env, name, platform),
        os.homedir(),
        platform,
        this.chosenFolder(slot),
      ).find((location) => location.id === 'settings')?.candidates ?? []
    for (const file of candidates) {
      if (
        await stat(file).then(
          (info) => info.isFile(),
          () => false,
        )
      )
        return file
    }
    if (!candidates[0]) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return candidates[0]
  }

  /** The agent's settings file, where Claude Code reads the variables of its `env`. */
  private settingsFile(slot: Slot): string {
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(slot.id)
    const file = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      this.chosenFolder(slot),
    ).find((location) => location.id === 'settings')?.candidates[0]
    if (!file) throw new Error(t('agent.noSettingsFile', { agent: slot.name }))
    return file
  }

  /** The account and limits belong to the old credentials; idle sessions and process go with them. */
  private async credentialsChanged(slot: Slot): Promise<void> {
    slot.account = null
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    slot.providersReadAt = 0
    slot.providersNextReadAt = 0
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.resetLimitsBackoff(slot)
    this.clearLimitsError(slot)
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    slot.signIn = 'unknown'
    slot.credentialExpired = false
    await this.hooks.accountChanged(slot.id)
    if (slot.runtime && this.hooks.liveSessions(slot.id) === 0) await this.stopProcess(slot)
    this.emit(slot)
  }

  /** The configuration folder `env` gives the agent; null for an agent whose folder is fixed. */
  private configIn(slot: Slot, env: Env): RunningConfig | null {
    if (!carriesAgents(slot.def)) return null
    const { platform } = this.deps
    const chosen = this.chosenFolder(slot)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
      chosen,
    )
    const folder = locations.find((location) => location.id === 'folder')?.candidates[0]
    return folder === undefined ? null : { folder, chosen }
  }

  private running(slot: Slot): boolean {
    return slot.state === 'ready' || slot.state === 'starting'
  }

  /** The configuration folder of the agent's running process; null while none runs. */
  runningConfig(agentId: AgentId): RunningConfig | null {
    const slot = this.slots.get(agentId)
    return slot && this.running(slot) ? slot.launchConfig : null
  }

  /** The configuration folder the environment gives the harness, without an agent's own. */
  environmentConfig(agentId: AgentId): string | null {
    const slot = this.slots.get(agentId)
    if (!slot?.def.configVariable) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv()
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      os.homedir(),
      platform,
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** What a terminal sign-in runs: the command the agent names, or its launch command. */
  /** Shell syntax expected by the built-in terminal on this host (posix for Git Bash on Windows). */
  private terminalShellKind(): ShellKind {
    const { platform } = this.deps
    const configured =
      this.deps.settings().terminalShellPath ??
      (platform === 'win32' ? this.deps.env.get('SHELL') : null)
    return shellKindForPath(configured, platform)
  }

  /**
   * Launch args with trailing ACP launch flags (and any per-session router prefix) removed,
   * leaving only the runner/entry script arguments for invoking subcommands such as `login`.
   */
  private launchBaseArgs(slot: Slot, display: CommandWords): string[] {
    const { launch } = slot.def
    const launched =
      launch.kind === 'package'
        ? (launch.args ?? [])
        : launch.kind === 'binary' || launch.kind === 'uvx'
          ? launch.args
          : []
    let args = [...display.args]
    if (
      launched.length > 0 &&
      args.length >= launched.length &&
      launched.every((word, index) => args[args.length - launched.length + index] === word)
    ) {
      args = args.slice(0, args.length - launched.length)
    }
    if (
      launch.kind === 'package' &&
      launch.perSession &&
      this.deps.sessionRouterPath &&
      args[0] === this.deps.sessionRouterPath
    ) {
      // Router prefix is `[sessionRouterPath, ...sessionFlagArgs, node]` followed by the entry.
      args = args.length > 1 ? [args[args.length - 1]!] : []
    }
    return args
  }

  private signInCommand(
    slot: Slot,
    display: CommandWords,
    method: AuthMethodInfo,
    folderEnv: Record<string, string>,
    folderArgs: readonly string[],
  ): string {
    const env = { ...display.env, ...method.env, ...folderEnv }
    // ZCode Desktop 自带 CLI 在默认 display.env 中写入了默认个人配置路径，多账号隔离终端登录时需指向隔离目录。
    if (
      slot.def.id === 'zcode' &&
      folderEnv.ZCODE_DATA_BASE_DIR &&
      display.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] &&
      !method.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    ) {
      env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
        folderEnv,
        os.homedir(),
        this.deps.platform,
      )
    }
    const terminalShell = this.terminalShellKind()
    if (slot.def.id === 'kimi' && method.id === 'login') {
      return formatCommand(
        { command: display.command, args: [display.args[0], '--login'], env },
        this.deps.platform,
        terminalShell,
      )
    }
    if (method.command) {
      const { platform } = this.deps
      const baseArgs = this.launchBaseArgs(slot, display)
      const reportsBareNode =
        isNodeBinary(method.command, platform) ||
        (slot.def.launch.kind === 'package' &&
          baseArgs.length > 0 &&
          sameCommandPath(method.command, display.command, platform))
      if (reportsBareNode) {
        const firstArg = method.args[0]
        const entry = baseArgs.at(-1)
        const alreadyHasScript = Boolean(
          firstArg &&
          ((entry && sameCommandPath(firstArg, entry, platform)) ||
            isNodeScriptArg(firstArg, platform)),
        )
        // Package harnesses launched via Node may report `process.execPath` (node) in
        // `_meta["terminal-auth"]`, dropping their entry script; fall back to launch command + script.
        if (
          !alreadyHasScript &&
          !(isNodeBinary(display.command, platform) && baseArgs.length === 0)
        ) {
          return formatCommand(
            { command: display.command, args: [...baseArgs, ...method.args], env },
            platform,
            terminalShell,
          )
        }
      }
      return formatCommand(
        { command: method.command, args: method.args, env },
        platform,
        terminalShell,
      )
    }
    return formatCommand(
      { command: display.command, args: [...display.args, ...method.args, ...folderArgs], env },
      this.deps.platform,
      terminalShell,
    )
  }

  status(agentId: AgentId): AgentStatus {
    const slot = this.slot(agentId)
    const { h } = slot
    const officialDisabled = this.isOfficialDisabled(slot.id)
    // Signed in with an API key or a cloud project, an Antigravity agent has no plan to read.
    const consoleSignIn =
      slot.def.id === 'antigravity' &&
      slot.signInMethod !== null &&
      !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
    const agyLimitsReason =
      slot.def.id === 'antigravity' && slot.limits.size === 0 && slot.balances.length === 0
        ? slot.agyLimitsReason
        : null
    const adminManagedLimits = agyLimitsReason === 'administrator-managed'
    const limitsReason = consoleSignIn
      ? 'console-managed'
      : (agyLimitsReason ?? slot.def.limitsReason)
    const platform = this.deps.platform
    const display = this.display(slot)
    const init = slot.init
    const config = this.configIn(slot, this.deps.env.agentEnv(agentId))
    const active = this.running(slot) ? slot.launchConfig : null
    // The sign-in runs in a terminal without the folder, so its command carries the one in use.
    const signInFolder = (active ?? config)?.chosen
    const folderEnv: Record<string, string> = signInFolder
      ? folderEnvOf(slot.def, signInFolder)
      : {}
    const folderArgs = this.folderArgs(slot)
    if (folderArgs.length > 0) Object.assign(folderEnv, slot.def.addedEnv)
    // An added agent that signs in only with its key offers none of the agent's own methods.
    const declared = signsInWithKeyOnly(agentId) ? [] : (init?.authMethods ?? [])
    // Mistral Vibe offers its browser sign-in twice, under one name, once the client takes its page.
    const delegates = declared.some((method) => method.id === DELEGATED_SIGN_IN)
    const shown = declared.filter(
      (method) =>
        !slot.def.terminalLogins?.some((login) => login.replaces?.includes(method.id)) &&
        (!delegates || method.id !== 'browser-auth') &&
        !(slot.def.id === 'grok' && method.id === GROK_CACHED_SIGN_IN) &&
        // glm-acp-agent's `z-ai-api-key` authenticate() is a no-op and `z_ai_api_key` is handled
        // directly through GLM's credentials.json API key row and `--setup` terminal command.
        !(slot.def.id === 'glm' && (method.id === 'z-ai-api-key' || method.id === 'z_ai_api_key')),
    )
    const authMethods: AgentAuthMethod[] = shown.map((method) => ({
      id: method.id,
      // Grok names its browser sign-in just "Grok"; its description says what the button does.
      name: slot.def.id === 'grok' && method.description ? method.description : method.name,
      ...(method.description ? { description: method.description } : {}),
      type: method.type,
      ...(method.type === 'agent' && handsOverPage(slot.def, method.id) ? { delegated: true } : {}),
      ...(method.type === 'env' && method.envVars
        ? {
            envVars: method.envVars.map((variable) => ({
              ...variable,
              set: this.deps.envKeyIsSet?.(agentId, variable.name) ?? false,
            })),
          }
        : {}),
      ...(method.type === 'terminal'
        ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
        : {}),
    }))
    const { keySignIn, terminalSignIn } = slot.def
    if (keySignIn) {
      const method = authMethods.find((item) => item.id === keySignIn.method)
      if (method) {
        method.type = 'env'
        method.envVars = [
          {
            name: keySignIn.variable,
            optional: false,
            set: this.deps.envKeyIsSet?.(agentId, keySignIn.variable) ?? false,
          },
        ]
      }
    }
    if (terminalSignIn && this.has(agentId)) {
      const replaced = authMethods.filter((item) => terminalSignIn.replaces.includes(item.id))
      // agy 1.5.9 declares its terminal sign-in itself to a client that runs one; it goes first.
      const own = authMethods.find((item) => item.type === 'terminal')
      const kept = authMethods.filter((item) => !replaced.includes(item) && item !== own)
      // The program's own sign-in takes no folder flag, so an agent with a folder of its own would
      // sign the default agent in; such an agent signs in only through the one its launch declares.
      const terminalShell = this.terminalShellKind()
      const terminal: AgentAuthMethod | null =
        own ??
        (replaced.length > 0 && folderArgs.length === 0
          ? {
              id: `${slot.def.id}-terminal-login`,
              name: replaced.map((item) => item.name).join(' / '),
              type: 'terminal',
              command: formatCommand({ ...display, args: [] }, platform, terminalShell),
            }
          : null)
      authMethods.splice(0, authMethods.length, ...(terminal ? [terminal] : []), ...kept)
    }
    const terminalShell = this.terminalShellKind()
    if (
      slot.def.terminalLogins &&
      this.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      h.detection?.state === 'available'
    ) {
      const logins: AgentAuthMethod[] = slot.def.terminalLogins
        .filter((login) => !authMethods.some((item) => item.id === login.id))
        .map((login) => ({
          id: login.id,
          name: t(login.name),
          description: t(login.description),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [...login.args],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        }))
      authMethods.unshift(...logins)
    }
    if (
      slot.def.id === 'claude-code' &&
      this.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      authMethods.length === 0 &&
      h.detection?.state === 'available'
    ) {
      // Expose terminal login before Claude's SDK connection initializes (including right after
      // native binary installation when the SDK package has not been downloaded yet).
      const env = this.deps.env.agentEnv(agentId)
      const cliVar = slot.def.cli?.variable
      const cliCommand =
        (this.running(slot) ? slot.launchSpec?.cli : null)?.trim() ||
        h.detection.spec?.cli?.trim() ||
        h.detection.cli?.path?.trim() ||
        (cliVar ? getEnv(env, cliVar, platform)?.trim() : undefined) ||
        slot.def.cli?.command ||
        'claude'
      for (const method of claudeAuthMethods(env, cliCommand, platform)) {
        authMethods.push({
          id: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          type: method.type,
          ...(method.type === 'terminal'
            ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
            : {}),
        })
      }
    }
    if (slot.def.id === 'gemini' && this.has(agentId) && authMethods.length === 0) {
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push(
        {
          id: 'gemini-terminal-login',
          name: t('agent.signIn.terminal'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: display.args.slice(0, display.args.length - launched.length) },
            platform,
            terminalShell,
          ),
        },
        {
          id: 'gemini-api-key',
          name: 'Gemini API Key',
          type: 'env',
          envVars: [
            {
              name: 'GEMINI_API_KEY',
              optional: false,
              set: this.deps.envKeyIsSet?.(agentId, 'GEMINI_API_KEY') ?? false,
            },
          ],
        },
      )
    }
    if (slot.def.id === 'qwen' && this.has(agentId)) {
      // Kettu's own copy runs as node and its script, which stays; only the launch words go.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'qwen-terminal-login',
        name: t('agent.signIn.subscription'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: display.args.slice(0, display.args.length - launched.length) },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'grok' && this.has(agentId)) {
      // Its browser sign-in opens on this computer; a device code also signs in from elsewhere.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'grok-device-login',
        name: t('agent.signIn.deviceCode'),
        type: 'terminal',
        command: formatCommand(
          {
            ...display,
            args: [
              ...display.args.slice(0, display.args.length - launched.length),
              'login',
              '--device-auth',
            ],
          },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'cursor' && this.has(agentId)) {
      // Its own method only uses a sign-in made with its CLI, which runs in a terminal.
      authMethods.push({
        id: 'cursor-terminal-login',
        name: t('agent.signIn.terminal'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: [...display.args.filter((arg) => arg !== 'acp'), 'login'] },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'kilo') {
      const method = authMethods.find((item) => item.type === 'terminal')
      if (method) {
        method.command = formatCommand(
          { ...display, args: ['auth', 'login'] },
          platform,
          terminalShell,
        )
      }
    }
    if (slot.def.id === 'opencode' && this.has(agentId)) {
      authMethods.push({
        id: 'opencode-login',
        name: 'OpenCode login',
        type: 'terminal',
        command: formatCommand({ ...display, args: ['auth', 'login'] }, platform, terminalShell),
      })
    }
    if (slot.def.id === 'glm' && this.has(agentId)) {
      // Offer `--setup` in a terminal once an executable launch spec is available; always offer the
      // Settings API key entry so sessions and Settings › Agents work even before first install.
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        authMethods.push({
          id: 'glm-setup',
          name: t('glm.auth.setup'),
          description: t('glm.auth.setupDescription'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: [...display.args, '--setup'] },
            platform,
            terminalShell,
          ),
        })
      }
      authMethods.push({
        id: 'glm-api-key',
        name: t('glm.auth.apiKey'),
        description: t('glm.auth.apiKeyDescription'),
        type: 'env',
        envVars: [],
      })
    }
    if (slot.def.id === 'zcode' && this.has(agentId) && authMethods.length === 0) {
      // 未启动连接前也提前暴露托管 OAuth（Z.AI / BigModel）与终端回退命令，便于在设置页直接一键登录。
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        for (const method of zcodeAuthMethods()) {
          authMethods.push({
            id: method.id,
            name: method.name,
            ...(method.description ? { description: method.description } : {}),
            type: method.type,
            ...(method.type === 'agent' && handsOverPage(slot.def, method.id)
              ? { delegated: true }
              : {}),
            ...(method.type === 'terminal'
              ? { command: this.signInCommand(slot, display, method, folderEnv, folderArgs) }
              : {}),
          })
        }
      }
    }
    if (
      slot.def.id === 'pi' &&
      this.has(agentId) &&
      !authMethods.some((method) => method.type === 'terminal')
    ) {
      // 未启动连接前也提前暴露终端配置入口，避免 slot.init 为空时设置页和会话页的登录/添加厂商按钮消失。
      const runnable =
        h.detection?.state === 'available' && (h.detection.spec !== null || this.running(slot))
      if (runnable) {
        authMethods.push({
          id: PI_SIGN_IN_METHOD,
          name: t('pi.auth.terminal'),
          description: t('pi.auth.terminalDescription'),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        })
      }
    }
    const harnessSettings = this.deps.settings().agents[slot.def.id]
    const disabled = this.isDisabled(agentId)
    const uninstalled = harnessSettings?.uninstalled === true
    const capabilities =
      init?.capabilities ?? rememberedCapabilities(slot, { disabled, uninstalled })
    const { launch } = slot.def
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const quiet = !this.updateChecksOn()
    const hidden = quiet && !this.checkedByHand
    const update = hidden ? null : this.updateOf(h)
    const installed = detection?.state === 'available' ? detection.release : undefined
    const color = slot.added ? agentColor(this.deps.settings().addedAgents, slot.id) : null
    // One too old to run needs its update, whether or not newer versions are looked for.
    const cliVersion =
      hidden && detection?.cli?.problem?.kind !== 'too-old' ? null : this.cliUpdateVersion(h)
    const cliCommand = cliVersion ? (this.cliCommands.get(h) ?? null) : null
    const own = this.ownProgram(h, init?.version ?? null)
    const replaces = this.replacesInstall(h)
    const program = programOf(slot.def)
    const cliCommandName =
      slot.def.cli?.command ?? own?.command ?? (replaces ? program?.command : undefined)
    const unused = detection?.unused
    const resolvedVersion =
      (this.running(slot) ? init?.version : null) ??
      detection?.cli?.version ??
      h.binaryVersion ??
      init?.version ??
      installed?.version ??
      null
    const protocolVersion =
      resolvedVersion ??
      (launch.kind === 'package'
        ? ((adapter?.current ?? adapter?.fallback)?.version ??
          (detection?.state === 'available' ? (detection.spec?.version ?? null) : null))
        : null)
    const activeProtocol = protocolFor(
      slot.def,
      this.deps,
      slot.protocol ??
        preferredProtocol(slot.def, protocolVersion, this.programRule(h), slot.preferredFailed),
    )
    const reportedProtocol =
      slot.protocol !== null ||
      this.deps.protocols?.[slot.def.id] !== undefined ||
      !slot.def.preferred ||
      protocolVersion !== null
        ? activeProtocol
        : null
    const agyOwnHome = slot.def.id === 'antigravity' ? this.ownHome(slot) : null
    const isolation: AgyIsolationInfo | undefined =
      slot.def.id === 'antigravity'
        ? (() => {
            const p = platform === 'win32' ? path.win32 : path.posix
            const loginLine: CommandLine = {
              command: display.command,
              args: [
                'acp',
                '--login',
                ...(agyOwnHome ? ['--gemini-dir', p.join(agyOwnHome, '.gemini')] : []),
              ],
              ...(agyOwnHome ? { env: { [AGY_FILE_TOKEN_ENV]: '1' } } : {}),
            }
            const terminalCommand = agyOwnHome
              ? formatCommand(
                  {
                    command: display.command,
                    args: [],
                    env: {
                      [AGY_FILE_TOKEN_ENV]: '1',
                      ...(platform === 'win32'
                        ? { USERPROFILE: agyOwnHome }
                        : { HOME: agyOwnHome }),
                    },
                  },
                  platform,
                  terminalShell,
                )
              : null
            return {
              mode: agyOwnHome ? 'file' : 'keychain',
              supported: resolvedVersion === null ? true : supportsAgyIsolation(resolvedVersion),
              minVersion: AGY_ISOLATION_MIN_VERSION,
              sharedConfig: slot.added?.sharedConfig === true,
              tokenPresent: agyOwnHome ? slot.agyTokenPresent : slot.signIn === 'signed-in',
              terminalCommand,
              loginCommands: {
                posix: formatCommandForShell(loginLine, 'posix'),
                powershell: formatCommandForShell(loginLine, 'powershell'),
                cmd: formatCommandForShell(loginLine, 'cmd'),
              },
            }
          })()
        : undefined
    const forkSession =
      capabilities !== undefined
        ? (capabilities.forkSession ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsFork(resolvedVersion)
    const forkAtMessage =
      capabilities !== undefined
        ? (capabilities.forkAtMessage ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsForkAtMessage(resolvedVersion)
    // Keep fallback enabled on Antigravity so cached pre-1.5.28 replies without messageId still fork.
    const forkAtMessageFallback = slot.def.id === 'antigravity' && forkSession
    const rewind =
      init?.capabilities !== undefined
        ? init.capabilities.rewind === true
        : (capabilities?.rewind ?? false) ||
          (slot.def.id === 'antigravity' &&
            forkAtMessage &&
            agyVersionSupportsForkAtMessage(resolvedVersion))
    // Null until a start or a cached one says whether the agent takes MCP over HTTP.
    const mcpHttp =
      init?.capabilities.mcpHttp ??
      (slot.def.id === 'zcode' && (resolvedVersion ?? slot.initRecord?.version ?? null) !== null
        ? supportsZCodeMcp(resolvedVersion ?? slot.initRecord?.version ?? null)
        : (capabilities?.mcpHttp ?? null))
    return {
      id: slot.id,
      name: slot.name,
      harnessId: slot.def.id,
      harnessName: slot.def.name,
      isDefault: !slot.added,
      registered: this.has(agentId),
      uninstalled,
      uninstallCommand: slot.added ? null : (this.programUninstall(h)?.command ?? null),
      hidden: !slot.added && harnessSettings?.hidden === true,
      disabled,
      ...(color ? { color } : {}),
      apiKey:
        slot.def.id === 'deepseek' || slot.def.id === 'codebuddy' || slot.def.id === 'glm'
          ? { set: slot.apiKey, providers: false }
          : null,
      state: slot.state,
      // A running process reports the version it started on; once stopped, the binary's current
      // version on disk takes over so external upgrades show without waiting for another start.
      // Kettu's own install names its release when the program reports no version of its own.
      version: resolvedVersion,
      // None runs while the user's own program runs in its place.
      package:
        launch.kind === 'package' && !replaces
          ? {
              name: launch.package,
              version:
                (adapter?.current ?? adapter?.fallback)?.version ??
                this.versionChoice(h)?.wanted ??
                '',
              // An install below the floor runs too, when the floor cannot be installed.
              installed: !!(adapter?.current ?? adapter?.fallback),
              ...(launch.library ? { isSdk: true as const } : {}),
            }
          : null,
      release: installed
        ? { version: installed.version, registry: this.release(h) !== null }
        : null,
      signIn: slot.signIn,
      ...(slot.credentialExpired ? { credentialExpired: true } : {}),
      ...(this.canClearCredentials(slot) ? { canClearCredentials: true } : {}),
      authMethods,
      canLogout:
        (capabilities?.logout ?? false) ||
        (agyOwnHome !== null && slot.agyTokenPresent) ||
        (slot.def.id === 'zcode' &&
          slot.signIn === 'signed-in' &&
          h.detection?.state === 'available'),
      account: slot.account,
      ...(slot.def.id === 'opencode'
        ? {
            providers: officialDisabled
              ? slot.providers.map((provider) =>
                  provider.usage !== null ? { ...provider, usage: null } : provider,
                )
              : slot.providers,
            providersError: officialDisabled ? null : slot.providersError,
          }
        : {}),
      ...(slot.def.id === 'pi' ? { modelProviders: slot.modelProviders } : {}),
      ...(slot.def.id === 'deepseek' ? { balance: officialDisabled ? null : slot.balance } : {}),
      ...(!officialDisabled && slot.balances.length ? { balances: slot.balances } : {}),
      ...(limitsReason ? { limitsReason } : {}),
      ...(slot.def.modelApi ? { modelApiReason: slot.def.modelApi.unsupported } : {}),
      ...(officialDisabled ? { officialDisabled: true } : {}),
      ...(this.hasUsableBoundProvider(slot.id) ? { hasUsableProvider: true } : {}),
      // An agent in a folder of its own keeps its sign-in and sessions apart from the vendor's apps.
      ...(slot.def.id === 'antigravity' && isolation ? { isolation } : {}),
      ...(slot.def.sharesSignIn &&
      !(this.ownHome(slot) ?? (slot.def.id === 'zcode' ? this.chosenFolder(slot) : null))
        ? { sharesSignIn: true }
        : {}),
      ...(slot.def.movedAccounts
        ? {
            movedAccounts: {
              to: slot.def.movedAccounts.to,
              audience: t(slot.def.movedAccounts.audience),
              refused: slot.accountRefused,
            },
          }
        : {}),
      ...(slot.def.harnessNote &&
      (!slot.def.harnessNote.platforms || slot.def.harnessNote.platforms.includes(platform))
        ? {
            harnessNote: {
              title: t(slot.def.harnessNote.title),
              body: t(slot.def.harnessNote.body),
            },
          }
        : {}),
      limits: officialDisabled ? [] : [...slot.limits.values()],
      ...(!officialDisabled && slot.limitsError ? { limitsError: slot.limitsError } : {}),
      ...(!officialDisabled && slot.limitsError && slot.limitsErrorAction
        ? { limitsErrorAction: slot.limitsErrorAction }
        : {}),
      ...(!officialDisabled && slot.resets ? { resets: slot.resets } : {}),
      ...(!officialDisabled && slot.resetsError ? { resetsError: slot.resetsError } : {}),
      detail: slot.detail ?? h.adapterNote,
      reason:
        unavailable(slot.state) && detection?.state !== 'available' ? detection?.reason : null,
      installNotice: slot.def.install.notice ? t(slot.def.install.notice) : null,
      installUrl: unavailable(slot.state) ? slot.def.install.url : null,
      progress:
        slot.state === 'starting' || slot.state === 'installing' ? slot.progress.lastLines(5) : [],
      launchCommand: formatCommand(display, platform),
      protocol: reportedProtocol,
      binaryOverride: harnessSettings?.binaryPath ?? null,
      ...(detection?.movedBinary ? { movedBinary: detection.movedBinary } : {}),
      binaryCommand: launch.kind === 'binary' ? launch.command : null,
      program,
      unusedProgram:
        unused && program
          ? {
              command: program.command,
              path: unused.installed.path,
              version: unused.installed.version,
              why: unused.why,
            }
          : null,
      binaryPath:
        launch.kind === 'binary' && detection?.state === 'available'
          ? binaryProgramOf(slot.def, detection)
          : null,
      update,
      updateCheckedAt: hidden ? null : this.checkedAt(h),
      ...(quiet ? { updateChecksOff: true as const } : {}),
      automatic: this.automaticStatus(h),
      versionWarning: this.versionWarning(h),
      failedVersion: h.failed
        ? { version: h.failed.version, reason: h.failed.reason, runs: this.ownVersion(h) }
        : null,
      // Skipped when every update on offer was dismissed: Kettu's package's and the CLI's. With the
      // checks off each is, so clients that do not know the setting show no notice either.
      updateSkipped:
        (quiet || !update || sameUpdate(update, h.skipped)) &&
        (quiet || !cliVersion || cliVersion === h.cliSkipped) &&
        (!!update || !!cliVersion),
      task: h.task ? { ...h.task, progress: h.taskOutput.lastLines(5) } : null,
      installMethods: h.installPlans.map(({ id, label, command, available }) => ({
        id,
        label,
        command,
        available,
      })),
      cli: cliCommandName
        ? {
            command: cliCommandName,
            installed: detection?.cli ?? own?.installed ?? null,
            method: h.cliMethod,
            update: cliVersion && cliCommand ? { version: cliVersion, command: cliCommand } : null,
            checkable: this.canCheckProgram(h),
            newerVersion: cliVersion,
            ...(cliVersion && !cliCommand ? { manual: this.manualUpdate(h) } : {}),
          }
        : null,
      configDir: config
        ? { runs: config.folder, active: active?.folder ?? null, created: !!slot.added?.created }
        : null,
      kettuServer: {
        runs: this.kettuOn(slot.id),
        active: this.running(slot) ? (slot.runtime?.kettu ?? null) : null,
      },
      skills: takesSkills(slot.id, this.kettuOn(slot.id)),
      // A running process keeps the server it started with; the setting is for the next start.
      followsTerminals:
        ((this.running(slot) ? slot.runtime?.kettu : null) ?? this.kettuOn(slot.id)) &&
        mcpHttp !== false &&
        offersTerminalFollow(this.deps.settings().mcp.kettu),
      capabilities: {
        loadSession: capabilities?.loadSession ?? false,
        listSessions: capabilities?.listSessions ?? false,
        ...(supportsDiskDiscovery(slot.def.id)
          ? { diskDiscovery: true, diskListAllSessions: true }
          : {}),
        ...(() => {
          if (capabilities?.listAllSessions === true) return { listAllSessions: true }
          if (capabilities?.listAllSessions === false || !capabilities?.listSessions) return {}
          // Fallback for cached sessions written before `listAllSessions` was persisted: infer only
          // for Codex and ACP protocols, never for explicit `false` or non-ACP preferred protocols.
          return activeProtocol === 'codex-app-server' ||
            activeProtocol === 'acp' ||
            activeProtocol === 'acp-folders' ||
            activeProtocol === 'acp-providers'
            ? { listAllSessions: true }
            : {}
        })(),
        resumeSession: capabilities?.resumeSession ?? false,
        closeSession: capabilities?.closeSession ?? false,
        deleteSession: capabilities?.deleteSession ?? false,
        forkSession,
        forkAtMessage,
        ...(forkAtMessageFallback ? { forkAtMessageFallback: true } : {}),
        steering: capabilities?.steering ?? false,
        ...(rewind ? { rewind: true } : {}),
        ...(capabilities?.rewindFiles ? { rewindFiles: true } : {}),
        ...(capabilities?.branches || slot.def.protocol === 'pi-rpc' ? { branches: true } : {}),
        ...(capabilities?.additionalDirectories !== undefined
          ? { additionalDirectories: capabilities.additionalDirectories }
          : {}),
        reports: this.hasLimits(slot.id) && !consoleSignIn && !adminManagedLimits,
        context: this.hasContext(slot.id),
        liveContext: this.driver(slot).reads?.context === true || slot.def.readsContext === true,
        ...(this.driver(slot).reads?.contextEstimates || slot.def.contextEstimates
          ? { contextEstimates: true }
          : {}),
        account:
          slot.def.id === 'opencode' ||
          (slot.def.reportsAccount ?? false) ||
          (capabilities?.authStatus ?? false),
        mcpHttp,
        prompt: capabilities?.prompt ?? null,
      },
    }
  }

  statuses(): AgentStatus[] {
    return [...this.slots.keys()].map((agentId) => this.status(agentId))
  }

  /**
   * Pure read-only snapshot of cached per-account subscription quota state across configured
   * agent slots (in-memory and disk-restored cache only; never spawns processes or makes network
   * requests).
   */
  cachedUsageLimits(agentId?: AgentId): CachedAgentUsageSnapshot[] {
    const build = (slot: Slot): CachedAgentUsageSnapshot => {
      const consoleSignIn =
        slot.def.id === 'antigravity' &&
        slot.signInMethod !== null &&
        !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
      const agyLimitsReason =
        slot.def.id === 'antigravity' && slot.limits.size === 0 && slot.balances.length === 0
          ? slot.agyLimitsReason
          : null
      const adminManagedLimits = agyLimitsReason === 'administrator-managed'
      const limitsReason = consoleSignIn
        ? 'console-managed'
        : (agyLimitsReason ?? slot.def.limitsReason ?? null)
      return {
        agentId: slot.id,
        harnessId: slot.def.id,
        agentName: slot.name,
        harnessName: slot.def.name,
        registered: this.has(slot.id),
        disabled: this.isDisabled(slot.id),
        hasLimits: this.hasLimits(slot.id) && !consoleSignIn && !adminManagedLimits,
        limitsUnsupported: slot.limitsUnsupported,
        limitsReason,
        signIn: slot.signIn,
        account: slot.account ? { ...slot.account } : null,
        accountIdentity: slot.account?.email ?? slot.agyEmail ?? null,
        limits: [...slot.limits.values()].map((limit) => ({
          ...limit,
          ...(limit.amount ? { amount: { ...limit.amount } } : {}),
          ...(limit.models ? { models: [...limit.models] } : {}),
        })),
        limitsReadAt: slot.limitsReadAt > 0 ? slot.limitsReadAt : null,
      }
    }

    if (agentId !== undefined) {
      const slot = this.slots.get(agentId)
      if (!slot || this.isOfficialDisabled(slot.id)) return []
      if (!this.has(slot.id) && slot.limits.size === 0) return []
      return [build(slot)]
    }

    const snapshots: CachedAgentUsageSnapshot[] = []
    for (const slot of this.slots.values()) {
      if (this.isOfficialDisabled(slot.id)) continue
      const registered = this.has(slot.id)
      const hasCached = slot.limits.size > 0
      const hasSignedInAccount =
        slot.signIn === 'signed-in' || (slot.account !== null && slot.account.kind !== 'none')
      if (
        hasCached ||
        (registered && !this.isDisabled(slot.id) && this.hasLimits(slot.id) && hasSignedInAccount)
      ) {
        snapshots.push(build(slot))
      }
    }
    return snapshots
  }

  /**
   * When the harness's versions were last checked: npm/Homebrew/HTTP check, or for one running
   * Kettu's own install with a target, the last read of the Registry's listing or the manifest;
   * null for a harness whose own installer updates it without a checkable source.
   */
  private checkedAt(h: Harness): number | null {
    if (!this.checksUpdates(h)) return null
    const ownsInstall =
      h.detection === null ||
      !!this.release(h) ||
      (h.def.launch.kind === 'package' && !this.replacesInstall(h))
    const reads = [this.listingReadAt, this.manifestReadAt].filter((at) => at !== null)
    const read = ownsInstall && this.targeted(h) && reads.length > 0 ? Math.max(...reads) : null
    const programChecked =
      this.userProgram(h) !== null && !this.canCheckProgram(h) && !ownsInstall ? null : h.checkedAt
    if (read === null || programChecked === null) return read ?? programChecked
    return Math.max(read, programChecked)
  }

  /** How Kettu's own install follows its target, for its page; null for the other harnesses. */
  private automaticStatus(h: Harness): AgentStatus['automatic'] {
    // The user's own program, found in place of Kettu's install, keeps its own updates.
    const theirs =
      (h.def.launch.kind === 'binary' && h.detection?.state === 'available' && !this.release(h)) ||
      this.replacesInstall(h)
    if (!this.targeted(h) || theirs) return null
    const update = this.targetUpdate(h)
    const running = this.ownVersion(h)
    const back = !!update && !!running && compareVersions(update.adapterVersion, running) < 0
    const target = update ? this.target(h) : null
    return {
      on: this.automatic(h),
      moved: h.moved,
      back,
      ...(back && running ? { backReason: this.moveReason(h, running) } : {}),
      follows: followsRegistry(h.def) ? 'registry' : 'kettu',
      ...(target && unhashed(target) ? { noChecksum: true as const } : {}),
    }
  }

  /** The files of the adapter version in use, for diagnostics. */
  async adapterFiles(agentId: AgentId): Promise<{ installed: unknown; lock: unknown } | null> {
    const detection = this.slots.get(agentId)?.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    if (!adapter) return null
    const dir = adapter.current?.dir ?? adapter.fallback?.dir
    return dir ? readInstallFiles(dir) : null
  }

  /** The raw capabilities of each agent's last `initialize`, for diagnostics. */
  rawCapabilities(agentId: AgentId): unknown {
    return this.slots.get(agentId)?.init?.raw ?? null
  }

  ids(): AgentId[] {
    return [...this.slots.keys()].filter((id) => this.has(id))
  }

  /**
   * The user's own program of the agent's harness and the agent's environment, for the harness's
   * own commands such as Claude Code's `plugin`; null when detection found no program.
   */
  async harnessProgram(agentId: AgentId): Promise<{ program: string; env: Env } | null> {
    const slot = this.registeredSlot(agentId)
    await this.detectAll()
    const program = this.userProgram(slot.h)
    return program ? { program: program.path, env: this.deps.env.agentEnv(agentId) } : null
  }

  /** The agent's own configuration folder, as the agent resolves it; null when it has none. */
  configFolder(agentId: AgentId): string | null {
    const slot = this.slots.get(agentId)
    if (!slot) return null
    const { platform } = this.deps
    const env = this.deps.env.agentEnv(agentId)
    const locations = configLocations(
      slot.def.id,
      (name) => getEnv(env, name, platform),
      this.deps.homeDir ?? os.homedir(),
      platform,
      this.chosenFolder(slot),
    )
    return locations.find((location) => location.id === 'folder')?.candidates[0] ?? null
  }

  /** Recent exit status and stderr from this agent's current or just-ended run. */
  exitContext(agentId: AgentId): { info: ExitInfo | null; stderr: string } {
    const slot = this.slots.get(agentId)
    if (!slot) return { info: null, stderr: '' }
    const stderr = slot.runStderr.toString()
    if (slot.lastExit) return { info: slot.lastExit.info, stderr }
    const child =
      slot.lastChildExit && Date.now() - slot.lastChildExit.at < 10_000 ? slot.lastChildExit : null
    return { info: child?.info ?? null, stderr }
  }

  private onStderr(slot: Slot, text: string, generation?: number): void {
    this.deps.diagnostics.stderr(slot.id, text)
    slot.runStderr.push(text)
    if (
      (generation === undefined || slot.runGeneration === generation) &&
      protocolFor(slot.def, this.deps, slot.protocol) === 'codex-app-server' &&
      slot.launched &&
      (slot.runtime || slot.failStart) &&
      !this.stopped &&
      !slot.intentionalStop
    ) {
      const fatalReason = codexFatalRuntimeStderr(slot.runStderr.toString())
      if (fatalReason) {
        void this.terminateUnresponsive(slot, slot.launched, fatalReason)
      }
    }
    if (
      harnessOf(slot.id) === 'antigravity' &&
      slot.runtime &&
      !this.stopped &&
      isAgyPoisonedModelError(text)
    ) {
      this.deps.diagnostics.event(slot.id, 'agy model table error', text.trim().slice(0, 200))
      if (!slot.runtime.init.capabilities.closeSession || this.hooks.liveSessions(slot.id) === 0) {
        slot.unhealthyRestartPending = true
        if (this.hooks.liveSessions(slot.id) === 0) {
          this.scheduleUnhealthyPendingFlush(slot)
        }
      }
    }
    if (slot.state === 'starting') {
      if (slot.def.id === 'gemini' && slot.onStartAuthPrompt && isGeminiOAuthPromptStderr(text)) {
        const trigger = slot.onStartAuthPrompt
        slot.onStartAuthPrompt = null
        trigger()
      }
      this.onProgress(slot, text)
    }
  }

  /** npm's output while installing, or the agent's stderr while starting. */
  private onProgress(slot: Slot, text: string): void {
    if (slot.state === 'installing') this.deps.diagnostics.stderr(slot.id, text)
    slot.progress.push(text)
    // Progress lines arrive fast while npm downloads; a few status events a second is enough.
    slot.progressTimer ??= setTimeout(() => {
      slot.progressTimer = null
      this.emit(slot)
    }, this.timings.progressMs)
  }

  /**
   * Sends the status of the slot and of the other agents of its harness that changed, since a
   * harness's detection, task and updates show in each of them.
   */
  private emit(slot: Slot): void {
    const { h } = slot
    slot.agyAcceptedEmail ??= this.sharedAntigravityEmail(slot)
    if (h.task?.state === 'failed' && this.taskSettled(h)) h.task = null
    void this.refreshCliCommand(h)
    for (const agent of this.agentsOf(h)) {
      const status = this.status(agent.id)
      const json = JSON.stringify(status)
      if (json !== agent.lastStatus) {
        agent.lastStatus = json
        this.deps.status(status)
      }
      const remembered = rememberedJson(agent, this.isOfficialDisabled(agent.id))
      if (remembered !== agent.remembered) {
        agent.remembered = remembered
        this.remember()
      }
    }
    const update = updateJson(h)
    if (update !== h.rememberedUpdate) {
      h.rememberedUpdate = update
      this.rememberUpdates()
    }
    const commands = [
      ...new Set(
        this.statuses().flatMap((s) => [
          ...s.authMethods.flatMap((method) => (method.command ? [method.command] : [])),
          ...(s.providers ?? []).flatMap((provider) =>
            provider.loginCommand ? [provider.loginCommand] : [],
          ),
          ...(s.isolation?.terminalCommand ? [s.isolation.terminalCommand] : []),
          ...(s.isolation
            ? Object.values(s.isolation.loginCommands).filter((cmd) => cmd.length > 0)
            : []),
        ]),
      ),
    ]
    const commandsJson = JSON.stringify(commands)
    if (commandsJson !== this.lastAuthCommands) {
      this.lastAuthCommands = commandsJson
      this.deps.authCommands(commands)
    }
  }

  /**
   * The command that updates the user's program, worked out once a newer version is known: it
   * looks up tools such as brew on PATH, which `status` does not wait for.
   */
  private async refreshCliCommand(h: Harness): Promise<void> {
    const version = this.cliUpdateVersion(h)
    if (!version) {
      this.cliCommandKeys.delete(h)
      this.cliCommands.delete(h)
      return
    }
    const mine = this.userProgram(h)
    const key = [
      version,
      h.cliMethod,
      h.cliGlobal?.dir,
      h.cliBrewCask,
      h.cliExternallyManaged ? '1' : '0',
      h.cliOtherManager,
      mine?.path,
      h.cliChannel,
      h.detection?.cliCustomLauncher ? '1' : '0',
    ].join('\0')
    if (this.cliCommandKeys.get(h) === key) return
    this.cliCommandKeys.set(h, key)
    const plan = await this.cliUpdatePlan(h).catch(() => null)
    if (this.cliCommandKeys.get(h) !== key) return
    if (plan) this.cliCommands.set(h, plan.command)
    else this.cliCommands.delete(h)
    this.emit(this.home(h))
  }

  private remember(): void {
    if (!this.deps.remember) return
    const agents: AgentsFile['agents'] = {}
    for (const [agentId, slot] of this.slots) {
      const entry = rememberedEntry(slot, this.isOfficialDisabled(agentId))
      if (entry) agents[agentId] = entry
    }
    this.deps.remember({ version: 1, agents })
  }

  private rememberUpdates(): void {
    if (!this.deps.rememberUpdates) return
    const agents: AgentUpdatesFile['agents'] = {}
    for (const [harnessId, h] of this.harnesses) {
      const entry = updateEntry(h)
      if (entry) agents[harnessId] = entry
    }
    this.deps.rememberUpdates({ version: 1, agents })
  }

  private emitProcesses(): void {
    this.deps.processes(this.processes())
  }

  processes(): AgentProcess[] {
    const running = new Map<AgentRun, Slot>()
    for (const slot of this.slots.values()) {
      for (const run of this.processesOf(slot)) running.set(run, slot)
    }
    for (const [run, slot] of this.givenUp) running.set(run, slot)
    return [...running].flatMap(([run, slot]) =>
      run.pid != null ? [{ agentId: slot.id, pid: run.pid, startedAt: run.startedAt }] : [],
    )
  }
}

// A stop waits this long at most for a hidden session's removal, well under the 6 s main gives
// the host to stop on quit; removing takes milliseconds unless the agent hangs.
const REMOVAL_WAIT_MS = 1_000
/** How long signing agy in again with the Google sign-in it holds may take. */
const SIGN_IN_CHECK_MS = 30_000
/** How long a message waits for the running agy to say which account it is on. */
const SHARED_ACCOUNT_READ_MS = 2_000
/** The reset credits are not asked for twice within this, however a read was started. */
const RESETS_GAP_MS = 5_000
/** How soon a read that fell short of the credits' expiries is tried again. */
const RESETS_RETRY_MS = 20_000
/** How long `claude auth status` may take; it answers from the stored sign-in, without a request. */
const CLAUDE_AUTH_STATUS_MS = 10_000
/** 存在已过期窗口时的短防抖间隔（10 秒），避免重置时间已过却仍被 60 秒常规冷却拦截。 */
const EXPIRED_LIMITS_DEBOUNCE_MS = 10_000
/** 瞬时读取失败时的指数退避起步上限（1 分钟），避免单次超时直接锁死 5 分钟。 */
const LIMITS_BACKOFF_BASE_CAP_MS = 60_000
/** 瞬时读取失败时的指数退避最大上限（15 分钟），防止偶发波动长期卡在旧缓存上。 */
const LIMITS_BACKOFF_MAX_MS = 15 * 60_000
/** 空闲 Antigravity 账号已有配额缓存时的最大陈旧阈值（15 分钟），超时后由后台定时自动补刷。 */
const IDLE_ANTIGRAVITY_STALE_MS = 15 * 60_000
/** Rate limit for repeated diagnostic events while Antigravity plan limit reads remain deferred. */
const DEFERRED_LIMITS_LOG_INTERVAL_MS = 15 * 60_000
/** Retry cooldown after a busy-period ACP `/usage` attempt yields no usable limits (#7227). */
const AGY_ACP_DEFER_COOLDOWN_MS = 5 * 60_000

/** Waits for `promise`, which never rejects, for at most `ms`. */
function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  return Promise.race([
    promise,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** Whether an agent method hands its sign-in page to the client, rather than opening a browser here. */
function handsOverPage(def: AgentDefinition, methodId: string): boolean {
  return methodId === DELEGATED_SIGN_IN || (def.pageSignIns?.includes(methodId) ?? false)
}

/** Maps a failed request to the agent to the port error the renderer acts on. */
function sameLimitsErrorAction(a: LimitsErrorAction | null, b: LimitsErrorAction | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.url === b.url && a.learnMoreUrl === b.learnMoreUrl
}

function limitsErrorActionOf(error: unknown): LimitsErrorAction | null {
  const direct = antigravityLimitsErrorAction(error)
  if (direct) return direct
  if (error instanceof HostError && error.data && typeof error.data === 'object') {
    const candidate = (error.data as { limitsErrorAction?: unknown }).limitsErrorAction
    if (
      candidate &&
      typeof candidate === 'object' &&
      (candidate as { kind?: unknown }).kind === 'verify-account'
    ) {
      return candidate as LimitsErrorAction
    }
  }
  return null
}

export function agentError(error: unknown): HostError {
  if (error instanceof HostError) return error
  if (error instanceof AgentRequestError) {
    switch (error.kind) {
      case 'auth_required': {
        const classified = classifyTurnError({ message: error.message, data: error.data })
        if (
          hasQuotaOrRateLimitJsonError(error.message) ||
          matchesQuotaOrRateLimitErrorData(error.data) ||
          classified.kind === 'content_restricted' ||
          classified.kind === 'concurrency_limit'
        ) {
          return new HostError('agent_error', error.message, {
            code: error.code,
            ...(error.data !== undefined ? { data: error.data } : {}),
          })
        }
        return new HostError('auth_required', error.message, { code: error.code })
      }
      case 'closed':
        return new HostError('agent_unavailable', t('agent.stoppedBeforeAnswer'))
      default:
        return new HostError('agent_error', error.message, {
          code: error.code,
          ...(error.data !== undefined ? { data: error.data } : {}),
        })
    }
  }
  return new HostError('internal', (error as Error)?.message ?? String(error))
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameStringRecord(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) if (a[key] !== b[key]) return false
  return true
}
