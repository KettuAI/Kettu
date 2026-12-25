// "On your computers": a row for each computer on an item's page, saying whether it has the item,
// how it is doing there and what can be done about it from here.

import { useState, type ReactNode } from 'react'
import { Delete02Icon, RefreshIcon, SlidersHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isAttention,
  resolveComputerChoices,
  shapeRailRow,
  summarizePresence,
  type ComputerFacts,
  type ItemFacts,
  type RailRow,
} from '@shared/marketplace-computers'
import { toast } from '@renderer/components/ui/toast'
import { formatMemoryLayerNames } from '@renderer/features/settings/memory-providers'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { removeSkill, uninstallServer } from './actions'
import { describeAttention } from './computer-attention'
import { failureId, retryInstallFailure, useInstallFailures } from './computer-failures'
import { useComputerThings, type ThingRead, type ThingSource } from './computer-things'
import { useWhyText } from './computer-text'
import { HostTile } from './host-tile'
import { ConfirmDialog } from './dialogs'
import { useComputerUpdates } from './installed-updates'
import { MoreMenu } from './market-item'
import { MarketIconButton, MarketButton, Shelf, Tray, TrayLine } from './market-ui'
import { oauthFlow } from './model'
import { useComputerFacts } from './multi-host'
import { uninstallPlugin } from './plugin-actions'
import { isPluginItem } from './plugin-model'
import { retryWorkflows } from './workflow-actions'

interface ComputerRailProps {
  /** The page's thing, by the key it has on every computer. */
  itemKey: string
  facts: ItemFacts
  /** The key of the copy a computer holds, or null when it has none (a copy may differ in id). */
  installedKey: (hostId: string | null) => string | null
  isBusy: (hostId: string | null) => boolean
  /** Computers that cannot take it, with the words for why. */
  conflicts?: ReadonlyMap<string | null, string>
  /** It runs elsewhere, so a computer connects to it and installs nothing. */
  remote?: boolean
  onInstall: (hostId: string | null) => void
  onManage: (hostId: string | null) => void
}

function canRemoveFromRail(read: ThingRead | null): read is ThingRead {
  if (!read) return false
  switch (read.source.kind) {
    case 'skill':
      return !isPluginItem(read.source.skill.id)
    case 'mcp':
      return !isPluginItem(read.source.server.id)
    case 'plugin':
      return true
    case 'workflow':
      return read.source.removable
    case 'native':
      return false
  }
}

function removeMenuKey(source: ThingSource): 'removeFrom' | 'uninstallFrom' | 'deleteFrom' {
  switch (source.kind) {
    case 'plugin':
      return 'uninstallFrom'
    case 'workflow':
      return 'deleteFrom'
    case 'skill':
    case 'mcp':
    case 'native':
      return 'removeFrom'
  }
}

