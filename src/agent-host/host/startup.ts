// Bounded, observable startup orchestration for AgentHost: reports progress to the parent process,
// measures and logs per-step durations without paths or command lines, bounds pre-ready steps, and
// runs snapshot-safe leftover cleanups after host:ready so newly created runs stay untouched.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { FileAccessReopenFile, FileAccessStatus } from '@shared/file-access'
import type { HostToMain } from '@shared/host-control'
import { writePerfRecord } from '@shared/log/process-log'
import type { Platform } from '@shared/platform'
import type { ProjectFolderChangeResult, ProjectFolderMove } from '@shared/project-move'
import type { UpdateResumeFile } from '@shared/update-resume'
import { readLegacyKettuOwners } from '../artifacts/legacy-owners'
import { clearFlagSettings, flagSettingsFolder } from '../claude/flag-settings'
import { consumeFileAccessReopen } from '../file-access/reopen'
import type {
  AgentProvidersFile,
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  LogFn,
  RegistryListingFile,
} from '../storage'
import { consumeUpdateResume } from '../update-resume'
import { stopLeftoverGateways } from '../providers/hermes-gateway'
import { privateRunsFolder, sweepPrivateRuns } from '../providers/private-run'
import { beginFolderChange } from './folder-change'
import { sweepLeftoverWritesLater } from './leftover-writes'
import { harnessesFolder, moveHarnessInstalls, type HostOptions } from './options'

export interface StartupTimings {
  /** Per-step timeout for pre-ready steps that degrade to background completion or fallback. */
  stepMs: number
  /** Shorter timeout for quick metadata snapshots and optional pre-ready setup steps. */
  quickStepMs: number
  /** Duration (ms) above which a single startup step emits an individual slow-step warning. */
  slowStepWarnMs: number
  /** Maximum time (ms) a new provider session waits for post-ready leftover run recovery. */
  providerRunsWaitMs: number
}

export const DEFAULT_STARTUP_TIMINGS: StartupTimings = {
  stepMs: 10_000,
  quickStepMs: 3_000,
  slowStepWarnMs: 2_000,
  providerRunsWaitMs: 15_000,
}

/** Optional startup overrides used by deterministic tests to inject slow dependencies or timings. */
export interface StartupHooks {
  timings?: Partial<StartupTimings>
  stopLeftoverGateways?: typeof stopLeftoverGateways
  sweepPrivateRuns?: typeof sweepPrivateRuns
  clearFlagSettings?: typeof clearFlagSettings
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export type StartupStepOutcome = 'ok' | 'timeout' | 'error'

export interface StartupStepRecord {
  step: string
  ms: number
  outcome: StartupStepOutcome
}

export interface BoundedStepResult<T> {
  value: T
  timedOut: boolean
  /** Resolves once the underlying operation (and optional late callback) finishes. */
  settled: Promise<void>
}

export interface StartupRunnerOptions {
  send(message: HostToMain): void
  log(level: 'info' | 'warn' | 'error', message: string): void
  timings?: Partial<StartupTimings>
  now?: () => number
}

const STEP_NAME_RE = /^[a-z0-9._-]+$/i
const ERROR_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

function safeStepName(step: string): string {
  return STEP_NAME_RE.test(step) ? step : 'step'
}

/** Extracts a path-free error code or name for startup diagnostic logs without leaking messages. */
export function safeErrorReason(error: unknown): string {
  if (!error || typeof error !== 'object') return 'unknown'
  const record = error as { code?: unknown; name?: unknown }
  const rawCode =
    typeof record.code === 'string' && ERROR_TOKEN_RE.test(record.code)
      ? record.code
      : typeof record.code === 'number' && Number.isFinite(record.code)
        ? String(record.code)
        : null
  const rawName =
    typeof record.name === 'string' && ERROR_TOKEN_RE.test(record.name) ? record.name : null
  if (rawCode && rawName && rawName !== 'Error' && rawName !== rawCode) {
    return `${rawName}:${rawCode}`
  }
  return rawCode ?? rawName ?? 'unknown'
}

function isSafeEntryName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')
}

/** Captures existing direct child names of `dir` without following links or failing when absent. */
export async function snapshotDirEntries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter(isSafeEntryName)
  } catch {
    return []
  }
}

let codeReadAt: number | null = null

