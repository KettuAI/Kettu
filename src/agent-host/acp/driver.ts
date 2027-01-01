// ACP over the stdio of the agent's process: the driver of every agent that speaks ACP.
// Negotiates ACP v2 automatically and falls back to ACP v1 for v1-only agents.

import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentDefinition } from '../catalog'
import { STOP_TIMINGS } from '../agent-process'
import type { ConnectionHooks } from '../connection'
import type { AgentTransport, DriverContext, HostedDriver, ProcessDriver } from '../driver'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { FolderConnections, type ProviderProcessLaunch } from '../folder-connections'
import { OmpRequestLog } from '../omp/request-log'
import { scopeAgyProviderLaunch } from '../providers/acp-launch-antigravity'
import { stopHermesGateway, type ProviderDaemon } from '../providers/hermes-gateway'
import { createPrivateRun, type PrivateRun } from '../providers/private-run'
import { agyGeminiDir, resolveAgyAppDataDirInGeminiDir } from './agy-store'
import type { AcpHooks } from './connection'
import { createAcpStderrTracker, ensureBinaryDirOnPath } from './crow-mcp'
import { DualAcpConnection } from './negotiate'
import { restoreOmpConfig } from './omp-access'

function mergeEnv(
  base: Env,
  overrides: Readonly<Record<string, string | undefined>>,
  platform: Platform,
): Env {
  const merged: Env = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    deleteEnv(merged, key, platform)
    merged[key] = value
  }
  return merged
}

function connect(
  transport: AgentTransport,
  context: DriverContext,
  extraHooks?: Pick<AcpHooks, 'agyGeminiDir' | 'agyAppDataDir' | 'stderr'>,
): DualAcpConnection {
  const { def, hooks, spec, env, home, platform, process } = context
  const requestLog =
    harnessOf(def.id) === 'omp' && env && platform ? OmpRequestLog.of(env, home, platform) : null
  return DualAcpConnection.connect(transport, {
    ...hooks,
    ...(requestLog ? { requestLog } : {}),
    ...(extraHooks ?? {}),
    agentId: def.id,
    name: def.name,
    ...(def.movedAccounts ? { movedAccounts: def.movedAccounts } : {}),
    ...(def.stackableCommands ? { stackableCommands: def.stackableCommands } : {}),
    ...(spec ? { spec } : {}),
    ...(env ? { env } : {}),
    ...(home ? { home } : {}),
    ...(platform ? { platform } : {}),
    ...(process ? { process } : {}),
  })
}

function geminiDirFromArgs(args: readonly string[] | undefined): string | undefined {
  if (!args) return undefined
  let found: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if ((arg === '--gemini-dir' || arg === '--gemini_dir') && i + 1 < args.length) {
      found = args[++i]
    } else if (arg.startsWith('--gemini-dir=')) {
      found = arg.slice('--gemini-dir='.length)
    } else if (arg.startsWith('--gemini_dir=')) {
      found = arg.slice('--gemini_dir='.length)
    }
  }
  return found || undefined
}

/**
 * Maximum time to wait for a provider child process to exit after its ACP connection closes before
 * tearing down its private run directory. Covers `STOP_TIMINGS.eofMs` plus termination fallback
 * (`taskkill /T /F` on Windows or SIGTERM/SIGKILL on POSIX).
 */
export const PROVIDER_CHILD_EXIT_WAIT_MS = STOP_TIMINGS.eofMs + STOP_TIMINGS.termMs * 2

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface ChildExitTracker {
  wait(timeoutMs: number): Promise<void>
}

function trackChildExit(child: ChildProcess | undefined): ChildExitTracker {
  if (
    !child ||
    typeof child.once !== 'function' ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return { wait: () => Promise.resolve() }
  }
  let exited = false
  let onWaitDone: (() => void) | null = null
  const cleanup = (): void => {
    child.removeListener?.('exit', onExit)
    child.removeListener?.('close', onExit)
    child.removeListener?.('error', onError)
  }
  const onExit = (): void => {
    if (exited) return
    exited = true
    cleanup()
    const resolve = onWaitDone
    onWaitDone = null
    resolve?.()
  }
  const onError = (): void => {
    // 'error' without a pid means spawn itself failed and 'exit' will not follow.
    if (!child.pid) onExit()
  }
  child.once('exit', onExit)
  child.once('close', onExit)
  if (typeof child.on === 'function') child.on('error', onError)
  return {
    wait(timeoutMs: number): Promise<void> {
      if (exited || child.exitCode !== null || child.signalCode !== null || timeoutMs <= 0) {
        cleanup()
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        const finishWait = (): void => {
          clearTimeout(timer)
          onWaitDone = null
          cleanup()
          resolve()
        }
        const timer = setTimeout(finishWait, timeoutMs)
        timer.unref?.()
        onWaitDone = finishWait
      })
    },
  }
}

