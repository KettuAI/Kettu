// Putting a thing one computer has onto another. What has nothing to ask installs at once; what
// needs the person (a sign-in, a key, a plugin's permissions) opens its own sheet, one at a time,
// with the computer already picked.

import { useCallback, useRef, useState, type ReactNode } from 'react'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import {
  beginThingAskBatch,
  createThingAskQueue,
  endThingAskBatch,
  enqueueThingAsk,
  finishThingAsk,
  shouldStayAfterPluginAsk,
  type ComputerFacts,
  type ThingAskQueueState,
} from '@shared/marketplace-computers'
import { LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import { installServer, installSkill, type AgentChoice } from './actions'
import type { ThingRead } from './computer-things'
import { McpInstallDialog } from './install-dialogs'
import { asksFirst, catalogEntry, oauthFlow } from './model'
import { runBatchHostInstall, useMarketplaceScopeInfo } from './multi-host'
import { PluginAsk } from './plugin-ask'
import type { PluginMeta } from './plugin-install'
import { addCommunityWorkflow } from './workflow-actions'

/** `asks`: a sheet opens for the person to decide. */
export type InstallOutcome = 'done' | 'asks' | 'failed'

const OFFICIAL_HANDLES = new Set(['kettu', 'kettu-labs'])

/** The agents a copy keeps on another computer: the ones it has there, else all of them. */
export function agentsOn(scope: HostScope, agents: AgentChoice): AgentChoice {
  if (agents === 'all') return 'all'
  const known = scope.useAgentsStore.getState().byId
  const kept = agents.filter((id) => known[id] && known[id].registered !== false)
  return kept.length > 0 ? kept : 'all'
}

/** A server of one computer, as the install sheets and `installServer` take it. */
export function catalogOf(server: MarketServer): CatalogServer {
  const entry = server.source === 'registry' ? catalogEntry(LOCAL_SCOPE, server.id) : null
  return (
    entry ?? {
      id: server.id,
      title: server.title,
      publisher: '',
      official: false,
      description: '',
      version: server.version ?? '',
      updated: null,
      repository: null,
      website: null,
      brand: null,
      spec: server.spec,
    }
  )
}

/** Whether putting a server on another computer asks the person for a sign-in or a key. */
export function serverAsks(server: MarketServer): boolean {
  return Boolean(oauthFlow(server.spec)) || asksFirst(server.spec)
}

function pluginMeta(origin: string | null): PluginMeta {
  const handle = /^@([^/]+)/.exec(origin ?? '')?.[1]
  return handle ? { publisher: handle, official: OFFICIAL_HANDLES.has(handle) } : {}
}

interface AskItem {
  read: ThingRead
  hostId: string | null
}

export interface ThingInstaller {
  /**
   * Puts the thing on `target`. Installs that need nothing from the person run now and say how
   * they went; the rest wait for their sheet, in turn.
   */
  install: (
    read: ThingRead,
    target: ComputerFacts,
    options?: { silentToast?: boolean },
  ) => Promise<InstallOutcome>
  /**
   * Runs a multi-item install batch (such as "Set up like") so queued plugin consents stay on the
   * current page until every target has been processed and the ask queue drains.
   */
  runBatch: <T>(work: () => Promise<T>) => Promise<T>
  /** The sheet being asked for, if any; draw it once. */
  dialogs: ReactNode
}

export function useThingInstaller(): ThingInstaller {
  const { targetHosts } = useMarketplaceScopeInfo()
  const [queue, setQueue] = useState<ThingAskQueueState<AskItem>>(createThingAskQueue)
  const queueRef = useRef(queue)

  const updateQueue = useCallback(
    (updater: (current: ThingAskQueueState<AskItem>) => ThingAskQueueState<AskItem>) => {
      const next = updater(queueRef.current)
      queueRef.current = next
      setQueue(next)
      return next
    },
    [],
  )

  const runBatch = useCallback(
    async <T,>(work: () => Promise<T>): Promise<T> => {
      updateQueue(beginThingAskBatch)
      try {
        return await work()
      } finally {
        updateQueue(endThingAskBatch)
      }
    },
    [updateQueue],
  )

  const install = useCallback(
    async (
      read: ThingRead,
      target: ComputerFacts,
      options: { silentToast?: boolean } = {},
    ): Promise<InstallOutcome> => {
      const { source, thing } = read
      const ask = (): InstallOutcome => {
        updateQueue((current) => enqueueThingAsk(current, { read, hostId: target.id }).state)
        return 'asks'
      }
      const run = async (
        installOne: (scope: HostScope, fail: (reason: string) => void) => Promise<boolean>,
      ): Promise<InstallOutcome> => {
        const results = await runBatchHostInstall(
          thing.name,
          targetHosts,
          [target.id],
          (scope, _host, fail) => installOne(scope, fail),
          { key: thing.key, kind: thing.kind, meta: thing.meta },
          { silentToast: options.silentToast },
        )
        return results[0]?.ok ? 'done' : 'failed'
      }

      switch (source.kind) {
        case 'skill': {
          const { source: skillSource, skill } = source
          if (!skillSource) return 'failed'
          return run((scope, fail) =>
            installSkill(scope, skillSource, agentsOn(scope, skill.agents), skill.id, {
              silentToast: true,
              silentError: true,
              onError: fail,
            }),
          )
        }
        case 'workflow': {
          const { listingId } = source
          if (!listingId) return 'failed'
          return run(async (scope, fail) => {
            const outcome = await addCommunityWorkflow(
              scope,
              { id: listingId, name: thing.name },
              {
                tab: 'installed',
                stay: true,
                approve: true,
                silentSuccess: true,
                silentError: true,
                onError: fail,
              },
            )
            return outcome === 'updated'
          })
        }
        case 'mcp': {
          if (serverAsks(source.server)) return ask()
          const server = catalogOf(source.server)
          return run((scope, fail) =>
            installServer(
              scope,
              server,
              agentsOn(scope, source.server.agents),
              {},
              {
                silentToast: true,
                silentError: true,
                onError: fail,
              },
            ),
          )
        }
        case 'plugin':
          return ask()
        case 'native':
          return 'failed'
      }
    },
    [targetHosts, updateQueue],
  )

  const head = queue.entries[0]
  const finish = useCallback(
    (id: number) => {
      updateQueue((current) => finishThingAsk(current, id))
    },
    [updateQueue],
  )
  let dialogs: ReactNode = null
  if (head) {
    const { read, hostId } = head.value
    const { source } = read
    if (source.kind === 'mcp') {
      dialogs = (
        <McpInstallDialog
          key={head.id}
          server={catalogOf(source.server)}
          initialHostIds={[hostId]}
          open
          onOpenChange={(open) => {
            if (!open) finish(head.id)
          }}
        />
      )
    } else if (source.kind === 'plugin') {
      const entryId = head.id
      dialogs = (
        <PluginAsk
          key={entryId}
          source={source.source}
          hostId={hostId}
          meta={pluginMeta(source.plugin.origin)}
          stay={() => shouldStayAfterPluginAsk(queueRef.current, entryId)}
          onDone={() => finish(entryId)}
        />
      )
    }
  }

  return { install, runBatch, dialogs }
}
