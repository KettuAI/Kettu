import { memo, useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  PackageIcon,
  PaintBoardIcon,
  Tick02Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { describePermission } from '@shared/plugins'
import type {
  AgentId,
  ExtensionChangeEntry as Entry,
  ExtensionInstallPreview,
  ExtensionKind,
  ExtensionRestore,
  ExtensionSwitchItem,
} from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { emitAppEvent } from '@renderer/app/events'
import { builtinSkillItemKey, itemKey, keptItemKey } from '@renderer/features/marketplace/model'
import { errorMessage, host } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useMarketCardsStore } from '@renderer/stores/market-cards'
import {
  openMarketplace,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { useAnswering } from './use-answering'

/**
 * An agent's installation or toggle of a Marketplace extension (plugin, skill, or theme):
 * renders a confirmation card while waiting for the user (`outcome === null`), then a settled
 * inline receipt with Open in Marketplace and one-click Undo.
 */
export const ExtensionChangeEntry = memo(function ExtensionChangeEntry({
  sessionId,
  entryId,
  agentName: asker,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const entry = useEntry(sessionId, entryId, 'extension_change')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return entry.outcome === null ? (
    <ExtensionCard sessionId={sessionId} entry={entry} agentName={asker} className={animation} />
  ) : entry.action === 'install' ? (
    <InstallLine sessionId={sessionId} entry={entry} className={animation} />
  ) : (
    <SwitchLine sessionId={sessionId} entry={entry} className={animation} />
  )
})

function tabForKind(kind: ExtensionKind): MarketplaceTab {
  if (kind === 'plugin') return 'plugins'
  if (kind === 'skill') return 'skills'
  if (kind === 'bot-template' || kind === 'role') return 'templates'
  return 'themes'
}

type OpenTarget = { item?: string; tab: MarketplaceTab; subtab?: MarketplaceInstalledTab }

/** Resolves an openable Marketplace item key for an install preview or switch item, if any. */
function openTargetOfInstall(install: ExtensionInstallPreview): OpenTarget | null {
  const tab = tabForKind(install.kind)
  if (install.kind === 'bot-template' || install.kind === 'role') {
    return install.listingId
      ? { item: itemKey({ kind: 'community', id: install.listingId }), tab }
      : null
  }
  if (install.installedId) {
    if (install.kind === 'plugin') {
      return { item: itemKey({ kind: 'plugin', id: install.installedId }), tab }
    }
    if (install.kind === 'theme') {
      return { item: itemKey({ kind: 'theme', id: install.installedId }), tab }
    }
    if (install.kind === 'card') {
      return install.listingId && install.sourceKind === 'kettu'
        ? { item: itemKey({ kind: 'community', id: install.listingId }), tab }
        : { tab: 'installed', subtab: 'themes' }
    }
    return { item: keptItemKey('skill', install.installedId), tab }
  }
  if (install.listingId) {
    if (install.sourceKind === 'kettu') {
      return { item: itemKey({ kind: 'community', id: install.listingId }), tab }
    }
    if (install.sourceKind === 'catalog' && install.kind === 'skill') {
      return { item: itemKey({ kind: 'skill', id: install.listingId }), tab }
    }
  }
  return null
}

function openTargetOfSwitch(item: ExtensionSwitchItem): OpenTarget | null {
  const tab = tabForKind(item.kind)
  if (item.kind === 'bot-template' || item.kind === 'role') {
    return { item: itemKey({ kind: 'community', id: item.id }), tab }
  }
  if (item.kind === 'plugin') {
    return { item: itemKey({ kind: 'plugin', id: item.id }), tab }
  }
  if (item.kind === 'theme') {
    return { item: itemKey({ kind: 'theme', id: item.id }), tab }
  }
  if (item.kind === 'card') {
    return { tab: 'installed', subtab: 'themes' }
  }
  if (item.id.startsWith('kettu-')) {
    return { item: builtinSkillItemKey(item.id), tab }
  }
  return { item: keptItemKey('skill', item.id), tab }
}

function agentsEqual(a: 'all' | readonly AgentId[], b: 'all' | readonly AgentId[]): boolean {
  if (a === 'all' || b === 'all') return a === b
  if (a.length !== b.length) return false
  const left = [...a].sort()
  const right = [...b].sort()
  return left.every((id, index) => id === right[index])
}

/** Whether the change still stands locally where this client can inspect settings/plugins. */
function useStands(
  hostId: string | null,
  restore: ExtensionRestore[] | null,
  live: boolean,
): boolean {
  const scope = live ? (hostId === null ? LOCAL_SCOPE : hostScope(hostId)) : LOCAL_SCOPE
  const settingsStand = scope.useSettingsStore((s) => {
    if (!live || !s.loaded || !restore) return true
    const { skills, disabledBuiltinSkills } = s.settings.marketplace
    const disabledSet = new Set(disabledBuiltinSkills ?? [])
    return restore.every((item) => {
      switch (item.kind) {
        case 'uninstall_skill': {
          const found = skills.find((sk) => sk.id === item.skillId)
          return found !== undefined && found.on && agentsEqual(found.agents, item.agents)
        }
        case 'skill_enabled': {
          const found = skills.find((sk) => sk.id === item.skillId)
          return found !== undefined && found.on === item.to
        }
        case 'skill_agents': {
          const found = skills.find((sk) => sk.id === item.skillId)
          return found !== undefined && agentsEqual(found.agents, item.to)
        }
        case 'builtin_skill_enabled':
          return !disabledSet.has(item.skillName) === item.to
        case 'theme_active':
          return s.settings.appearance.colorTheme === item.to
        case 'uninstall_theme':
          return item.previousThemeId === null || s.settings.appearance.colorTheme === item.themeId
        default:
          return true
      }
    })
  })
  const pluginsStand = scope.useMarketplaceStore((s) => {
    if (!live || !s.plugins || !restore) return true
    return restore.every((item) => {
      switch (item.kind) {
        case 'uninstall_plugin': {
          const found = s.plugins?.find((p) => p.id === item.pluginId)
          return found !== undefined && found.updatedAt === item.installedAt
        }
        case 'plugin_enabled': {
          const found = s.plugins?.find((p) => p.id === item.pluginId)
          return found !== undefined && found.enabled === item.to
        }
        case 'plugin_agents': {
          const found = s.plugins?.find((p) => p.id === item.pluginId)
          return found !== undefined && agentsEqual(found.toolAgents ?? 'all', item.to)
        }
        default:
          return true
      }
    })
  })
  const cardsStand = useMarketCardsStore((s) => {
    if (!live || !restore) return true
    const cards = s.byHost[hostId ?? 'local']?.cards
    if (!cards) return true
    return restore.every((item) => {
      switch (item.kind) {
        case 'uninstall_card': {
          const found = cards.find((c) => c.ref === item.cardRef)
          return found !== undefined && found.installedAt === item.installedAt && found.enabled
        }
        case 'card_enabled': {
          const found = cards.find((c) => c.ref === item.cardRef)
          return (
            found !== undefined &&
            found.installedAt === item.installedAt &&
            found.enabled === item.to
          )
        }
        default:
          return true
      }
    })
  })
  return settingsStand && pluginsStand && cardsStand
}

function InstallRows({
  install,
  bot,
  hostId,
}: {
  install: ExtensionInstallPreview
  bot: Entry['bot']
  hostId: string | null
}) {
  const { t } = useTranslation(['session', 'marketplace'])
  const rows: { label: string; value: string; mono?: boolean }[] = [
    {
      label: t('session:extensionChange.name'),
      value: `${install.title} · ${t(`session:extensionChange.kind_${install.kind}`)}`,
    },
    {
      label: t('session:extensionChange.source'),
      value: `${install.sourceLabel} · ${t(`session:extensionChange.trust_${install.trust}`)}`,
      mono: install.sourceKind === 'github' || install.sourceKind === 'local',
    },
  ]

  if (install.kind === 'theme') {
    rows.push({
      label: t('session:extensionChange.activate'),
      value:
        install.activate !== false
          ? t('session:extensionChange.yes')
          : t('session:extensionChange.no'),
    })
  }

  if (install.kind === 'skill') {
    const added = install.sourceKind === 'local' || install.sourceKind === 'github'
    if (added && install.title !== install.name) {
      rows.push({
        label: t('session:extensionChange.installsAs'),
        value: install.name,
        mono: true,
      })
    }
    rows.push({
      label: t('session:extensionChange.agents'),
      value: bot
        ? bot.name
        : !install.agents || install.agents === 'all'
          ? t('session:mcpChange.everyAgent')
          : install.agents.map((id) => agentName(id, hostId)).join(', '),
    })
  }

  if (install.kind === 'plugin') {
    if (install.runtimeTier !== undefined) {
      rows.push({
        label: t('session:extensionChange.tier'),
        value: t(`session:extensionChange.tier_${install.runtimeTier}`),
      })
    }
    if (install.counts) {
      const parts: string[] = []
      const keys = [
        'skills',
        'servers',
        'commands',
        'roles',
        'workflows',
        'themes',
        'templates',
      ] as const
      for (const key of keys) {
        const count = install.counts[key]
        if (count && count > 0) {
          parts.push(t(`session:extensionChange.count_${key}`, { count }))
        }
      }
      if (parts.length > 0) {
        rows.push({
          label: t('session:extensionChange.includes'),
          value: parts.join(', '),
        })
      }
    }
    if (install.servers && install.servers.length > 0) {
      for (const server of install.servers) {
        rows.push({
          label: t('session:extensionChange.mcpServer', { name: server.name }),
          value: server.runs,
          mono: true,
        })
      }
    }
    if (install.permissions && install.permissions.length > 0) {
      const labels = install.permissions.map((entry) => {
        const info = describePermission(entry.permission)
        const base = info ? t(`marketplace:${info.nameKey}`, info.params) : entry.permission
        return entry.risk === 'normal'
          ? base
          : `${base} (${t(`session:extensionChange.permRisk_${entry.risk}`)})`
      })
      rows.push({
        label: t('session:extensionChange.permissions'),
        value: labels.join(', '),
      })
    }
  }

  if (install.allowedTools && install.allowedTools.length > 0) {
    rows.push({
      label: t('session:extensionChange.allowedTools'),
      value: install.allowedTools.join(', '),
      mono: true,
    })
  }

  if (install.rolePreview) {
    rows.push({
      label: t('session:extensionChange.rolePreview'),
      value: install.rolePreview,
    })
  }

  if (
    install.suggestedTools &&
    ((install.suggestedTools.skills?.length ?? 0) > 0 ||
      (install.suggestedTools.mcp?.length ?? 0) > 0)
  ) {
    const tools = [...(install.suggestedTools.skills ?? []), ...(install.suggestedTools.mcp ?? [])]
    rows.push({
      label: t('session:extensionChange.suggestedTools'),
      value: tools.join(', '),
      mono: true,
    })
  }

  const notes: string[] = []
  if (install.servers && install.servers.length > 0) {
    notes.push(t('session:extensionChange.mcpPermissionsNote'))
  }
  if (install.runtimeTier === 3) {
    notes.push(t('session:extensionChange.nativeNote'))
  }
  if (install.sourceKind === 'github' || install.sourceKind === 'local') {
    notes.push(t('session:extensionChange.externalSourceNote'))
  }
  if (install.hasHooks) {
    notes.push(t('session:extensionChange.hooksNote'))
  }

  return (
    <div className="ks-settings-rows ks-routine-rows" data-selectable="">
      <ul aria-label={t('session:extensionChange.rows')}>
        {rows.map((row) => (
          <li key={row.label} className="ks-settings-rows__row">
            <span className="ks-routine-rows__label">{row.label}</span>
            <span
              className={cn(
                'ks-settings-rows__value ks-routine-rows__value',
                row.mono && 'ks-mcp-rows__mono',
              )}
            >
              {row.value}
            </span>
          </li>
        ))}
      </ul>
      {notes.map((note) => (
        <p key={note} className="ks-routine-rows__note">
          {note}
        </p>
      ))}
    </div>
  )
}

function SwitchRows({ items }: { items: ExtensionSwitchItem[] }) {
  const { t } = useTranslation('session')
  const formatValue = (value: string | boolean) =>
    typeof value === 'boolean' ? (value ? t('mcpChange.on') : t('mcpChange.off')) : value
  return (
    <ul className="ks-settings-rows" aria-label={t('extensionChange.rows')} data-selectable="">
      {items.map((item, index) => (
        <li key={index}>
          <div className="ks-settings-rows__row">
            <span className="ks-settings-rows__name">
              <span className="ks-settings-rows__place">
                {t(`extensionChange.kind_${item.kind}`)} ›{' '}
              </span>
              {item.field === 'agents'
                ? t('extensionChange.itemAgents', { name: item.title })
                : item.title}
            </span>
            <span className="ks-settings-rows__value">
              <del>{formatValue(item.from)}</del>
              <span aria-hidden className="ks-settings-rows__arrow">
                →
              </span>
              <ins>{formatValue(item.to)}</ins>
            </span>
          </div>
        </li>
      ))}
    </ul>
  )
}

function ExtensionCard({
  sessionId,
  entry,
  agentName: asker,
  className,
}: {
  sessionId: string
  entry: Entry
  agentName: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const { answering, error, away, send } = useAnswering(sessionId)
  const { hostId, name } = useSessionHost(sessionId)
  const card = useRef<HTMLDivElement>(null)
  const [doing, setDoing] = useState(false)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'confirm' | 'decline'): Promise<void> => {
    if (away || answering !== null || doing) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('market.answerExtensionChange', { sessionId, entryId: entry.id, decision }),
    )
    if (sent && decision === 'confirm') setDoing(true)
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const isInstall = entry.action === 'install'
  const install = entry.install
  const firstItem = entry.items[0]
  const viewTarget = isInstall
    ? install
      ? openTargetOfInstall(install)
      : null
    : firstItem
      ? openTargetOfSwitch(firstItem)
      : null
  const isTheme =
    (isInstall && install?.kind === 'theme') ||
    (!isInstall && entry.items.length === 1 && firstItem?.kind === 'theme')
  const where = name !== null ? 'Other' : isMac ? 'Mac' : 'Computer'
  const who = t(`extensionChange.who${where}_${isInstall ? 'install' : 'switch'}`, {
    agent: asker,
    ...(name !== null ? { computer: name } : {}),
  })
  const title = isInstall
    ? t(`extensionChange.title_install_${install?.kind ?? 'plugin'}`)
    : t('extensionChange.title_switch')
  const button = isInstall ? t('extensionChange.install') : t('extensionChange.apply')

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className="ks-permission ks-settings-card ks-routine-card"
          agent={{
            name: asker,
            avatar: <Icon icon={isTheme ? PaintBoardIcon : PackageIcon} size={16} />,
          }}
          action={title}
          target={who}
          risk="risky"
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (next) void answer(next.allow ? 'confirm' : 'decline')
          }}
          revocable={false}
          disabled={answering !== null || doing || away}
          actions={
            viewTarget && (
              <button
                type="button"
                className="ui-prc__btn ks-permission__other ks-settings-card__view"
                onClick={() => openMarketplace({ ...viewTarget, hostId })}
              >
                {t('extensionChange.view')}
                <Icon icon={ArrowRight01Icon} size={12} />
              </button>
            )
          }
          labels={{
            title: () => <b>{title}</b>,
            risk: () => t('status.needsApproval'),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {doing ? t('extensionChange.doing') : button}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {isInstall
                  ? t('extensionChange.declineInstall')
                  : t('extensionChange.declineSwitch')}
              </>
            ),
          }}
        >
          {isInstall && install ? (
            <InstallRows install={install} bot={entry.bot} hostId={hostId} />
          ) : (
            <SwitchRows items={entry.items} />
          )}
        </PermissionRequest>
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </ProtectedSurface>
    </div>
  )
}