function restoreConfig(
  config: readonly ConfigOption[],
  legacy?: unknown,
  agentId?: AgentId,
): ConfigOption[] {
  if (agentId && harnessOf(agentId) === 'omp') {
    return restoreOmpConfig(config, legacy)
  }
  return [...config]
}

export const ACP_DRIVER: ProcessDriver = { kind: 'process', connect, restoreConfig }

/**
 * ACP for a harness whose process applies a folder's own config to every session and turns it off
 * only for all of them with `folderConfigOff`: the host runs one process with it on for every
 * session, and a second without it for the folders whose own settings the user let apply.
 */
export const ACP_FOLDERS_DRIVER: HostedDriver = {
  kind: 'hosted',
  restoreConfig,
  connect: (context) => {
    const off = context.folderConfigOff ?? {}
    const offArgs = context.folderConfigOffArgs ?? []
    const platform: Platform = context.platform ?? (process.platform as Platform)
    const start = (
      env: Env,
      cwd?: string,
      signal?: AbortSignal,
      extraArgs?: readonly string[],
      options: {
        argsBefore?: readonly string[]
        hooks?: ConnectionHooks
        onSpawn?: (child: ChildProcess) => void
      } = {},
    ) => {
      const startedAt = Date.now()
      const args = options.argsBefore?.length
        ? [
            ...withArgsBefore(context.spec.args, context.def.launch, options.argsBefore),
            ...(extraArgs ?? []),
          ]
        : extraArgs?.length
          ? [...context.spec.args, ...extraArgs]
          : context.spec.args
      const launchEnv = context.spec.env ? mergeEnv(env, context.spec.env, platform) : env
      const child = context.spawn({
        command: context.spec.command,
        args,
        ...(cwd ? { cwd } : {}),
        env: launchEnv,
        ...(signal ? { signal } : {}),
      })
      options.onSpawn?.(child)
      return connect(
        { kind: 'stdio', stdin: child.stdin!, stdout: child.stdout! },
        {
          ...context,
          ...(options.hooks ? { hooks: options.hooks } : {}),
          env: launchEnv,
          ...(child.pid !== undefined ? { process: { pid: child.pid, startedAt } } : {}),
        },
      )
    }
    return new FolderConnections({
      make: (held) =>
        held
          ? start(mergeEnv(context.env, off, platform), undefined, undefined, offArgs)
          : start(context.env),
      makeForProvider: (held, launch, cwd, signal) =>
        startOnRun(
          context.providerRuns,
          launch,
          platform,
          (resolved, onSpawn) => {
            const base = held ? mergeEnv(context.env, off, platform) : context.env
            const args = held ? [...offArgs, ...(resolved.args ?? [])] : resolved.args
            return start(mergeEnv(base, resolved.env, platform), cwd, signal, args, {
              ...(resolved.argsBefore ? { argsBefore: resolved.argsBefore } : {}),
              // The process runs on the provider's key, so it says nothing of the user's account.
              hooks: providerHooks(context.hooks),
              onSpawn,
            })
          },
          {
            log: context.hooks.log,
            ...(context.waitForProviderRunsReady
              ? { waitForRunsReady: context.waitForProviderRunsReady }
              : {}),
          },
        ),
    })
  },
}

/** Whether a launch needs the folder of a run of its own, for files or mirrors of the user's. */
function needsPrivateRun(launch: ProviderProcessLaunch): boolean {
  return (
    Object.keys(launch.files ?? {}).length > 0 ||
    (launch.mirrors?.length ?? 0) > 0 ||
    (launch.checks?.length ?? 0) > 0
  )
}

export interface StartOnRunOptions {
  log?: ConnectionHooks['log']
  stopDaemon?: (daemon: ProviderDaemon, run: PrivateRun) => Promise<void>
  /** Injectable private-run factory, for deterministic cleanup tests. */
  createRun?: typeof createPrivateRun
  /** Waits (bounded) for leftover provider-run recovery before creating a new private run. */
  waitForRunsReady?: () => Promise<void>
  /** Maximum time (ms) to wait for the spawned child to exit before removing the private run dir. */
  childExitTimeoutMs?: number
}

/**
 * Starts the process of a session on a model provider. A launch with files, mirrors or checks
 * gets a folder of a run of its own, which replaces the token in its environment and arguments and
 * is removed once the process ends. A daemon the process leaves running is stopped first, with
 * `stopDaemon`, since it still reads that folder.
 */
