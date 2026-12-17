// ACP over the stdio of the agent's process: the driver of every agent that speaks ACP.
// Negotiates ACP v2 automatically and falls back to ACP v1 for v1-only agents.

import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentTransport, DriverContext, HostedDriver, ProcessDriver } from '../driver'
import { deleteEnv, type Env } from '../find-command'
import { FolderConnections } from '../folder-connections'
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
    const start = (env: Env, cwd?: string, signal?: AbortSignal, extraArgs?: readonly string[]) => {
      const startedAt = Date.now()
      const args = extraArgs?.length ? [...context.spec.args, ...extraArgs] : context.spec.args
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
      makeForProvider: (held, providerEnv, cwd, signal, providerArgs) => {
        const base = held ? mergeEnv(context.env, off, platform) : context.env
        const args = held ? [...offArgs, ...(providerArgs ?? [])] : providerArgs
        return start(mergeEnv(base, providerEnv, platform), cwd, signal, args)
      },
    })
  },
}
