// ACP over the stdio of the agent's process: the driver of every agent that speaks ACP.
// Negotiates ACP v2 automatically and falls back to ACP v1 for v1-only agents.

import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentDefinition } from '../catalog'
import type { ConnectionHooks } from '../connection'
import type { AgentTransport, DriverContext, HostedDriver, ProcessDriver } from '../driver'
import { deleteEnv, type Env } from '../find-command'
import { FolderConnections, type ProviderProcessLaunch } from '../folder-connections'
import path from 'node:path'
import { stopHermesGateway, type ProviderDaemon } from '../providers/hermes-gateway'
import { createPrivateRun, type PrivateRun } from '../providers/private-run'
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

function connect(transport: AgentTransport, context: DriverContext): DualAcpConnection {
  const { def, hooks, spec, env, home, platform, process } = context
  return DualAcpConnection.connect(transport, {
    ...hooks,
    agentId: def.id,
    name: def.name,
    ...(def.movedAccounts ? { movedAccounts: def.movedAccounts } : {}),
    ...(spec ? { spec } : {}),
    ...(env ? { env } : {}),
    ...(home ? { home } : {}),
    ...(platform ? { platform } : {}),
    ...(process ? { process } : {}),
  })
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
      options: { argsBefore?: readonly string[]; hooks?: ConnectionHooks } = {},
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
        startOnRun(context.providerRuns, launch, platform, (resolved) => {
          const base = held ? mergeEnv(context.env, off, platform) : context.env
          const args = held ? [...offArgs, ...(resolved.args ?? [])] : resolved.args
          return start(mergeEnv(base, resolved.env, platform), cwd, signal, args, {
            ...(resolved.argsBefore ? { argsBefore: resolved.argsBefore } : {}),
            // The process runs on the provider's key, so it says nothing of the user's account.
            hooks: providerHooks(context.hooks),
          })
        }),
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

/**
 * Starts the process of a session on a model provider. A launch with files, mirrors or checks
 * gets a folder of a run of its own, which replaces the token in its environment and arguments and
 * is removed once the process ends. A daemon the process leaves running is stopped first, with
 * `stopDaemon`, since it still reads that folder.
 */
async function startOnRun<C extends { closed: Promise<void> }>(
  runs: string | undefined,
  launch: ProviderProcessLaunch,
  platform: Platform,
  start: (resolved: {
    env: Readonly<Record<string, string>>
    argsBefore: readonly string[] | undefined
    args: readonly string[] | undefined
  }) => C,
  stopDaemon?: (daemon: ProviderDaemon, run: PrivateRun) => Promise<void>,
): Promise<C> {
  let run: PrivateRun | null = null
  if (needsPrivateRun(launch)) {
    if (!runs) {
      throw new Error('This host has no folder for the files of a session on a model provider')
    }
    run = await createPrivateRun(runs, {
      files: launch.files ?? {},
      ...(launch.mirrors ? { mirrors: launch.mirrors } : {}),
      ...(launch.checks ? { checks: launch.checks } : {}),
      env: launch.env,
      argsBefore: launch.argsBefore ?? [],
      args: launch.args ?? [],
      platform,
    })
  }
  try {
    const connection = start({
      env: run?.env ?? launch.env,
      argsBefore: run?.argsBefore ?? launch.argsBefore,
      args: run?.args ?? launch.args,
    })
    const owned = run
    if (owned) void connection.closed.then(() => finish(owned))
    return connection
  } catch (error) {
    if (run) await finish(run)
    throw error
  }

  async function finish(owned: PrivateRun): Promise<void> {
    if (launch.daemon && stopDaemon) await stopDaemon(launch.daemon, owned).catch(() => {})
    await owned.remove().catch(() => {})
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
    }) => {
      const startedAt = Date.now()
      const args = [
        ...withArgsBefore(context.spec.args, context.def.launch, options.argsBefore),
        ...(options.args ?? []),
      ]
      const base = context.spec.env
        ? mergeEnv(options.env, context.spec.env, platform)
        : options.env
      const launchEnv = options.overrides ? mergeEnv(base, options.overrides, platform) : base
      const child = context.spawn({
        command: context.spec.command,
        args,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: launchEnv,
        ...(options.signal ? { signal: options.signal } : {}),
      })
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
      shared: true,
      make: () => start({ env: context.env }),
      makeForProvider: (_held, launch, cwd, signal) =>
        startOnRun(
          context.providerRuns,
          launch,
          platform,
          (resolved) =>
            start({
              env: context.env,
              overrides: resolved.env,
              argsBefore: resolved.argsBefore,
              args: resolved.args,
              cwd,
              signal,
              hooks: providerHooks(context.hooks),
            }),
          (daemon, run) =>
            stopHermesGateway({
              home: path.join(run.dir, daemon.home),
              command: context.spec.command,
              args: launchPrefix(context.spec.args, context.def.launch),
              env: mergeEnv(
                context.spec.env ? mergeEnv(context.env, context.spec.env, platform) : context.env,
                run.env,
                platform,
              ),
              log: (level, message) => context.hooks.log(level, message),
            }),
        ),
    })
  },
}