function RailRemoveDialog({
  target,
  onClose,
}: {
  target: { computer: ComputerFacts; read: ThingRead }
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { computer, read } = target
  const { source, thing } = read
  const targetScope = scopeOfHost(computer.id)
  const computerName = computer.name
  const itemName = thing.name

  if (source.kind === 'skill') {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        title={t('computers.rail.confirm.removeTitle', {
          name: itemName,
          computer: computerName,
        })}
        body={t('computers.rail.confirm.skillBody', { computer: computerName })}
        confirm={t('dialogs.removeSkill.confirm')}
        action={async () => {
          await removeSkill(targetScope, source.skill.id)
        }}
      />
    )
  }

  if (source.kind === 'mcp') {
    const oauth = Boolean(oauthFlow(source.server.spec))
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        title={t('computers.rail.confirm.removeTitle', {
          name: itemName,
          computer: computerName,
        })}
        body={
          oauth
            ? t('computers.rail.confirm.mcpOauthBody', { computer: computerName })
            : t('computers.rail.confirm.mcpBody', { computer: computerName })
        }
        confirm={oauth ? t('dialogs.remove.confirm') : t('dialogs.uninstall.confirm')}
        action={async () => {
          await uninstallServer(targetScope, source.server.id)
        }}
      />
    )
  }

  if (source.kind === 'plugin') {
    const locale = currentLocale()
    const activeLayers = source.plugin.activeMemoryLayers ?? []
    const layersText =
      activeLayers.length > 0
        ? formatMemoryLayerNames(activeLayers, (layer) => t(`plugin.memoryLayer.${layer}`), locale)
        : ''
    const body =
      activeLayers.length > 0 ? (
        <>
          <span className="block">
            {t('computers.rail.confirm.pluginBody', { computer: computerName })}
          </span>
          <span className="mt-2 block text-primary">
            {t('plugin.remove.memoryGuard', { layers: layersText })}
          </span>
        </>
      ) : (
        t('computers.rail.confirm.pluginBody', { computer: computerName })
      )
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        title={t('computers.rail.confirm.uninstallTitle', {
          name: itemName,
          computer: computerName,
        })}
        body={body}
        confirm={t('plugin.remove.confirm')}
        action={async () => {
          await uninstallPlugin(targetScope, source.plugin)
        }}
      />
    )
  }

  if (source.kind === 'workflow') {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        title={t('computers.rail.confirm.deleteTitle', {
          name: itemName,
          computer: computerName,
        })}
        body={t('computers.rail.confirm.workflowBody', { computer: computerName })}
        confirm={t('workflow.remove.confirm')}
        action={async () => {
          await targetScope.request('workflows.remove', { workflowId: source.entryId })
          await retryWorkflows(targetScope)
          void targetScope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          toast(t('toast.uninstalled', { name: itemName }), undefined, { tone: 'success' })
        }}
      />
    )
  }

  return null
}

