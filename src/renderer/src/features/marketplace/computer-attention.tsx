// What is wrong with a thing on one computer, in words and with the way to put it right, for the
// list of computers on an item's page.

import type { ReactNode } from 'react'
import type { AttentionState, ComputerFacts } from '@shared/marketplace-computers'
import { changedCount } from '@shared/mcp-insight'
import { recallText, type PluginRecallState } from '@shared/plugin-recalls'
import { missingSettings, type InstalledKettuPlugin } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { currentLocale } from '@renderer/lib/i18n'
import { HostScopeContext, scopeOfHost, type HostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { retryInstallFailure, type InstallFailure } from './computer-failures'
import { openThing, type ThingRead } from './computer-things'
import type { MarketplaceT } from './installed-common'
import { McpSignIn } from './mcp-sign-in'
import { MarketButton } from './market-ui'
import { itemKey } from './model'
import { useNativePluginsStore } from './native-plugin-hooks'
import { startPluginProgram } from './plugin-actions'
import { openPluginPage } from './plugin-landing'
import {
  heldWords,
  holdsProgramOnly,
  missingWords,
  programDown,
  updateVersion,
} from './plugin-model'
import { workflowState } from './workflow-model'

/** What is wrong with a thing on a computer. */
export interface AttentionCase {
  why: AttentionState
  /** The thing is not on that computer: its install failed there. */
  notInstalled: boolean
  /** The cause an install gave when it failed. */
  reason: string | null
}

export interface Attention {
  marker: string
  note: string
  action: ReactNode
}

/** A plugin whose own program stays down: why, and a way to start it again. */
export function programAttention(
  t: MarketplaceT,
  plugin: InstalledKettuPlugin,
  scope: HostScope,
): Attention {
  return {
    marker: t('marketplace:plugin.state.program'),
    note: plugin.program?.problem ?? '',
    action: (
      <MarketButton deed="warn" onClick={() => void startPluginProgram(scope, plugin)}>
        {t('marketplace:plugin.program.startAgain')}
      </MarketButton>
    ),
  }
}

/** A plugin a recall keeps off: why, and its page, which says what to do about it. */
export function recallAttention(
  t: MarketplaceT,
  recall: PluginRecallState,
  open: () => void,
): Attention {
  return {
    marker: t('marketplace:recall.mark'),
    note: recallText(recall.reason, currentLocale()),
    action: (
      <MarketButton deed="warn" onClick={open}>
        {t('marketplace:recall.view')}
      </MarketButton>
    ),
  }
}

/** What is wrong with it on a computer, and the way to put it right. */
export function describeAttention(
  t: MarketplaceT,
  item: AttentionCase,
  read: ThingRead | null,
  computer: ComputerFacts,
  failure: InstallFailure | undefined,
): Attention {
  if (item.notInstalled) {
    return {
      marker: t('marketplace:computers.needs.couldntInstall'),
      note: item.reason ?? t('marketplace:computers.needs.noReason'),
      action: failure ? (
        <MarketButton deed="warn" onClick={() => void retryInstallFailure(failure)}>
          {t('marketplace:mcp.retry')}
        </MarketButton>
      ) : null,
    }
  }
  const scope = scopeOfHost(computer.id)
  const source = read?.source
  const open = read ? () => openThing(read) : undefined
  const review = open && (
    <MarketButton deed="warn" onClick={open}>
      {t('marketplace:mcp.review')}
    </MarketButton>
  )
  const reviewNote = t('marketplace:computers.needs.reviewNote')

  if (item.why === 'recalled' && read) {
    const recall =
      source?.kind === 'plugin'
        ? source.plugin.recall
        : source?.kind === 'native'
          ? useNativePluginsStore.getState().plugins.find((plugin) => plugin.id === source.id)
              ?.recall
          : null
    if (recall) {
      return recallAttention(t, recall, () =>
        source?.kind === 'plugin'
          ? openPluginPage(source.plugin.id, { hostId: computer.id })
          : openThing(read),
      )
    }
  }

  if (item.why === 'review' && source) {
    const open = (action: () => void) => (
      <MarketButton deed="warn" onClick={action}>
        {t('marketplace:mcp.review')}
      </MarketButton>
    )
    if (source.kind === 'plugin') {
      const version = source.plugin.held && updateVersion(source.plugin, source.plugin.held)
      return {
        marker: t('marketplace:redesign.installed.updateNeedsReview'),
        note: holdsProgramOnly(source.plugin)
          ? heldWords(source.plugin).title
          : version
            ? t('marketplace:installedView.pluginAsksNewPermissions', { version })
            : t('marketplace:plugin.row.asksNote'),
        action: open(() => openPluginPage(source.plugin.id, { hostId: computer.id })),
      }
    }
    if (source.kind === 'workflow') {
      return {
        marker: t('marketplace:redesign.installed.updateNeedsReview'),
        note: t('marketplace:updates.workflowReview.attentionNote', {
          version: read?.thing.latest ?? '',
        }),
        action: open(() =>
          openMarketplace({
            item: itemKey({ kind: 'workflow', id: source.entryId }),
            tab: 'installed',
            hostId: computer.id,
          }),
        ),
      }
    }
    if (source.kind === 'mcp') {
      const changes = scope.useMarketplaceStore.getState().mcpToolChanges[source.server.id]
      const count = changedCount(changes)
      return {
        marker: t('marketplace:redesign.installed.toolsChanged', { count: Math.max(count, 1) }),
        note: t('marketplace:redesign.installed.toolsChangedNote'),
        action: review,
      }
    }
  }

  if (source?.kind === 'mcp') {
    if (item.why === 'sign-in') {
      const expired =
        scope.useMarketplaceStore.getState().connections?.[source.server.id]?.state ===
        'needs-reconnect'
      return {
        marker: t(
          expired
            ? 'marketplace:redesign.installed.signInExpired'
            : 'marketplace:redesign.installed.needsSignIn',
        ),
        note: t('marketplace:computers.needs.signInNote'),
        action: (
          <HostScopeContext.Provider value={scope}>
            <McpSignIn
              server={source.server}
              variant="primary"
              label={t(
                expired ? 'marketplace:installedView.signInAgain' : 'marketplace:mcp.signIn',
              )}
            />
          </HostScopeContext.Provider>
        ),
      }
    }
    const check = scope.useMarketplaceStore.getState().mcpChecks[source.server.id]
    return {
      marker: t('marketplace:redesign.installed.connError'),
      note:
        check?.state === 'error'
          ? t(`marketplace:mcp.fix.${check.reason}`, {
              defaultValue: t('marketplace:redesign.installed.connErrorNote'),
            })
          : t('marketplace:redesign.installed.connErrorNote'),
      action: (
        <MarketButton
          deed="warn"
          onClick={() =>
            void scope
              .request('market.checkMcp', { serverId: source.server.id })
              .catch(() => toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' }))
          }
        >
          {t('marketplace:mcp.retry')}
        </MarketButton>
      ),
    }
  }
  if (source?.kind === 'plugin') {
    if (item.why === 'setup') {
      return {
        marker: t('marketplace:redesign.installed.needsSetup'),
        note: t('marketplace:plugin.page.missing', {
          what: missingWords(missingSettings(source.plugin)),
        }),
        action: (
          <MarketButton
            deed="warn"
            onClick={() => openPluginPage(source.plugin.id, { setup: true, hostId: computer.id })}
          >
            {t('marketplace:plugin.row.setUp')}
          </MarketButton>
        ),
      }
    }
    if (programDown(source.plugin)) {
      return programAttention(t, source.plugin, scopeOfHost(computer.id))
    }
    return {
      marker: t('marketplace:redesign.installed.stopped'),
      note: t('marketplace:plugin.page.crashed'),
      action: review,
    }
  }
  if (source?.kind === 'native') {
    const run = useNativePluginsStore
      .getState()
      .plugins.find((plugin) => plugin.id === source.id)?.runState
    const detail = run?.state === 'failed' ? run.detail : undefined
    return {
      marker: t('marketplace:nativePlugins.state.failed'),
      note: detail ?? t('marketplace:redesign.installed.nativeFailedNote'),
      action: (
        <MarketButton
          deed="warn"
          onClick={() => {
            void window.kettu.nativePlugins
              .restart(source.id)
              .catch(() => toast(t('marketplace:nativePlugins.toast.failed', { error: '' })))
          }}
        >
          {t('marketplace:nativePlugins.restart')}
        </MarketButton>
      ),
    }
  }
  if (source?.kind === 'workflow') {
    const entry = useWorkflowsStore
      .getState()
      .byHost[workflowsKey(computer.id)]?.entries.find(
        (candidate) => candidate.id === source.entryId,
      )
    const state = entry ? workflowState(entry) : null
    return {
      marker: state
        ? t(`marketplace:workflow.state.${state}`, {
            defaultValue: t('marketplace:redesign.installed.needsSetup'),
          })
        : t('marketplace:redesign.installed.needsSetup'),
      note: entry?.problems[0]?.message ?? reviewNote,
      action: review,
    }
  }
  return {
    marker: t('marketplace:redesign.installed.needsSetup'),
    note: reviewNote,
    action: review,
  }
}
