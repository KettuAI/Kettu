import { open } from 'node:fs/promises'
import path from 'node:path'
import type { AgentProvider } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { SpawnedAgent } from '../agent-process'
import { binaryProgramOf } from '../catalog'
import { HostError } from '../errors'
import { HostedRun, type HostedRunHooks } from '../hosted-run'
import { t } from '../i18n'
import { OpenCodeClient, type OpenCodeClientOptions } from '../opencode/client'
import { HELD_ENV, OpenCodeFolders } from '../opencode/folders'
import { startAccountServer } from '../opencode/server'
import { sleepWithAbort } from '../spawn-retry'
import { unwrapDelegatedCommand } from '../windows-nvm-proxy'
import { sameOpenCodeAccounts } from './accounts'
import { settleRefreshes } from './prepare-remove'
import { isNodeBinary } from './program'
import type { Harness, Slot } from './slot'

function updating(slot: Slot): boolean {
  const { task } = slot.h
  return task?.kind === 'update' && task.state === 'running'
}

export function openCodeAccountsBlocked(slot: Slot, platform: Platform): boolean {
  return slot.removing || (platform === 'win32' && updating(slot))
}

export function openCodeAccountSignal(slot: Slot, platform: Platform): AbortSignal {
  if (openCodeAccountsBlocked(slot, platform)) return AbortSignal.abort()
  return (slot.openCodeAccountAbort ??= new AbortController()).signal
}

export function openCodeInUse(
  slots: readonly Slot[],
  servers: ReadonlyMap<SpawnedAgent, Slot>,
): boolean {
  const owners = new Set(servers.values())
  return slots.some(
    (s) =>
      s.launched ||
      s.starting ||
      s.stopping ||
      s.providersRun ||
      s.providerActionRun ||
      owners.has(s),
  )
}

export function openCodeExecutable(h: Harness): string | null {
  if (h.def.id !== 'opencode') return null
  return h.cliInstallTarget ?? binaryProgramOf(h.def, h.detection)
}

interface OpenCodeUpdateTarget {
  command: string | null
  versionProbe: Promise<void> | null
}

export function openCodeUpdateTarget(h: Harness): OpenCodeUpdateTarget {
  return { command: openCodeExecutable(h), versionProbe: h.binaryVersionAsked }
}

/** An update must refuse to replace a locked executable, even after all known processes exit. */
export async function waitForOpenCodeRelease(
  slots: readonly Slot[],
  platform: Platform,
  target: OpenCodeUpdateTarget,
  signal?: AbortSignal,
): Promise<void> {
  const [slot] = slots
  if (platform !== 'win32' || slot?.def.id !== 'opencode' || !updating(slot)) return
  // The harness version probe and standalone CLI children are not in the server map.
  const runs = slots.flatMap((s) => [s.providersRun, s.providerActionRun])
  runs.push(slot.h.binaryVersionAsked)
  if (target.versionProbe !== slot.h.binaryVersionAsked) runs.push(target.versionProbe)
  await settleRefreshes(
    runs.filter((run) => run !== null),
    signal,
  )
  if (!(await waitForOpenCodeUnlock(target.command, { signal }))) {
    signal?.throwIfAborted()
    throw new HostError('busy', t('agent.stillRunning', { agent: slot.def.name }))
  }
}

/** Removal only waits while no other account needs the executable. */
export async function waitForOpenCodeUnlock(
  command: string | null,
  { inUse, signal }: { inUse?: () => boolean; signal?: AbortSignal },
): Promise<boolean> {
  if (signal?.aborted || inUse?.()) return false
  if (!command || !path.win32.isAbsolute(command)) return true
  const program = await unwrapDelegatedCommand(command)
  if (!/\.exe$/i.test(program) || isNodeBinary(program, 'win32')) return true
  // Windows can keep the file locked briefly after the child reports both exit and close.
  for (const wait of [0, 25, 50, 100, 200, 400]) {
    if (wait) await sleepWithAbort(wait, signal)
    if (signal?.aborted || inUse?.()) return false
    try {
      const handle = await open(program, 'r+')
      await handle.close()
      return true
    } catch (error) {
      // Leave access checks for read-only installations to the installer.
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') return true
    }
  }
  return false
}

export async function stopOpenCodeAccounts(
  slots: readonly Slot[],
  servers: ReadonlyMap<SpawnedAgent, Slot>,
  stop: (slot: Slot, child: SpawnedAgent) => Promise<void>,
): Promise<void> {
  const [owner] = slots
  if (owner?.def.id !== 'opencode') return
  const children = [...servers].filter(([, slot]) => slots.includes(slot))
  await Promise.all(children.map(([child, slot]) => stop(slot, child)))
}

/** Carry forward only the account state and usage that still belong to this provider. */
export function mergeOpenCodeProvider(
  slot: Slot,
  provider: AgentProvider,
  coldStart: boolean,
): AgentProvider {
  const previous = slot.providers.find((p) => p.id === provider.id)
  const sameAccounts = previous ? sameOpenCodeAccounts(previous.accounts, provider.accounts) : false
  // Keep the last known active flag when the credential lookup skipped an unchanged account.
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
      // The numbers stay with what they are of and when they were read.
      usage: { ...previous.usage, state: 'error' as const, error: provider.usage.error },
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
}

/** Keep account work off the server that loads a trusted folder's own plugins. */
export function openCodeClientFor(
  slot: Slot,
  options: Omit<OpenCodeClientOptions, 'api' | 'startServer'>,
  hooks: HostedRunHooks | null,
): OpenCodeClient {
  const detected = slot.h.detection?.state === 'available' ? slot.h.detection : null
  const retiring = () =>
    slot.stopping !== null ||
    slot.openCodeRestartPending ||
    slot.proxyRestartPending ||
    slot.unhealthyRestartPending
  const running =
    !retiring() && (slot.state === 'ready' || slot.state === 'starting') ? slot.launchSpec : null
  const spec = running ?? detected?.spec
  const env = { ...options.env, ...spec?.env, ...HELD_ENV }
  const pending = openCodeAccountSignal(slot, options.platform)
  const signal = options.signal ? AbortSignal.any([options.signal, pending]) : pending
  return new OpenCodeClient({
    ...options,
    signal,
    program: spec?.command ?? detected?.cli?.path ?? options.program,
    env,
    get api() {
      if (retiring()) return undefined
      const connection = slot.runtime?.connection
      return connection instanceof OpenCodeFolders ? connection.accountApi : undefined
    },
    onStartError: () => hooks?.event('account server failed', 'using standalone CLI'),
    startServer:
      spec && hooks
        ? () =>
            startAccountServer(
              {
                def: slot.def,
                spec: { ...spec, env: HELD_ENV },
                env,
                spawn: new HostedRun(options.platform, hooks).spawn,
              },
              signal,
            )
        : undefined,
  })
}
