// Bounded, observable startup orchestration for AgentHost: reports progress to the parent process,
// measures and logs per-step durations without paths or command lines, bounds pre-ready steps, and
// runs snapshot-safe leftover cleanups after host:ready so newly created runs stay untouched.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { FileAccessStatus } from '@shared/file-access'
import type { HostToMain } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { ProjectFolderChangeResult, ProjectFolderMove } from '@shared/project-move'
import { readLegacyKettuOwners } from '../artifacts/legacy-owners'
import { clearFlagSettings, flagSettingsFolder } from '../claude/flag-settings'
import { consumeFileAccessReopen, type PendingFileAccessReopen } from '../file-access/reopen'
import type {
  AgentProvidersFile,
  AgentsFile,
  AgentUpdatesFile,
  HarnessManifestFile,
  RegistryListingFile,
} from '../storage'
import { consumeUpdateResume, type UpdateResumeFile } from '../update-resume'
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
}

export const DEFAULT_STARTUP_TIMINGS: StartupTimings = {
  stepMs: 10_000,
  quickStepMs: 3_000,
  slowStepWarnMs: 2_000,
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

function safeStepName(step: string): string {
  return STEP_NAME_RE.test(step) ? step : 'step'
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

export class StartupRunner {
  readonly timings: StartupTimings
  private readonly now: () => number
  private readonly startedAt: number
  private readonly steps: StartupStepRecord[] = []

  constructor(private readonly options: StartupRunnerOptions) {
    this.timings = {
      stepMs: options.timings?.stepMs ?? DEFAULT_STARTUP_TIMINGS.stepMs,
      quickStepMs: options.timings?.quickStepMs ?? DEFAULT_STARTUP_TIMINGS.quickStepMs,
      slowStepWarnMs: options.timings?.slowStepWarnMs ?? DEFAULT_STARTUP_TIMINGS.slowStepWarnMs,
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
      this.record(name, this.elapsed(began), 'error')
      throw error
    }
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
      if (ms >= this.timings.slowStepWarnMs) this.record(name, ms, 'ok')
      return value
    } catch (error) {
      this.record(name, this.elapsed(began), 'error')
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
          } catch {
            this.options.log('warn', `Startup step "${name}" background follow-up failed`)
          }
        }
      },
      (error: unknown) => {
        if (!timedOut) return
        const total = this.elapsed(began)
        this.options.log('warn', `Startup step "${name}" failed in background after ${total} ms`)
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
          this.record(name, ms, 'error')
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
    return line
  }

  private elapsed(since: number): number {
    return Math.max(0, Math.round(this.now() - since))
  }

  private record(step: string, ms: number, outcome: StartupStepOutcome, limitMs?: number): void {
    this.steps.push({ step, ms, outcome })
    if (outcome === 'timeout') {
      this.options.log(
        'warn',
        `Startup step "${step}" timed out after ${limitMs ?? ms} ms; continuing in background`,
      )
    } else if (outcome === 'error') {
      this.options.log('warn', `Startup step "${step}" failed after ${ms} ms`)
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
  await startup.run('harness-installs', () =>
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

/**
 * Runs leftover Claude flag-settings and model-provider gateway/private-run cleanups after
 * `host:ready`, strictly scoped to entries snapshotted before startup so newly created sessions
 * and runs are never touched.
 */
export function runPostReadyCleanups(params: PostReadyCleanupParams): Promise<void> {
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
        .catch(() => {
          const ms = Math.max(0, Math.round(now() - began))
          params.log('warn', `Post-ready cleanup "claude-flag-settings" failed after ${ms} ms`)
        }),
    )
  }

  if (params.leftoverRuns.length > 0) {
    const began = now()
    tasks.push(
      stopGateways(params.runsFolder, {
        platform: params.platform,
        onlyRuns: params.leftoverRuns,
        log: (level, message) => params.log(level, message),
      })
        .catch(() => {
          params.log('warn', 'Could not stop leftover provider run daemons after startup')
        })
        .then(() => sweepRuns(params.runsFolder, { onlyRuns: params.leftoverRuns }))
        .then(
          () => {
            const ms = Math.max(0, Math.round(now() - began))
            params.log('info', `Post-ready cleanup "provider-runs" finished in ${ms} ms`)
          },
          () => {
            const ms = Math.max(0, Math.round(now() - began))
            params.log('warn', `Post-ready cleanup "provider-runs" failed after ${ms} ms`)
          },
        ),
    )
  }

  return Promise.all(tasks).then(() => undefined)
}

export interface PostReadyBackfillsParams extends PostReadyCleanupParams {
  userDataPath: string
  pendingFileAccessReopen: PendingFileAccessReopen | null
  loadAutofix(): Promise<void>
  claimArtifactOwners(owners: readonly { id: string; accountId: string }[]): Promise<number>
  probeFileAccess(): Promise<FileAccessStatus>
  reconcileFileAccessReopen(pending: PendingFileAccessReopen): Promise<unknown>
}

/** Schedules non-blocking backfills, reopen checks, and snapshot cleanups after `host:ready`. */
export function startPostReadyBackfills(params: PostReadyBackfillsParams): void {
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
  void runPostReadyCleanups(params)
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
  preparedRecords(): Promise<void>
  mcpAnswers(): Promise<void>
  mcpToolChanges(): Promise<void>
  findBridge(): Promise<void>
  attachments(): Promise<void>
  artifactService(): Promise<void>
  routines(): Promise<void>
  memory(): Promise<void>
  workflowLibrary(): Promise<void>
  plugins(): Promise<void>
  workflowSuggestions(): Promise<void>
  userDataPath: string
  log(level: 'info' | 'warn', message: string): void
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
      loaders.remembered(),
      loaders.updates(),
      loaders.registryListing(),
      loaders.harnessManifest(),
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
      loaders.agentProviders(),
      loaders.trees(),
      loaders.agentOptions(),
      loaders.preparedRecords(),
      loaders.mcpAnswers(),
      loaders.mcpToolChanges(),
      startup.run('store.bridge', loaders.findBridge, { quick: true, emitProgress: false }),
      loaders.attachments(),
      startup.subStep('store.artifact-service', loaders.artifactService),
      startup.subStep('store.routines', loaders.routines),
      loaders.memory(),
      loaders.workflowLibrary(),
      startup.subStep('store.plugins', loaders.plugins),
      loaders.workflowSuggestions(),
      startup.subStep('store.providers', loaders.providerLibrary),
      loaders.agentInbox(),
    ])
    return { remembered, updates, listing, manifest, pendingUpdateResume, loadedAgentProviders }
  })
}

/** Reads pending macOS Full Disk Access reopen marker with a quick startup bound. */
export async function readPendingFileAccessReopen(
  startup: StartupRunner,
  userDataPath: string,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<PendingFileAccessReopen | null> {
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