/** Notes that the process has read its own code, after which it waits for its first message. */
export function noteCodeRead(): void {
  codeReadAt ??= Math.round(process.uptime() * 1000)
}

export class StartupRunner {
  readonly timings: StartupTimings
  private readonly now: () => number
  private readonly startedAt: number
  private readonly steps: StartupStepRecord[] = []
  /** What every step took, also the quick ones of a phase, which the summary leaves out. */
  private readonly took: Record<string, number> = {}

  constructor(private readonly options: StartupRunnerOptions) {
    this.timings = {
      stepMs: options.timings?.stepMs ?? DEFAULT_STARTUP_TIMINGS.stepMs,
      quickStepMs: options.timings?.quickStepMs ?? DEFAULT_STARTUP_TIMINGS.quickStepMs,
      slowStepWarnMs: options.timings?.slowStepWarnMs ?? DEFAULT_STARTUP_TIMINGS.slowStepWarnMs,
      providerRunsWaitMs:
        options.timings?.providerRunsWaitMs ?? DEFAULT_STARTUP_TIMINGS.providerRunsWaitMs,
    }
    this.now = options.now ?? Date.now
    this.startedAt = this.now()
  }

  /** Tells the parent process that startup advanced to a named phase. */
  progress(step: string): void {
    this.options.send({ type: 'host:startup-progress', step: safeStepName(step) })
  }

  /** Returns recorded step timings for logs or tests. */
  records(): readonly StartupStepRecord[] {
    return this.steps.slice()
  }

  /**
   * Measures a required pre-ready step without truncating it, logging a warning when slow.
   * Re-throws failures to the caller after recording duration.
   */
  async measure<T>(
    step: string,
    fn: () => Promise<T>,
    options: { emitProgress?: boolean } = {},
  ): Promise<T> {
    const name = safeStepName(step)
    if (options.emitProgress !== false) this.progress(name)
    const began = this.now()
    try {
      const value = await fn()
      this.record(name, this.elapsed(began), 'ok')
      return value
    } catch (error) {
      this.record(name, this.elapsed(began), 'error', undefined, error)
      throw error
    }
  }

  /** Measures a step that waits for nothing. */
  measureSync<T>(step: string, fn: () => T): T {
    const began = this.now()
    const value = fn()
    this.record(safeStepName(step), this.elapsed(began), 'ok')
    return value
  }

  /**
   * Measures a parallel sub-step inside a broader startup phase. Only adds an entry to the
   * summary when slow or failing so the ready log stays compact while still pinpointing bottlenecks.
   */
  async subStep<T>(step: string, fn: () => Promise<T>): Promise<T> {
    const name = safeStepName(step)
    const began = this.now()
    try {
      const value = await fn()
      const ms = this.elapsed(began)
      this.took[name] = ms
      if (ms >= this.timings.slowStepWarnMs) this.record(name, ms, 'ok')
      return value
    } catch (error) {
      this.record(name, this.elapsed(began), 'error', undefined, error)
      throw error
    }
  }

  /** Convenience wrapper around `bounded` for void pre-ready steps. */
  run(
    step: string,
    fn: () => Promise<unknown>,
    options: {
      quick?: boolean
      emitProgress?: boolean
      onLateSuccess?: () => void | Promise<void>
      onError?: (error: unknown) => void
    } = {},
  ): Promise<BoundedStepResult<void>> {
    return this.bounded<void>(step, () => fn().then(() => undefined), {
      timeoutMs: options.quick ? this.timings.quickStepMs : this.timings.stepMs,
      fallback: undefined,
      emitProgress: options.emitProgress,
      onLateSuccess: options.onLateSuccess,
      onError: options.onError,
    })
  }