export async function startOnRun<C extends { closed: Promise<void> }>(
  runs: string | undefined,
  launch: ProviderProcessLaunch,
  platform: Platform,
  start: (
    resolved: {
      env: Readonly<Record<string, string>>
      argsBefore: readonly string[] | undefined
      args: readonly string[] | undefined
    },
    onSpawn: (child: ChildProcess) => void,
  ) => C,
  options: StartOnRunOptions = {},
): Promise<C> {
  const {
    log,
    stopDaemon,
    createRun = createPrivateRun,
    childExitTimeoutMs = PROVIDER_CHILD_EXIT_WAIT_MS,
  } = options
  let run: PrivateRun | null = null
  let childSpawned = false
  let childTracker: ChildExitTracker | undefined
  if (needsPrivateRun(launch)) {
    if (!runs) {
      throw new Error('This host has no folder for the files of a session on a model provider')
    }
    await options.waitForRunsReady?.()
    run = await createRun(runs, {
      files: launch.files ?? {},
      ...(launch.mirrors ? { mirrors: launch.mirrors } : {}),
      ...(launch.checks ? { checks: launch.checks } : {}),
      env: launch.env,
      argsBefore: launch.argsBefore ?? [],
      args: launch.args ?? [],
      platform,
    })
  }
  let finishing: Promise<void> | null = null
  const finish = (owned: PrivateRun): Promise<void> => {
    finishing ??= (async () => {
      // Wait for the child to exit so any mirrored SQLite WAL flushes cleanly and Windows file
      // handles release before removing the private run folder.
      await childTracker?.wait(childExitTimeoutMs)
      if (launch.daemon && stopDaemon) {
        await Promise.resolve()
          .then(() => stopDaemon(launch.daemon!, owned))
          .catch((error: unknown) => {
            log?.('warn', `Failed to stop provider daemon: ${errorMessage(error)}`)
          })
      }
      await Promise.resolve()
        .then(() => owned.remove())
        .catch((error: unknown) => {
          log?.('warn', `Failed to remove private provider run folder: ${errorMessage(error)}`)
        })
    })()
    return finishing
  }
  try {
    const connection = start(
      {
        env: run?.env ?? launch.env,
        argsBefore: run?.argsBefore ?? launch.argsBefore,
        args: run?.args ?? launch.args,
      },
      (child) => {
        childSpawned = true
        if (run) childTracker = trackChildExit(child)
      },
    )
    const owned = run
    if (owned) {
      void connection.closed
        .catch(() => {})
        .then(() => finish(owned))
        .catch((error: unknown) => {
          log?.('warn', `Failed to clean up private provider run folder: ${errorMessage(error)}`)
        })
    }
    return connection
  } catch (error) {
    if (run) {
      const owned = run
      if (childSpawned) {
        // FolderConnections aborts the spawn signal once makeForProvider rejects; wait for exit
        // and clean up without blocking that abort.
        void finish(owned).catch((cleanupError: unknown) => {
          log?.(
            'warn',
            `Failed to clean up private provider run folder: ${errorMessage(cleanupError)}`,
          )
        })
      } else {
        await finish(owned).catch((cleanupError: unknown) => {
          log?.(
            'warn',
            `Failed to clean up private provider run folder: ${errorMessage(cleanupError)}`,
          )
        })
      }
    }
    throw error
  }
}

/**
 * The launch arguments with `before` ahead of the words the catalog launches the harness with, its
 * subcommand, such as `acp` after the path of its script. They go first when those words are not
 * at the end, as for a launch that was changed since.
 */
function withArgsBefore(
  args: readonly string[],
  launch: AgentDefinition['launch'],
  before: readonly string[] | undefined,
): string[] {
  if (!before || before.length === 0) return [...args]
  const words =
    launch.kind === 'binary' || launch.kind === 'package' || launch.kind === 'uvx'
      ? (launch.args ?? [])
      : []
  const at = args.length - words.length
  const atEnd = at >= 0 && words.every((word, index) => args[at + index] === word)
  return atEnd ? [...args.slice(0, at), ...before, ...args.slice(at)] : [...before, ...args]
}

/**
 * The launch arguments without the words the catalog launches the harness with, its subcommand
 * such as `acp`, for a command of the same harness that goes before another subcommand. Nothing
 * but the subcommand is kept when the launch was changed so that it does not end with them.
 */
function launchPrefix(args: readonly string[], launch: AgentDefinition['launch']): string[] {
  const words =
    launch.kind === 'binary' || launch.kind === 'package' || launch.kind === 'uvx'
      ? (launch.args ?? [])
      : []
  const at = args.length - words.length
  return at >= 0 && words.every((word, index) => args[at + index] === word) ? args.slice(0, at) : []
}

