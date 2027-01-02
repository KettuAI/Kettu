// An agent and its harness as the manager keeps them in memory.

import type {
  AgentAccount,
  AgentProvider,
  AgentState,
  AgentStatus,
  AgentTask,
  AgentUpdate,
  LimitsErrorAction,
  ModelProvider,
  PlanLimit,
  PlanResets,
  ProgramMethod,
  ProviderBalance,
  ResetsError,
} from '@shared/agent-host'
import type { GrokCliIdentity, GrokSignIn } from '../vendor-usage/grok'
import type { AddedAgent } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { AgentRun, ExitInfo } from '../agent-process'
import type { Provider as DshRoute } from '../dsh/credentials'
import type { ClaudeConfigSnapshot } from '../claude/config-fingerprint'
import type { CodexAuthSnapshot, CodexCatalogSnapshot } from '../codex/originator'
import type { ParsedDroidSettings } from '../acp/droid-config'
import type { GlobalInstall, InstallPlan } from '../binary-install'
import type { AgentDefinition, AgentProtocol, Detection, LaunchSpec } from '../catalog'
import type { AgentInit } from '../connection'
import { t } from '../i18n'
import type { OpenCodeConfigSnapshot } from '../opencode/config-fingerprint'
import type { ProviderUsage } from '../opencode/provider-usage'
import { TextRing } from '../ring'
import type { AgentsFile, AgentUpdatesFile, RememberedInit } from '../storage'
import { compareVersions, normalizeVersion } from '../versions'
import type { LiveAnswer } from './antigravity-live'
import type { AgentRuntime, RunningConfig } from './deps'
import { keptLimitsOwner, type LimitsOwner } from './limits-owner'
import type { ModelListCheck } from './model-lists'

/** An install that was stopped on purpose, which leaves the agent as it was rather than failed. */
export class InstallCancelled extends Error {}

export interface UpdateCheck {
  checked: number
  /** Why each agent's check failed, in the user's terms. */
  failures: string[]
}

/** What a harness's agents share: its program and installs, and the updates found for them. */
export class Harness {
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
  /** The file selected with the update route, before a launcher can switch Node versions. */
  cliInstallTarget: string | null = null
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

  constructor(
    /** Replaced only for an agent of a plugin, which can rename it while it runs. */
    public def: AgentDefinition,
    /** Its default agent; an agent a plugin adds has a harness to itself. */
    readonly home: AgentId = def.id,
  ) {}
}

export interface GenericOptionsCheck {
  fingerprint: string | null
  stale: boolean
}

export interface ZCodeConfigCheck {
  file: string
  exists: boolean
  mtimeMs: number
  fingerprint: string
  stale: boolean
}

export interface OpenCodeConfigCheck {
  user: OpenCodeConfigSnapshot
  project: OpenCodeConfigSnapshot | null
  folderKey: string | null
  projectFp: string | null
  userOptionsChanged: boolean
  projectOptionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
  list: ModelListCheck
  /** The options are to be read again: the configuration changed, or the model list is stale. */
  needsRead: boolean
}

export interface CodexConfigCheck {
  snapshot: CodexCatalogSnapshot
  auth: CodexAuthSnapshot
  authRuntimeChanged: boolean
  configRuntimeChanged: boolean
  optionsChanged: boolean
  runtimeStale: boolean
  stale: boolean
  probeKey: string
  list: ModelListCheck
  /** The options are to be read again: the configuration changed, or the model list is stale. */
  needsRead: boolean
}

export interface CodexLocalSyncOptions {
  /** Clear a stale `gateway` account when `config.toml` no longer configures a gateway. */
  clearGatewayWhenRemoved?: boolean
  /** Stop or defer-restart a running `codex app-server` when its config/auth is stale. */
  reconcileRuntime?: boolean
  /** Ignore hidden sessions when stopping a stale running `codex app-server`. */
  ignoreHidden?: boolean
  /** Suppress `setAccount`'s automatic background `refreshLimits` trigger. */
  skipAutoLimitsRefresh?: boolean
}