  /**
   * Runs a pre-ready step with an explicit time bound. If the step exceeds `timeoutMs`, startup
   * degrades cleanly to `fallback` while letting the operation finish in the background and
   * logging late completion without paths or command lines.
   */
  async bounded<T>(
    step: string,
    fn: () => Promise<T>,
    options: {
      timeoutMs?: number
      fallback: T
      emitProgress?: boolean
      onLateSuccess?: (value: T) => void | Promise<void>
      onError?: (error: unknown) => void
    },
  ): Promise<BoundedStepResult<T>> {
    const name = safeStepName(step)
    const timeoutMs = options.timeoutMs ?? this.timings.stepMs
    if (options.emitProgress !== false) this.progress(name)
    const began = this.now()
    let settledEarly = false
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const work = Promise.resolve().then(fn)
    const backgroundSettled = work.then(
      async (value) => {
        if (!timedOut) return
        const total = this.elapsed(began)
        this.options.log('info', `Startup step "${name}" finished in background after ${total} ms`)
        if (options.onLateSuccess) {
          try {
            await options.onLateSuccess(value)
          } catch (error) {
            this.options.log(
              'warn',
              `Startup step "${name}" background follow-up failed (${safeErrorReason(error)})`,
            )
          }
        }
      },
      (error: unknown) => {
        if (!timedOut) return
        const total = this.elapsed(began)
        this.options.log(
          'warn',
          `Startup step "${name}" failed in background after ${total} ms (${safeErrorReason(error)})`,
        )
        options.onError?.(error)
      },
    )

    return new Promise<BoundedStepResult<T>>((resolve) => {
      const finish = (result: BoundedStepResult<T>): void => {
        if (settledEarly) return
        settledEarly = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        resolve(result)
      }

      timer = setTimeout(() => {
        if (settledEarly) return
        timedOut = true
        this.record(name, this.elapsed(began), 'timeout', timeoutMs)
        finish({
          value: options.fallback,
          timedOut: true,
          settled: backgroundSettled,
        })
      }, timeoutMs)
      timer.unref?.()

      work.then(
        (value) => {
          if (timedOut) return
          this.record(name, this.elapsed(began), 'ok')
          finish({ value, timedOut: false, settled: Promise.resolve() })
        },
        (error: unknown) => {
          if (timedOut) return
          const ms = this.elapsed(began)
          this.record(name, ms, 'error', undefined, error)
          options.onError?.(error)
          finish({ value: options.fallback, timedOut: false, settled: Promise.resolve() })
        },
      )
    })
  }

  /** Emits a single privacy-safe timing line covering all pre-ready steps. */
  logSummary(): string {
    const totalMs = this.elapsed(this.startedAt)
    const parts = this.steps.map(({ step, ms, outcome }) =>
      outcome === 'ok' ? `${step}=${ms}ms` : `${step}=${ms}ms[${outcome}]`,
    )
    const line = `Startup ready in ${totalMs} ms (${parts.join(', ')})`
    this.options.log('info', line)
    const beganAt = Math.max(0, Math.round(process.uptime() * 1000) - totalMs)
    const loadMs = Math.min(codeReadAt ?? beganAt, beganAt)
    writePerfRecord('agent-host', 'startup', {
      // The process first reads its own code, then waits for what the steps go by.
      loadMs,
      waitMs: beganAt - loadMs,
      totalMs,
      took: { ...this.took },
    })
    return line
  }

  private elapsed(since: number): number {
    return Math.max(0, Math.round(this.now() - since))
  }

  private record(
    step: string,
    ms: number,
    outcome: StartupStepOutcome,
    limitMs?: number,
    error?: unknown,
  ): void {
    this.steps.push({ step, ms, outcome })
    this.took[step] = ms
    if (outcome === 'timeout') {
      this.options.log(
        'warn',
        `Startup step "${step}" timed out after ${limitMs ?? ms} ms; continuing in background`,
      )
    } else if (outcome === 'error') {
      this.options.log(
        'warn',
        `Startup step "${step}" failed after ${ms} ms (${safeErrorReason(error)})`,
      )
    } else if (ms >= this.timings.slowStepWarnMs) {
      this.options.log('warn', `Startup step "${step}" took ${ms} ms`)
    }
  }
}

export interface PreHostStartupResult {
  options: HostOptions
  moves: ProjectFolderMove[]
  last: ProjectFolderChangeResult | null
  flagDir: string
  runsFolder: string
  leftoverFlagEntries: string[]
  leftoverRuns: string[]
}