/**
 * What a connection to a process on a model provider reports of the agent itself. The process
 * runs on the provider's key, so it says nothing of the user's own account, plan or sign-in, and
 * a refusal of its key must not read as the agent being signed out.
 */
function providerHooks(hooks: ConnectionHooks): ConnectionHooks {
  return {
    traffic: hooks.traffic,
    ignored: hooks.ignored,
    log: hooks.log,
    account: () => {},
    ...(hooks.isBusy ? { isBusy: hooks.isBusy } : {}),
    ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
  }
}

/**
 * ACP for a harness that takes the model API of a session in its environment, arguments or a
 * config file for the whole process: one process serves every session on the user's own account,
 * and each session on a model provider runs on a process of its own, started with the provider's
 * launch and in the session's folder, which stops with the session.
 */
export const ACP_PROVIDERS_DRIVER: HostedDriver = {
  kind: 'hosted',
  restoreConfig,
  connect: (context) => {
    const platform: Platform = context.platform ?? (process.platform as Platform)
    const start = (options: {
      env: Env
      /** Applied last, over the catalog's own variables. */
      overrides?: Readonly<Record<string, string>>
      argsBefore?: readonly string[]
      args?: readonly string[]
      cwd?: string
      signal?: AbortSignal
      hooks?: ConnectionHooks
      onSpawn?: (child: ChildProcess) => void
    }) => {
      const startedAt = Date.now()
      const args = [
        ...withArgsBefore(context.spec.args, context.def.launch, options.argsBefore),
        ...(options.args ?? []),
      ]
      const base = context.spec.env
        ? mergeEnv(options.env, context.spec.env, platform)
        : options.env
      const mergedEnv = options.overrides ? mergeEnv(base, options.overrides, platform) : base
      const isCrow = harnessOf(context.def.id) === 'crow-cli'
      const launchEnv = isCrow
        ? ensureBinaryDirOnPath(mergedEnv, context.spec.command, platform)
        : mergedEnv
      const child = context.spawn({
        command: context.spec.command,
        args,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: launchEnv,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      options.onSpawn?.(child)
      const stderr = isCrow
        ? createAcpStderrTracker(child.stderr, { platform, env: launchEnv })
        : undefined
      const geminiDir =
        harnessOf(context.def.id) === 'antigravity'
          ? (geminiDirFromArgs(args) ??
            agyGeminiDir(
              context.home ??
                getEnv(launchEnv, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform),
              platform,
            ))
          : undefined
      const connection = connect(
        { kind: 'stdio', stdin: child.stdin!, stdout: child.stdout! },
        {
          ...context,
          ...(options.hooks ? { hooks: options.hooks } : {}),
          env: launchEnv,
          ...(child.pid !== undefined ? { process: { pid: child.pid, startedAt } } : {}),
        },
        geminiDir || stderr
          ? {
              ...(geminiDir
                ? {
                    agyGeminiDir: geminiDir,
                    agyAppDataDir: (id: string) => resolveAgyAppDataDirInGeminiDir(id, geminiDir),
                  }
                : {}),
              ...(stderr ? { stderr } : {}),
            }
          : undefined,
      )
      if (stderr) {
        const scheduleDispose = (): void => {
          const timer = setTimeout(() => stderr.dispose(), 250)
          timer.unref?.()
        }
        void connection.closed.then(scheduleDispose, scheduleDispose)
      }
      return connection
    }
    return new FolderConnections({
      shared: true,
      make: () => start({ env: context.env }),
      makeForProvider: async (_held, launch, cwd, signal, sessionId) =>
        startOnRun(
          context.providerRuns,
          sessionId && harnessOf(context.def.id) === 'antigravity'
            ? await scopeAgyProviderLaunch(launch, sessionId)
            : launch,
          platform,
          (resolved, onSpawn) =>
            start({
              env: context.env,
              overrides: resolved.env,
              argsBefore: resolved.argsBefore,
              args: resolved.args,
              cwd,
              signal,
              hooks: providerHooks(context.hooks),
              onSpawn,
            }),
          {
            log: context.hooks.log,
            ...(context.waitForProviderRunsReady
              ? { waitForRunsReady: context.waitForProviderRunsReady }
              : {}),
            stopDaemon: (daemon, run) =>
              stopHermesGateway({
                home: path.join(run.dir, daemon.home),
                command: context.spec.command,
                args: launchPrefix(context.spec.args, context.def.launch),
                env: mergeEnv(
                  context.spec.env
                    ? mergeEnv(context.env, context.spec.env, platform)
                    : context.env,
                  run.env,
                  platform,
                ),
                platform,
                log: (level, message) => context.hooks.log(level, message),
              }),
          },
        ),
    })
  },
}
