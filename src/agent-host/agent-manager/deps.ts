// What the agent manager is given, and how it starts a process.

import os from 'node:os'
import type { AgentAccount, AgentStatus, LimitsReason, PlanLimit } from '@shared/agent-host'
import { DEFAULT_AGY_USAGE_RETRY_DELAYS_MS } from '../antigravity-usage'
import {
  DEFAULT_KIRO_REFRESH_WAIT_MS,
  DEFAULT_KIRO_STARTUP_WINDOW_MS,
  DEFAULT_KIRO_TOKEN_POLL_MS,
} from '../acp/kiro-models'
import type { AgentProcess, NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, HarnessId } from '@shared/thread'
import type {
  InstalledAdapter,
  InstallOptions,
  ProgramOptions,
  ProgramRun,
} from '../adapter-install'
import {
  spawnAgent,
  spawnAgentWithRetry,
  type AgentRun,
  type ExitInfo,
  type SpawnRetryOptions,
  type StopTimings,
} from '../agent-process'
import type { AgentGateways } from '../agent-gateway/gateways'
import type { AgentTrees } from '../agent-trees'
import type { LatestFound, LatestOptions, ProgramLatestOptions } from '../agent-updates'
import type { ArchiveInstallOptions, InstalledArchive } from '../archive-install'
import type { AgentDefinition, DetectContext, Detection, LaunchSpec } from '../catalog'
import type { AgentConnection, CollectedTurn, AgentInit } from '../connection'
import type { Diagnostics } from '../diagnostics'
import type { AgentTransport } from '../driver'
import type { DriverOverrides } from '../drivers'
import type { Env } from '../find-command'
import type { ManifestFetchOptions } from '../harness-manifest'
import type { BundledVersions } from '../harness-versions'
import type { LaunchWork } from '../host/launch-work'
import type { CliVersions, CliProbe } from '../installed-cli'
import type {
  InstalledManifestBinary,
  ManifestBinaryInstallOptions,
} from '../manifest-binary-update'
import type { ProxyHealthMonitor } from '../proxy-health'
import type { RegistryAgents, RegistryFetchOptions } from '../registry'
import { QUIT_AGENT_STOP_MS } from '../quit'
import type { HostNetwork } from '../network'
import type { EnvironmentService } from '../shell-env'
import { DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS } from '../spawn-retry'
import type {
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  RegistryListingFile,
} from '../storage'
import { neutralCodexCwd } from '../codex/neutral-cwd'
import type { ResolveWindowsNvmProxyOptions } from '../windows-nvm-proxy'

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
  /** How often cached options are looked at in the background for being stale. */
  optionsWatchMs: number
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
  /** How long a hidden Kiro probe waits for a delayed config update or token renewal before retry. */
  kiroRefreshWaitMs: number
  /** Startup window during which a freshly started Kiro process may still be loading its model list. */
  kiroStartupWindowMs: number
  /** Poll interval (ms) for checking Kiro's read-only token state during a hidden probe wait. */
  kiroTokenPollMs: number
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
  optionsWatchMs: 30 * 60_000,
  optionsStaleRetryMs: 5 * 60_000,
  openingWaitMs: 30_000,
  updateViewMs: 20_000,
  updateDelayMs: 60_000,
  updateIntervalMs: 24 * 60 * 60_000,
  registryIntervalMs: 6 * 60 * 60_000,
  quitStopMs: QUIT_AGENT_STOP_MS,
  spawnRetryDelaysMs: DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
  antigravityUsageRetryDelaysMs: DEFAULT_AGY_USAGE_RETRY_DELAYS_MS,
  kiroRefreshWaitMs: DEFAULT_KIRO_REFRESH_WAIT_MS,
  kiroStartupWindowMs: DEFAULT_KIRO_STARTUP_WINDOW_MS,
  kiroTokenPollMs: DEFAULT_KIRO_TOKEN_POLL_MS,
}

export interface AgentRuntime {
  readonly agentId: AgentId
  readonly connection: AgentConnection
  readonly init: AgentInit
  /** Whether Kettu's MCP server is on for this process, from the settings as it started. */
  readonly kettu: boolean
  /** Counts what a hidden session of Kettu's own used, for a caller that does not itself. */
  used?(turn: CollectedTurn, sessionId: string): void
  /** Its models refused to the account signed in now, for lightweight tasks to leave out. */
  refusedModels?(): Set<string>
  /**
   * Marks a hidden session as active on this runtime until the returned release callback runs, so
   * idle stops and idle restarts wait for it.
   */
  beginHiddenSession?(): () => void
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
    /** The program the options were read from; null when not noted, undefined when not kept. */
    program?: string | null
    hasModelOption?: boolean
    config?: readonly ConfigOption[]
  } | null
  /** Persists the external config fingerprint reflected in `agentId`'s cached options. */
  optionsFingerprintSeen?(agentId: AgentId, fingerprint: string | null): void
  /** Persists the program `agentId`'s cached options were read from. */
  optionsProgramSeen?(agentId: AgentId, program: string): void
  /** The config options of a hidden session in `folder`, at the agent's own values. */
  optionsSeen(
    agentId: AgentId,
    config: ConfigOption[],
    folder: string,
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
    options?: {
      allowAgyShrink?: boolean
      allowKiroShrink?: boolean
      externalConfigChanged?: boolean
      keepChoices?: boolean
    },
  ): void
  /** The ids of all models the agent's program names, while the kept options are a session's. */
  modelsNamed?(agentId: AgentId, ids: readonly string[]): void
  /** Seeds initial pinned models from an external harness config when the user has none pinned yet. */
  seedPinnedModels?(agentId: AgentId, models: readonly string[]): void
  /** Clears cached native options and external config fingerprint while preserving user choices. */
  clearCachedOptions?(agentId: AgentId): void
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
  /** The host's way out to the internet; without one, only the environment's proxies are known. */
  network?: HostNetwork
  diagnostics: Diagnostics
  /** Keeps an ACP agent's messages by session, for the Requests pane. */
  acpMessages?: { add(agentId: AgentId, direction: 'in' | 'out', message: unknown): void }
  /** Records what one of Kettu's own hidden sessions used, such as a commit message's. */
  hiddenUsage?(agentId: AgentId, turn: CollectedTurn, sessionId: string): void
  launcher: AgentLauncher
  settings(): HostSettings
  /** Holds back what nobody waits for while the app launches; a test may leave it out. */
  launchWork?: Pick<LaunchWork, 'holds' | 'later'>
  /** The gateways the agents' own configurations name; a test may leave them out. */
  gateways?: Pick<AgentGateways, 'offered' | 'view'>
  /** Whether a plugin looks at tools before they run; a test may leave it out. */
  toolPlugins?(): boolean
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
  /** Waits (bounded) for post-ready leftover provider-run recovery before creating a new run. */
  waitForProviderRunsReady?(): Promise<void>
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