export interface CodexLocalSyncResult {
  /** Custom non-OpenAI gateway configured in `config.toml`, if any. */
  gateway: AgentAccount | null
  /** Local auth snapshot read from `$CODEX_HOME/auth.json`. */
  auth: CodexAuthSnapshot | null
  /** True when the account identity/kind or sign-in state changed during this sync. */
  changed: boolean
  /** True when a running Codex `app-server` had stale credentials or config (stopped or deferred). */
  runtimeStale: boolean
  /** True when a stale running `app-server` was stopped during this sync. */
  runtimeRestarted: boolean
}

/** Claude Code 外部配置文件变更检查结果，覆盖用户级与可选项目级 settings*.json。 */
export interface ClaudeConfigCheck {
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
  list: ModelListCheck
  /** The options are to be read again: the configuration changed, or the model list is stale. */
  needsRead: boolean
}

/** One agent: its process, sign-in, account and limits, on its harness's shared state. */
export class Slot {
  state: AgentState = 'available'
  detail: string | null = null
  init: AgentInit | null = null
  runtime: AgentRuntime | null = null
  launched: AgentRun | null = null
  starting: Promise<AgentRuntime> | null = null
  stopping: Promise<void> | null = null
  /** The stop of a process whose connection closed, shared by the callers that need a new one. */
  clearing: Promise<void> | null = null
  /** What the running launch ran, which is the command shown while it runs. */
  launchSpec: LaunchSpec | null = null
  /** The harness's preferred interface, while the launch runs on it instead of its protocol. */
  protocol: AgentProtocol | null = null
  /** The version of the program whose preferred interface did not start, which runs without it. */
  preferredFailed: string | null = null
  /** The configuration folder the running launch got, for an agent whose folder can be chosen. */
  launchConfig: RunningConfig | null = null
  /** Timestamp (epoch ms) when the current runtime finished initializing; 0 while stopped. */
  startedAt = 0
  /** Cancels in-flight transient spawn retry backoff when the agent or host stops. */
  launchAbort: AbortController | null = null
  /** True while main/daemon is removing this agent's managed folder; blocks starts and refreshes. */
  removing = false
  /** Last teardown, including any earlier stops that must finish before a restart. */
  removalRun: Promise<void> | undefined
  /** Teardowns queued through this run were cancelled by a release. */
  releasedRemoval: Promise<void> | undefined
  /** In-flight `refreshAccount` runs for this slot, awaited before trashing its managed folder. */
  accountRefreshRuns = new Set<Promise<void>>()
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
  /** Invalidate account clients before replacing the CLI or removing this agent's folder. */
  openCodeAccountAbort: AbortController | null = null
  /** DeepSeek Harness's balance at DeepSeek, on an API key or a DeepSeek account. */
  balance: ProviderUsage | null = null
  /** The DeepSeek Harness sign-in route the balance was read for. */
  balanceRoute: DshRoute | null = null
  balanceRun: Promise<void> | null = null
  balanceReadAt = 0
  limits = new Map<string, PlanLimit>()
  balances: ProviderBalance[] = []
  /** The account the limits are for; null while none is known. */
  limitsOwner: LimitsOwner | null = null
  /** Counts the switches to another account, so a read tells whether one happened under it. */
  accountEpoch = 0
  /** When the last of those switches was seen. */
  accountMovedAt = 0
  /** `accountEpoch` of the account the running process is signed in to. */
  runEpoch = 0
  /** The limits of the account switched to were not read yet. */
  limitsPending = false
  /** The harness's short-lived token ran out, which its next run renews; the limits stay. */
  limitsAwaitRun = false
  /** The read in flight was for an account no longer used, so it is to be done again. */
  limitsReadVoid = false
  /** Kettu handed the harness an API key for this agent, which it never reads back. */
  apiKey = false
  /** SHA-256 hash of the last observed GLM API key, to detect external key rotations and renewal. */
  glmCredentialHash: string | null = null
  /** SHA-256 hash of the last observed DeepSeek Harness local credentials (`.credentials.yaml` + `.env`). */
  dshCredentialHash: string | null = null
  /** Non-sensitive fingerprint of the last observed ZCode sign-in state and credentials file. */
  zcodeCredentialKey: string | null = null
  /** SHA-256 hash of the last observed Codebuddy CLI credential file + logout marker state. */
  codebuddyCredHash: string | null = null
  /** SHA-256 hash of the last observed isolated Antigravity token file, for same-email renewal detection. */
  agyOwnHomeTokenHash: string | null = null
  /** Fresh Grok sign-in captured during cold launch so immediate `readGrokLimits` avoids a duplicate RPC. */
  grokFreshSignIn: { run: AgentRun | null; signIn: GrokSignIn } | null = null
  /** The capabilities of the last `initialize`, from this run or an earlier one. */
  initRecord: RememberedInit | null = null
  /** The account, limits and capabilities as last remembered, so only a change is written. */
  remembered = ''
  limitsRun: Promise<void> | null = null
  /** `limitsRun` still waits for its turn to start a program. */
  limitsQueued = false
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
  /** The question to the running Antigravity connection in flight, shared by all who ask. */
  agyLiveRun: Promise<LiveAnswer> | null = null
  /** The connection could not tell the limits, so it is not asked again before this (epoch ms). */
  agyLiveHeldUntil = 0
  claudeAuthStatusRun: Promise<void> | null = null
  claudeAuthStatusReadAt = 0
  /** Upgrades an in-flight `claude auth status` probe to report signed-out state when refreshAccount joins it. */
  claudeAuthStatusReportSignedOut = false
  /** True when the last `claude auth status` probe reported direct `oauth_token` authentication. */
  claudeAuthStatusOAuthToken = false
  /** True when `slot.account.email` was observed live from auth status or SDK, not restored from disk. */
  claudeTokenIdentityAuthoritative = false
  /** SHA-256 hash of Claude Code's effective auth-related env/settings values. */
  claudeConfiguredAuthHash: string | null = null
  /** Account kind last applied directly from Claude Code's settings/env overrides. */
  claudeConfiguredKind: AgentAccount['kind'] | null = null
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
  /** 当前运行中的 Codex app-server 启动或认证时捕获的语义凭据键（忽略同账号令牌轮换）。 */
  codexRuntimeAuthKey: string | null = null
  /** 当前运行中的 Codex app-server 对应的原始凭据哈希，仅在凭据失效后识别同账号重新登录。 */
  codexRuntimeAuthCredHash: string | null = null
  /** 最近一次从本地 auth.json 观测到的凭据哈希，用于在无运行进程时识别失效凭据的外部更新。 */
  codexLastAuthCredHash: string | null = null
  /** 外部目录或凭据变更时因有运行中会话而延后重启 Codex app-server 的标记。 */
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
  /** The program the running process was started from. */
  runtimeProgram: string | null = null
  /** Until when a model list that gave nothing or was only compared is not read again. */
  modelListHeldUntil = 0
  modelListHeldFor: string | null = null
  /** How many reads of its stale options in a row gave nothing. */
  optionsFailures = 0
  /** Last observed Hermes `config.yaml` mtime/size fingerprint reflected in cached options. */
  hermesConfigFingerprint: string | null = null
  /** Last observed Factory Droid `.factory/settings.json` stat fingerprint reflected in cached options. */
  droidConfigFingerprint: string | null = null
  /** Last observed count of non-synthetic `customModels` in Factory Droid `.factory/settings.json`. */
  droidCustomModelsCount = 0
  /** Latest parsed Factory Droid `.factory/settings.json` snapshot for synchronous ACP filtering. */
  droidParsedSettings: ParsedDroidSettings | null = null
  /** Serialized JSON of the last Droid settings applied to `slot`'s cached options state. */
  droidAppliedSettingsJson: string | null = null
  /** `.factory/settings.json` fingerprint read when live session options were last observed. */
  droidObservedSettingsFp: string | null = null
  /** Timestamp of the most recent successful Droid options read or custom-models import. */
  droidOptionsReadAt = 0
  /** Custom model IDs last applied/merged into `slot`'s cached `AgentOptions` catalog. */
  droidAppliedCustomIds: ReadonlySet<string> = new Set()
  /** SHA-256 hash of `FACTORY_API_KEY` (or `''` for keyless) under which `droidNoPlanConfirmed` was recorded. */
  droidConfirmedNoPlanKey: string | null = null
  /** SHA-256 hash of `FACTORY_API_KEY` active when Droid reported `authenticated` (`''` for OAuth-only). */
  droidAuthenticatedKeyToken: string | null = null
  /** SHA-256 hash of `FACTORY_API_KEY` passed into the running Droid subprocess (`''` if keyless; `null` when stopped). */
  droidRuntimeKeyToken: string | null = null
  /** Last observed non-empty `FACTORY_API_KEY` SHA-256 hash so key removal invalidates key-backed cached catalogs. */
  droidLastFactoryKeyToken = ''
  /** Monotonic counter bumped when `syncDroidLocalConfig` installs a cached catalog so older queued observations are discarded. */
  droidCatalogSeq = 0
  /** Monotonic ticket counter allocated before every Droid settings read to order snapshot writes. */
  droidSettingsSeq = 0
  /** Highest `droidSettingsSeq` ticket committed to `slot` so older overlapping reads are discarded. */
  droidSettingsCommittedSeq = 0
  /** Monotonic counter bumped on runtime Droid auth transitions so queued usage updates never override newer auth events. */
  droidAuthEpoch = 0
  /** Live ACP connection callbacks notified when `.factory/settings.json` or plan status changes. */
  readonly droidReconcilers = new Set<() => Promise<void>>()
  /** True once Factory Droid has been confirmed to have no active Factory subscription plan. */
  droidNoPlanConfirmed = false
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
  /** The process was started to read the quota, and nothing else has asked for it since. */
  quotaOnly = false
  quotaOnlyTimer: ReturnType<typeof setTimeout> | null = null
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
export function runsPerSession(def: AgentDefinition): boolean {
  return (def.launch.kind === 'binary' || def.launch.kind === 'package') && !!def.launch.perSession
}

// For diagnostics, which stay in English.
export function describeExit(info: ExitInfo): string {
  if (info.error) return info.error
  if (info.signal) return `was stopped by ${info.signal}`
  return `exited with code ${info.code}`
}

export function exitText(agent: string, info: ExitInfo): string {
  if (info.closed) return t('agent.exit.closed', { agent })
  if (info.error) return t('agent.exit.error', { agent, error: info.error })
  if (info.signal) return t('agent.exit.signal', { agent, signal: info.signal })
  return t('agent.exit.code', { agent, code: String(info.code) })
}

// A signed-out account is not kept: whether it is still signed out shows once the agent runs.
export function rememberedEntry(
  slot: Slot,
  officialDisabled = false,
): AgentsFile['agents'][AgentId] | null {
  if (slot.def.external) return null
  const account = slot.account?.kind === 'none' ? null : slot.account
  const limits = officialDisabled ? [] : [...slot.limits.values()]
  const balances = officialDisabled ? [] : slot.balances
  const init = slot.initRecord
  const signIn = slot.answeredSignIn
  const acceptedEmail = slot.agyAcceptedEmail
  const limitsOwner = officialDisabled ? null : keptLimitsOwner(slot)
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
        ...(limitsOwner ? { limitsOwner } : {}),
      }
    : null
}