function useNotes(entry: Entry, computer: string | null): string[] {
  const { t } = useTranslation('session')
  const outcome = entry.outcome!
  return [
    computer,
    entry.device ? t('settingsChange.answeredOn', { device: entry.device.name }) : null,
    outcome.kind === 'done' && outcome.needsSetup && outcome.needsSetup.length > 0
      ? t('extensionChange.needsSetup')
      : null,
    outcome.kind === 'expired' ? t('settingsChange.noAnswer') : null,
    outcome.kind === 'failed' ? outcome.message : null,
  ].filter((note): note is string => !!note)
}

function InstallLine({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation(['session', 'bots'])
  const { hostId, name } = useSessionHost(sessionId)
  const [undoing, setUndoing] = useState(false)
  const install = entry.install!
  const outcome = entry.outcome!
  const done = outcome.kind === 'done'
  const undone = done && outcome.undone === true
  const { bot } = entry
  const live = done && !undone && outcome.stale !== true && (entry.restore !== null || !!bot)
  const stands = useStands(hostId, entry.restore, live)
  const notes = useNotes(entry, name)
  if (bot && done && !undone) notes.unshift(t('bots:tools.onlyFor', { name: bot.name }))
  const openTarget = done && !undone ? openTargetOfInstall(install) : null

  const undo = async (): Promise<void> => {
    setUndoing(true)
    try {
      await host('market.undoExtensionChange', { sessionId, entryId: entry.id })
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setUndoing(false)
    }
  }

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <div className="ks-settings-line">
        <HugeiconsIcon
          icon={undone ? Undo02Icon : done ? CheckmarkCircle02Icon : CancelCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className={cn('size-3.5 shrink-0', done && !undone && 'ks-settings-line__done')}
        />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey={
              undone
                ? `extensionChange.undoneInstall_${install.kind}`
                : done
                  ? `extensionChange.installed_${install.kind}`
                  : `extensionChange.notInstalled_${install.kind}`
            }
            values={{ name: install.title }}
            components={{ b: <b /> }}
          />
        </span>
        {notes.map((note) => (
          <span key={note} className="ks-settings-line__note">
            · {note}
          </span>
        ))}
        {live && stands && (
          <Button
            variant="quiet"
            size="xs"
            disabled={undoing}
            className="ks-settings-line__undo"
            aria-label={t('extensionChange.undoLabel', { name: install.title })}
            onClick={() => void undo()}
          >
            <Icon icon={Undo02Icon} size={12} />
            {t('extensionChange.undo')}
          </Button>
        )}
        {openTarget && (
          <Button
            variant="quiet"
            size="xs"
            className="ks-settings-line__undo ks-settings-line__open"
            onClick={() => openMarketplace({ ...openTarget, hostId })}
          >
            {t('extensionChange.open')}
            <Icon icon={ArrowRight01Icon} size={12} />
          </Button>
        )}
      </div>
    </div>
  )
}

function SwitchLine({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation('session')
  const { hostId, name } = useSessionHost(sessionId)
  const [open, setOpen] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const outcome = entry.outcome!
  const done = outcome.kind === 'done'
  const undone = done && outcome.undone === true
  const live = done && !undone && outcome.stale !== true && entry.restore !== null
  const stands = useStands(hostId, entry.restore, live)
  const notes = useNotes(entry, name)
  const items = entry.items
  const one = items.length === 1 ? items[0]! : null

  const formatValue = (value: string | boolean) =>
    typeof value === 'boolean' ? (value ? t('mcpChange.on') : t('mcpChange.off')) : value
  const rowText = (item: ExtensionSwitchItem) =>
    t('extensionChange.row', {
      kind: t(`extensionChange.kind_${item.kind}`),
      name: item.title,
      from: formatValue(item.from),
      to: formatValue(item.to),
    })

  const oneDoneKey = (item: ExtensionSwitchItem) => {
    if (item.field === 'theme') return 'extensionChange.switchedTheme' as const
    if (item.field === 'agents') {
      return item.kind === 'plugin'
        ? ('extensionChange.switchedAgents_plugin' as const)
        : ('extensionChange.switchedAgents_skill' as const)
    }
    if (item.kind === 'plugin') {
      return item.to
        ? ('extensionChange.switched_plugin_on' as const)
        : ('extensionChange.switched_plugin_off' as const)
    }
    if (item.kind === 'role') {
      return item.to
        ? ('extensionChange.switched_role_on' as const)
        : ('extensionChange.switched_role_off' as const)
    }
    if (item.kind === 'card') {
      return item.to
        ? ('extensionChange.switched_card_on' as const)
        : ('extensionChange.switched_card_off' as const)
    }
    return item.to
      ? ('extensionChange.switched_skill_on' as const)
      : ('extensionChange.switched_skill_off' as const)
  }

  const label = one
    ? undone
      ? t('extensionChange.undone', { what: rowText(one) })
      : done
        ? null
        : t('extensionChange.notSwitched', { what: rowText(one) })
    : t(
        undone
          ? 'extensionChange.undoneMany'
          : done
            ? 'extensionChange.switchedMany'
            : 'extensionChange.notSwitchedMany',
        { count: items.length },
      )

  const undo = async (): Promise<void> => {
    setUndoing(true)
    try {
      await host('market.undoExtensionChange', { sessionId, entryId: entry.id })
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setUndoing(false)
    }
  }

  const openTarget = one && done && !undone ? openTargetOfSwitch(one) : null

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <div className="ks-settings-line">
        <HugeiconsIcon
          icon={undone ? Undo02Icon : done ? CheckmarkCircle02Icon : CancelCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className={cn('size-3.5 shrink-0', done && !undone && 'ks-settings-line__done')}
        />
        <span className="min-w-0 truncate">
          {label ?? (
            <Trans
              t={t}
              i18nKey={oneDoneKey(one!)}
              values={{ name: one!.title, value: formatValue(one!.to) }}
              components={{ b: <b /> }}
            />
          )}
        </span>
        {!one && (
          <button
            type="button"
            className="ks-settings-line__toggle"
            aria-expanded={open}
            aria-label={t('extensionChange.showRows')}
            onClick={() => setOpen((o) => !o)}
          >
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        )}
        {notes.map((note) => (
          <span key={note} className="ks-settings-line__note">
            · {note}
          </span>
        ))}
        {live && stands && (
          <Button
            variant="quiet"
            size="xs"
            disabled={undoing}
            className="ks-settings-line__undo"
            aria-label={t('extensionChange.undoLabel', { name: one ? one.title : items[0]!.title })}
            onClick={() => void undo()}
          >
            <Icon icon={Undo02Icon} size={12} />
            {t('extensionChange.undo')}
          </Button>
        )}
        {openTarget && (
          <Button
            variant="quiet"
            size="xs"
            className="ks-settings-line__undo ks-settings-line__open"
            onClick={() => openMarketplace({ ...openTarget, hostId })}
          >
            {t('extensionChange.open')}
            <Icon icon={ArrowRight01Icon} size={12} />
          </Button>
        )}
      </div>
      {!one && open && (
        <ul className="ks-settings-line__rows" data-selectable="">
          {items.map((item, index) => (
            <li key={index}>
              {undone ? rowText({ ...item, from: item.to, to: item.from }) : rowText(item)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