export function ComputerRail({
  itemKey,
  facts,
  installedKey,
  isBusy,
  conflicts,
  remote = false,
  onInstall,
  onManage,
}: ComputerRailProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const computers = useComputerFacts()
  const { reads, things } = useComputerThings()
  const failures = useInstallFailures((state) => state.failures)
  const { update } = useComputerUpdates(computers, things)
  const whyText = useWhyText()
  const [updating, setUpdating] = useState<string | null>(null)
  const [removing, setRemoving] = useState<{ computer: ComputerFacts; read: ThingRead } | null>(
    null,
  )

  if (computers.length <= 1) return null

  const keys = new Map(computers.map((computer) => [computer.id, installedKey(computer.id)]))
  const installedOn = new Set(
    computers.filter((computer) => keys.get(computer.id) !== null).map((computer) => computer.id),
  )
  const choices = resolveComputerChoices(computers, facts, installedOn, conflicts)
  const presence = summarizePresence(computers, facts, installedOn)

  const readOn = (computer: ComputerFacts): ThingRead | null => {
    const key = keys.get(computer.id)
    return key ? (reads.get(computer.id)?.find((read) => read.thing.key === key) ?? null) : null
  }

  const rowFor = (computer: ComputerFacts): { row: RailRow; read: ThingRead | null } => {
    const read = readOn(computer)
    const choice = choices.find((candidate) => candidate.id === computer.id)!
    const failure = failures[failureId(computer.id, itemKey)]
    return {
      read,
      row: shapeRailRow(choice, computer, {
        installed: installedOn.has(computer.id),
        version: read?.thing.version ?? null,
        latest: read?.thing.latest ?? null,
        account: read?.thing.account ?? null,
        attention: read && isAttention(read.thing.state) ? read.thing.state : null,
        failure: failure ? { reason: failure.reason } : null,
        busy: isBusy(computer.id),
      }),
    }
  }

  const computerMenu = (computer: ComputerFacts, read: ThingRead | null): ReactNode => (
    <MoreMenu
      name={computer.name}
      actions={[
        {
          label: t('marketplace:computers.rail.manageOn', { computer: computer.name }),
          icon: SlidersHorizontalIcon,
          onSelect: () => onManage(computer.id),
        },
        canRemoveFromRail(read) && {
          label: t(`marketplace:computers.rail.${removeMenuKey(read.source)}`, {
            computer: computer.name,
          }),
          icon: Delete02Icon,
          danger: true,
          divider: true,
          onSelect: () => setRemoving({ computer, read }),
        },
      ]}
    />
  )

  const sub = (
    computer: ComputerFacts,
    row: RailRow,
    read: ThingRead | null,
  ): { text: ReactNode; end: ReactNode; dim: boolean } => {
    const version = (value: string | null) => (value ? ` · ${value}` : '')
    switch (row.kind) {
      case 'connecting':
        return { text: t('marketplace:computers.why.connecting'), end: null, dim: true }
      case 'busy':
        return { text: t('marketplace:row.installing'), end: null, dim: false }
      case 'ready':
        return {
          text: row.account ? (
            <>
              <span data-tone="good">
                {t('marketplace:computers.rail.signedInAs', { account: row.account })}
              </span>
              {version(row.version)}
            </>
          ) : (
            <>
              {t('marketplace:computers.rail.installed')}
              {version(row.version)}
            </>
          ),
          end: computerMenu(computer, read),
          dim: false,
        }
      case 'update':
        return {
          text: [row.version, t('marketplace:computers.rail.updateIsOut', { latest: row.latest })]
            .filter(Boolean)
            .join(' · '),
          end: (
            <>
              <MarketButton
                deed="new"
                busy={updating === `${computer.id ?? ''}`}
                onClick={async () => {
                  setUpdating(`${computer.id ?? ''}`)
                  try {
                    if (!read || !(await update(read, computer.id))) onManage(computer.id)
                  } finally {
                    setUpdating(null)
                  }
                }}
              >
                {t('marketplace:computers.matrix.update')}
              </MarketButton>
              {computerMenu(computer, read)}
            </>
          ),
          dim: false,
        }
      case 'attention': {
        const attention = describeAttention(
          t,
          { why: row.state, notInstalled: false, reason: null },
          read,
          computer,
          undefined,
        )
        return {
          text: (
            <>
              <span data-tone="bad">{attention.marker}</span> · {attention.note}
            </>
          ),
          end: (
            <>
              {attention.action}
              {computerMenu(computer, read)}
            </>
          ),
          dim: false,
        }
      }
      case 'failed': {
        const failure = failures[failureId(computer.id, itemKey)]
        return {
          text: (
            <>
              <span data-tone="bad">{t('marketplace:computers.needs.couldntInstall')}</span> ·{' '}
              {row.reason ?? t('marketplace:computers.needs.noReason')}
            </>
          ),
          end: failure && (
            <MarketIconButton
              icon={RefreshIcon}
              label={t('marketplace:computers.rail.retry', { computer: computer.name })}
              onClick={() => void retryInstallFailure(failure)}
            />
          ),
          dim: false,
        }
      }
      case 'offline': {
        const when = row.lastOnlineAt
          ? t('marketplace:computers.matrix.offlineAgo', { time: mediumAgo(row.lastOnlineAt) })
          : t('marketplace:computers.why.offline')
        return {
          text: `${when} · ${
            row.installed
              ? (row.version ?? t('marketplace:computers.rail.installedShort'))
              : t(
                  `marketplace:computers.rail.${remote ? 'notConnectedShort' : 'notInstalledShort'}`,
                )
          }`,
          end: null,
          dim: true,
        }
      }
      case 'cannot':
        return { text: whyText([row.why]), end: null, dim: true }
      case 'missing':
        return {
          text: t(`marketplace:computers.rail.${remote ? 'notConnected' : 'notInstalled'}`),
          end: (
            <MarketButton deed={remote ? 'link' : 'get'} onClick={() => onInstall(computer.id)}>
              {t(`marketplace:market.do.${remote ? 'connect' : 'install'}`)}
            </MarketButton>
          ),
          dim: false,
        }
    }
  }

  return (
    <>
      <Shelf
        title={t('marketplace:computers.rail.heading')}
        note={t('marketplace:computers.ofTotal', {
          installed: presence.installed,
          total: presence.total,
        })}
      >
        <Tray>
          {computers.map((computer) => {
            const { row, read } = rowFor(computer)
            const { text, end, dim } = sub(computer, row, read)
            return (
              <TrayLine
                key={computer.id ?? 'local'}
                className="mkt-pc"
                data-dim={dim || undefined}
                icon={<HostTile facts={computer} size="xs" />}
                title={computer.name}
                line={text}
              >
                {end}
              </TrayLine>
            )
          })}
        </Tray>
      </Shelf>
      {removing && <RailRemoveDialog target={removing} onClose={() => setRemoving(null)} />}
    </>
  )
}