/** A state detection gives a harness that cannot run, for the reason it found. */
export function unavailable(state: AgentState): boolean {
  return state === 'not-installed' || state === 'node-missing' || state === 'node-outdated'
}

/**
 * The version that runs: the handshake's, else the program's, else the user's own CLI's or the
 * installed package's, since Grok names none in its handshake.
 */
export function runningVersion(slot: Slot): string | null {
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
export function rememberedCapabilities(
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

/** The commands a status offers for signing in, which a terminal may run without asking. */
export function signInCommandsIn(status: AgentStatus): string[] {
  const { authMethods, providers, isolation } = status
  return [
    ...authMethods.flatMap(({ command }) => (command ? [command] : [])),
    ...(providers ?? []).flatMap(({ loginCommand }) => (loginCommand ? [loginCommand] : [])),
    ...(isolation?.terminalCommand ? [isolation.terminalCommand] : []),
    ...Object.values(isolation?.loginCommands ?? {}).filter((command) => command.length > 0),
  ]
}

export function rememberedJson(slot: Slot, officialDisabled = false): string {
  return JSON.stringify(rememberedEntry(slot, officialDisabled))
}

export function updateJson(h: Harness): string {
  return JSON.stringify(updateEntry(h))
}

export function updateEntry(h: Harness): AgentUpdatesFile['agents'][AgentId] {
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

export type Move = NonNullable<NonNullable<AgentStatus['automatic']>['moved']>

export const sameVersion = (a: string, b: string | null | undefined): boolean =>
  !!b && compareVersions(a, b) === 0