/** Runs folder-change recovery, legacy harness migration, and pre-ready leftover snapshots. */
export async function runPreHostStartup(
  given: HostOptions,
  startup: StartupRunner,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<PreHostStartupResult> {
  const { options, moves, last } = await startup.measure('folder-change', () =>
    beginFolderChange(given),
  )
  await startup.measure('harness-installs', () =>
    moveHarnessInstalls(
      path.join(options.userDataPath, 'agents'),
      harnessesFolder(options),
      (message) => log('warn', message),
    ),
  )
  const flagDir = flagSettingsFolder(options.userDataPath)
  const runsFolder = privateRunsFolder(options.userDataPath)
  const {
    value: [leftoverFlagEntries, leftoverRuns],
  } = await startup.bounded(
    'cleanup-snapshot',
    () => Promise.all([snapshotDirEntries(flagDir), snapshotDirEntries(runsFolder)]),
    { timeoutMs: startup.timings.quickStepMs, fallback: [[], []] as [string[], string[]] },
  )
  sweepLeftoverWritesLater(options.userDataPath, (message) => log('info', message))
  return { options, moves, last, flagDir, runsFolder, leftoverFlagEntries, leftoverRuns }
}

export interface PostReadyCleanupParams {
  platform: Platform
  flagDir: string
  leftoverFlagEntries: readonly string[]
  runsFolder: string
  leftoverRuns: readonly string[]
  hooks?: StartupHooks
  log(level: 'info' | 'warn', message: string): void
  now?: () => number
}

export interface ProviderRunsGate {
  /** Waits up to `timeoutMs` for post-ready leftover provider-run recovery to settle. */
  wait(): Promise<void>
  /** Connects the post-ready provider-runs cleanup promise once launched after `host:ready`. */
  attach(cleanup: Promise<void>): void
}

/**
 * Coordinates newly started provider sessions with post-ready leftover provider-run recovery so
 * crashed SQLite mirrors are synced back to the user's database before creating a new mirror,
 * while bounding the wait so a wedged leftover process can never hang session startup forever.
 */
export function createProviderRunsGate(
  active: boolean,
  timeoutMs: number,
  log: (level: 'info' | 'warn', message: string) => void,
): ProviderRunsGate {
  const deferred = Promise.withResolvers<void>()
  let settled = !active
  if (settled) deferred.resolve()
  const markSettled = (): void => {
    if (settled) return
    settled = true
    deferred.resolve()
  }
  return {
    attach(cleanup: Promise<void>): void {
      if (settled) return
      void cleanup.then(markSettled, markSettled)
    },
    wait(): Promise<void> {
      if (settled) return Promise.resolve()
      if (timeoutMs <= 0) {
        log('warn', 'Timed out waiting for leftover provider run recovery after 0 ms; continuing')
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          log(
            'warn',
            `Timed out waiting for leftover provider run recovery after ${timeoutMs} ms; continuing`,
          )
          resolve()
        }, timeoutMs)
        timer.unref?.()
        void deferred.promise.then(() => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

export interface PostReadyCleanupResult {
  done: Promise<void>
  providerRuns: Promise<void>
}

/**
 * Runs leftover Claude flag-settings and model-provider gateway/private-run cleanups after
 * `host:ready`, strictly scoped to entries snapshotted before startup so newly created sessions
 * and runs are never touched.
 */
export function runPostReadyCleanups(params: PostReadyCleanupParams): PostReadyCleanupResult {
  const now = params.now ?? Date.now
  const clearFlags = params.hooks?.clearFlagSettings ?? clearFlagSettings
  const stopGateways = params.hooks?.stopLeftoverGateways ?? stopLeftoverGateways
  const sweepRuns = params.hooks?.sweepPrivateRuns ?? sweepPrivateRuns

  const tasks: Promise<void>[] = []

  if (params.leftoverFlagEntries.length > 0) {
    const began = now()
    tasks.push(
      clearFlags(params.flagDir, params.leftoverFlagEntries)
        .then(() => {
          const ms = Math.max(0, Math.round(now() - began))
          params.log('info', `Post-ready cleanup "claude-flag-settings" finished in ${ms} ms`)
        })
        .catch((error: unknown) => {
          const ms = Math.max(0, Math.round(now() - began))
          params.log(
            'warn',
            `Post-ready cleanup "claude-flag-settings" failed after ${ms} ms (${safeErrorReason(error)})`,
          )
        }),
    )
  }

  let providerRuns: Promise<void> = Promise.resolve()
  if (params.leftoverRuns.length > 0) {
    const began = now()
    providerRuns = stopGateways(params.runsFolder, {
      platform: params.platform,
      onlyRuns: params.leftoverRuns,
      log: (level, message) => params.log(level, message),
    })
      .catch((error: unknown) => {
        params.log(
          'warn',
          `Could not stop leftover provider run daemons after startup (${safeErrorReason(error)})`,
        )
      })
      .then(() => sweepRuns(params.runsFolder, { onlyRuns: params.leftoverRuns }))
      .then(
        () => {
          const ms = Math.max(0, Math.round(now() - began))
          params.log('info', `Post-ready cleanup "provider-runs" finished in ${ms} ms`)
        },
        (error: unknown) => {
          const ms = Math.max(0, Math.round(now() - began))
          params.log(
            'warn',
            `Post-ready cleanup "provider-runs" failed after ${ms} ms (${safeErrorReason(error)})`,
          )
        },
      )
    tasks.push(providerRuns)
  }

  return {
    done: Promise.all(tasks).then(() => undefined),
    providerRuns,
  }
}

export interface PostReadyBackfillsParams {
  platform: Platform
  userDataPath: string
  pre: Pick<PreHostStartupResult, 'flagDir' | 'leftoverFlagEntries' | 'runsFolder' | 'leftoverRuns'>
  providerRunsGate?: ProviderRunsGate
  pendingFileAccessReopen: FileAccessReopenFile | null
  hooks?: StartupHooks
  log(level: 'info' | 'warn', message: string): void
  now?: () => number
  reconcileRoutines(): Promise<void>
  startRoutines(): void
  loadAutofix(): Promise<void>
  claimArtifactOwners(owners: readonly { id: string; accountId: string }[]): Promise<number>
  probeFileAccess(): Promise<FileAccessStatus>
  reconcileFileAccessReopen(pending: FileAccessReopenFile): Promise<unknown>
}

/** Schedules non-blocking backfills, reopen checks, and snapshot cleanups after `host:ready`. */
export function startPostReadyBackfills(params: PostReadyBackfillsParams): PostReadyCleanupResult {
  void params
    .reconcileRoutines()
    .catch((error: unknown) => {
      params.log('warn', `Could not reconcile active routine runs (${safeErrorReason(error)})`)
    })
    .finally(() => {
      params.startRoutines()
    })
  void params.loadAutofix().catch((error: unknown) => {
    params.log('warn', `Could not load auto-fix watches: ${(error as Error).message}`)
  })
  void readLegacyKettuOwners(params.userDataPath)
    .then((owners) => (owners.length > 0 ? params.claimArtifactOwners(owners) : 0))
    .catch((error: unknown) => {
      params.log(
        'warn',
        `Could not backfill legacy artifact ownership: ${(error as Error).message}`,
      )
    })
  if (params.pendingFileAccessReopen && params.platform === 'darwin') {
    const pending = params.pendingFileAccessReopen
    setTimeout(() => {
      void params
        .probeFileAccess()
        .then((status) => (status === 'granted' ? params.reconcileFileAccessReopen(pending) : null))
        .catch((error: unknown) => {
          params.log('warn', `Could not resume reopened file access session: ${String(error)}`)
        })
    }, 150).unref?.()
  }
  const cleanups = runPostReadyCleanups({
    platform: params.platform,
    flagDir: params.pre.flagDir,
    leftoverFlagEntries: params.pre.leftoverFlagEntries,
    runsFolder: params.pre.runsFolder,
    leftoverRuns: params.pre.leftoverRuns,
    hooks: params.hooks,
    log: params.log,
    now: params.now,
  })
  params.providerRunsGate?.attach(cleanups.providerRuns)
  return cleanups
}

export interface StartupStoresLoaders {
  scratchReady(): Promise<void>
  projects(): Promise<void>
  sessions(): Promise<void>
  remembered(): Promise<AgentsFile>
  updates(): Promise<AgentUpdatesFile>
  registryListing(): Promise<RegistryListingFile>
  harnessManifest(): Promise<HarnessManifestFile>
  trees(): Promise<void>
  agentOptions(): Promise<void>
  gateways(): Promise<void>
  preparedRecords(): Promise<void>
  mcpAnswers(): Promise<void>
  mcpToolChanges(): Promise<void>
  findBridge(): Promise<void>
  attachments(): Promise<void>
  artifactService(): Promise<void>
  routines(): Promise<void>
  memory(): Promise<void>
  workflowLibrary(): Promise<void>
  plugins(): Promise<unknown>
  workflowSuggestions(): Promise<void>
  userDataPath: string
  log: LogFn
  providerLibrary(): Promise<void>
  agentProviders(): Promise<AgentProvidersFile>
  agentInbox(): Promise<void>
}

export interface LoadedStartupStores {
  remembered: AgentsFile
  updates: AgentUpdatesFile
  listing: RegistryListingFile
  manifest: HarnessManifestFile
  pendingUpdateResume: UpdateResumeFile | null
  loadedAgentProviders: AgentProvidersFile
}

/** Loads all core pre-ready stores in parallel with per-store bounds and slow-step logging. */
export function loadStartupStores(
  startup: StartupRunner,
  loaders: StartupStoresLoaders,
): Promise<LoadedStartupStores> {
  return startup.measure('stores', async () => {
    const [
      ,
      ,
      ,
      remembered,
      updates,
      listing,
      manifest,
      pendingUpdateResume,
      loadedAgentProviders,
    ] = await Promise.all([
      startup.run('store.scratch', loaders.scratchReady, { quick: true, emitProgress: false }),
      startup.subStep('store.projects', loaders.projects),
      startup.subStep('store.sessions', loaders.sessions),
      startup.subStep('store.agents', loaders.remembered),
      startup.subStep('store.agent-updates', loaders.updates),
      startup.subStep('store.registry', loaders.registryListing),
      startup.subStep('store.harness-manifest', loaders.harnessManifest),
      startup
        .bounded(
          'store.update-resume',
          () => consumeUpdateResume(loaders.userDataPath, { log: loaders.log }),
          {
            timeoutMs: startup.timings.quickStepMs,
            fallback: null,
            emitProgress: false,
          },
        )
        .then((result) => result.value),
      startup.subStep('store.agent-providers', loaders.agentProviders),
      startup.subStep('store.process-trees', loaders.trees),
      startup.subStep('store.agent-options', loaders.agentOptions),
      startup.subStep('store.gateways', loaders.gateways),
      startup.subStep('store.prepared', loaders.preparedRecords),
      startup.subStep('store.mcp-answers', loaders.mcpAnswers),
      startup.subStep('store.mcp-tool-changes', loaders.mcpToolChanges),
      startup.run('store.bridge', loaders.findBridge, { quick: true, emitProgress: false }),
      startup.subStep('store.attachments', loaders.attachments),
      startup.subStep('store.artifact-service', loaders.artifactService),
      startup.subStep('store.routines', loaders.routines),
      startup.subStep('store.memory', loaders.memory),
      startup.subStep('store.workflows', loaders.workflowLibrary),
      startup.subStep('store.plugins', loaders.plugins),
      startup.subStep('store.workflow-suggestions', loaders.workflowSuggestions),
      startup.subStep('store.providers', loaders.providerLibrary),
      startup.subStep('store.agent-inbox', loaders.agentInbox),
    ])
    return { remembered, updates, listing, manifest, pendingUpdateResume, loadedAgentProviders }
  })
}

/** Reads pending macOS Full Disk Access reopen marker with a quick startup bound. */
export async function readPendingFileAccessReopen(
  startup: StartupRunner,
  userDataPath: string,
  log: LogFn,
): Promise<FileAccessReopenFile | null> {
  const { value } = await startup.bounded(
    'file-access-reopen',
    () => consumeFileAccessReopen(userDataPath, { log }),
    { timeoutMs: startup.timings.quickStepMs, fallback: null },
  )
  return value
}

export interface PostReadyAgentsParams {
  agentsDetected: Promise<unknown>
  worktreesChecked: Promise<unknown>
  envReady(): Promise<void>
  checkActiveProxies(): Promise<unknown>
  onAgentsDetected(): void
  onWorktreesChecked(): void
  scheduleUpdateAutoResume?: () => void
}

/** Runs background post-ready tasks chained on environment, agent detection, and worktree checks. */
export function startPostReadyAgents(params: PostReadyAgentsParams): void {
  void params
    .envReady()
    .then(() => params.checkActiveProxies())
    .catch(() => {})
  void params.agentsDetected.then(() => params.onAgentsDetected())
  params.scheduleUpdateAutoResume?.()
  void params.worktreesChecked.catch(() => {}).then(() => params.onWorktreesChecked())
}
