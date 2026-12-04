// Mandatory confirmation card for controlled Bot MCP self-management (create_bot / update_bot / delete_bot).
// Always waits for explicit user confirmation regardless of permission mode; defaults to keeping work sessions on delete.

import { memo, useEffect, useRef, useState } from 'react'
import {
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import { DEFAULT_BOT_LIMITS, botProjectBasename, type BotGrant } from '@shared/bots'
import type { BotChangeEntry as Entry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { emitAppEvent } from '@renderer/app/events'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { openBot, openBotEditor } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { useAnswering } from './use-answering'

function formatEffort(effort: string | null): string | null {
  if (!effort) return null
  const trimmed = effort.trim()
  if (!trimmed) return null
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

export const BotChangeEntry = memo(function BotChangeEntry({
  sessionId,
  entryId,
  agentName: asker,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const entry = useEntry(sessionId, entryId, 'bot_change')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return entry.outcome === null ? (
    <BotChangeCard sessionId={sessionId} entry={entry} agentName={asker} className={animation} />
  ) : (
    <BotChangeLine entry={entry} className={animation} />
  )
})

function BotChangeCard({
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
  const { t } = useTranslation(['bots', 'session'])
  const { answering, error, away, send } = useAnswering(sessionId)
  const { hostId, name: sessionHostName } = useSessionHost(sessionId)
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const proposerBot = useBotsStore((s) =>
    entry.proposer?.botId ? s.byId[entry.proposer.botId] : undefined,
  )
  const card = useRef<HTMLDivElement>(null)
  const [doing, setDoing] = useState(false)
  const [keepSessions, setKeepSessions] = useState(entry.bot.keepSessions !== false)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'confirm' | 'decline') => {
    if (away || answering !== null || doing) return
    const focused = !!card.current?.contains(document.activeElement)
    const sent = await send(decision, () =>
      host('bots.answerChange', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(entry.action === 'delete' ? { keepSessions } : {}),
      }),
    )
    if (sent && decision === 'confirm') setDoing(true)
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const isCreate = entry.action === 'create'
  const title = t(`bots:changeCard.title_${entry.action}`)
  const confirmLabel = t(`bots:changeCard.confirm_${entry.action}`)
  const proposerName = proposerBot?.name ?? entry.proposer?.botName ?? asker
  const homeHostLabel = sessionHostName ?? selfName ?? t('bots:thisComputer')
  const who = t('bots:changeCard.who', { agent: asker })
  const agentLabel = [
    agentName(entry.bot.agentId, hostId),
    entry.bot.model,
    formatEffort(entry.bot.effort),
  ]
    .filter(Boolean)
    .join(' · ')
  const scopeLabel = t(`bots:editor.scope.${entry.bot.scope?.level ?? 'read'}`)
  const limits = entry.bot.limits ?? DEFAULT_BOT_LIMITS
  const limitsLabel = `${limits.maxConcurrent} / ${limits.maxDaily} / ${limits.timeLimitMinutes}m`
  const formatTargets = (fields: Entry['bot']) => {
    if (Array.isArray(fields.authorizedHosts)) {
      if (fields.authorizedHosts.length === 0) return t('bots:changeCard.targetsNone')
      const extraFolders = fields.authorizedHosts.reduce(
        (sum, h) => sum + (h.extraFolders?.length ?? 0),
        0,
      )
      if (
        fields.authorizedHosts.length === 1 &&
        fields.authorizedHosts[0]!.hostId === null &&
        fields.authorizedHosts[0]!.projectMode === 'all_projects' &&
        extraFolders === 0
      ) {
        return t('bots:changeCard.targetsLocal')
      }
      const projects = fields.authorizedHosts.reduce(
        (sum, h) => sum + (Array.isArray(h.projects) ? h.projects.length : 0),
        0,
      )
      if (extraFolders > 0) {
        return t('bots:changeCard.targetsHostsFoldersCount', {
          hosts: fields.authorizedHosts.length,
          projects,
          folders: extraFolders,
        })
      }
      return t('bots:changeCard.targetsHostsCount', {
        hosts: fields.authorizedHosts.length,
        projects,
      })
    }
    const targets = Array.isArray(fields.targets) ? fields.targets : []
    const mode = fields.targetMode ?? (targets.length > 0 ? 'selected' : 'local')
    if (mode === 'local') return t('bots:changeCard.targetsLocal')
    if (mode === 'all') return t('bots:changeCard.targetsAll')
    return targets.length > 0
      ? t('bots:changeCard.targetsCount', { count: targets.length })
      : t('bots:changeCard.targetsNone')
  }
  const formatGrantLabel = (grant: BotGrant): string => {
    if (grant.kind === 'ssh') {
      return `${grant.name ?? grant.serverId} · ${t(`bots:grants.sshLevels.${grant.level}`)}`
    }
    if (grant.kind === 'computer') {
      return `${grant.hostName ?? homeHostLabel} · ${t(`bots:grants.levels.${grant.level}`)}`
    }
    const name =
      grant.name ?? botProjectBasename(grant.path, grant.path.includes('\\') ? 'win32' : 'linux')
    return `${name} · ${t(`bots:grants.levels.${grant.level}`)}`
  }

  const targetsLabel = formatTargets(entry.bot)
  const beforeTargetsLabel = entry.before ? formatTargets(entry.before) : null
  const proposedGrants = entry.bot.grants ?? []
  const widerGrantIndices = new Set(entry.proposer?.widerGrantIndices ?? [])
  const proposerAvatar = proposerBot?.avatar ?? entry.proposer?.avatar

  const openEditFirst = () => {
    openBotEditor(null, {
      hostId,
      prefill: {
        name: entry.bot.name,
        handle: entry.bot.handle,
        avatar: entry.bot.avatar,
        agentId: entry.bot.agentId,
        model: entry.bot.model,
        effort: entry.bot.effort,
        grants: proposedGrants,
        limits,
        roleMarkdown: entry.bot.roleMarkdown ?? '',
        createdBy: entry.proposer?.createdBy,
        proposal: { sessionId, entryId: entry.id, hostId },
      },
    })
  }

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <PermissionRequest
        className={cn(
          'ks-permission ks-settings-card ks-routine-card',
          entry.action === 'delete' && 'ks-routine-card--danger',
        )}
        agent={{
          name: isCreate ? proposerName : asker,
          avatar:
            isCreate && entry.proposer?.botId && proposerAvatar ? (
              <BotAvatar
                avatar={proposerAvatar}
                name={proposerName}
                botId={entry.proposer.botId}
                size={20}
              />
            ) : (
              <BotAvatar avatar={entry.bot.avatar} name={entry.bot.name} size={20} />
            ),
        }}
        action={title}
        target={isCreate ? entry.bot.name : who}
        risk="risky"
        scopes={['once']}
        decision={null}
        onDecisionChange={(next) => {
          if (next) void answer(next.allow ? 'confirm' : 'decline')
        }}
        revocable={false}
        disabled={answering !== null || doing || away}
        actions={
          isCreate ? (
            <button
              type="button"
              className="ui-prc__btn ks-permission__other ks-settings-card__view"
              disabled={answering !== null || doing || away}
              onClick={openEditFirst}
            >
              {t('bots:changeCard.editFirst')}
              <Icon icon={ArrowRight01Icon} size={12} />
            </button>
          ) : (
            entry.botId !== null && (
              <button
                type="button"
                className="ui-prc__btn ks-permission__other ks-settings-card__view"
                onClick={() => openBot(entry.botId!)}
              >
                {t('bots:changeCard.openBot')}
                <Icon icon={ArrowRight01Icon} size={12} />
              </button>
            )
          )
        }
        labels={{
          title: () =>
            isCreate ? (
              <span>
                <Trans
                  ns="bots"
                  i18nKey="changeCard.proposeCreate"
                  values={{ proposer: proposerName }}
                  components={{ bold: <b /> }}
                />
              </span>
            ) : (
              <b>{title}</b>
            ),
          risk: () => t('session:status.needsApproval'),
          allow: () => (
            <>
              <Icon icon={entry.action === 'delete' ? Delete02Icon : Tick02Icon} size={14} />
              {doing ? t('bots:changeCard.doing') : confirmLabel}
            </>
          ),
          deny: (
            <>
              <Icon icon={Cancel01Icon} size={14} />
              {t('bots:changeCard.decline')}
            </>
          ),
        }}
      >
        <div className="ks-settings-rows ks-routine-rows" data-selectable="">
          {isCreate ? (
            <ul>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldName')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  <span className="kbh-gr">
                    <BotAvatar avatar={entry.bot.avatar} name={entry.bot.name} size={16} />
                    <ins>{entry.bot.name}</ins>
                    <span className="text-tertiary">
                      @{entry.bot.handle} · {t('bots:changeCard.livesOn', { host: homeHostLabel })}
                    </span>
                  </span>
                </span>
              </li>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">
                  {t('bots:changeCard.fieldAgentShort')}
                </span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  <span className="kbh-gr">
                    <AgentMark agent={entry.bot.agentId} size={14} dot={null} hostId={hostId} />
                    <ins>{agentLabel}</ins>
                  </span>
                </span>
              </li>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldGrants')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  {proposedGrants.length === 0 ? (
                    <span className="text-tertiary">{t('bots:changeCard.noneYet')}</span>
                  ) : (
                    <span className="kbh-grants">
                      {proposedGrants.map((grant, idx) => {
                        const label = formatGrantLabel(grant)
                        const wider = Boolean(entry.proposer?.botId) && widerGrantIndices.has(idx)
                        if (wider) {
                          return (
                            <span key={idx} className="kbh-gr">
                              <span className="kbh-wider">
                                {t('bots:changeCard.proposerLacks', { name: proposerName })}
                              </span>
                              <ins>{label}</ins>
                            </span>
                          )
                        }
                        return <ins key={idx}>{label}</ins>
                      })}
                    </span>
                  )}
                </span>
              </li>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldEntries')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  <span className="text-tertiary">{t('bots:changeCard.noneYet')}</span>
                </span>
              </li>
            </ul>
          ) : (
            <ul>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldName')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  {entry.before && entry.before.name !== entry.bot.name && (
                    <>
                      <del>{entry.before.name}</del>
                      <span aria-hidden className="ks-settings-rows__arrow">
                        →
                      </span>
                    </>
                  )}
                  <ins>{entry.bot.name}</ins>
                </span>
              </li>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldHandle')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  <ins>@{entry.bot.handle}</ins>
                </span>
              </li>
              <li className="ks-settings-rows__row">
                <span className="ks-routine-rows__label">{t('bots:changeCard.fieldAgent')}</span>
                <span className="ks-settings-rows__value ks-routine-rows__value">
                  <ins>{agentLabel}</ins>
                </span>
              </li>
              {entry.action !== 'delete' && (
                <>
                  <li className="ks-settings-rows__row">
                    <span className="ks-routine-rows__label">
                      {t('bots:changeCard.fieldTargets')}
                    </span>
                    <span className="ks-settings-rows__value ks-routine-rows__value">
                      {beforeTargetsLabel !== null && beforeTargetsLabel !== targetsLabel && (
                        <>
                          <del>{beforeTargetsLabel}</del>
                          <span aria-hidden className="ks-settings-rows__arrow">
                            →
                          </span>
                        </>
                      )}
                      <ins>{targetsLabel}</ins>
                    </span>
                  </li>
                  <li className="ks-settings-rows__row">
                    <span className="ks-routine-rows__label">
                      {t('bots:changeCard.fieldScope')}
                    </span>
                    <span className="ks-settings-rows__value ks-routine-rows__value">
                      <ins>{scopeLabel}</ins>
                    </span>
                  </li>
                  <li className="ks-settings-rows__row">
                    <span className="ks-routine-rows__label">
                      {t('bots:changeCard.fieldLimits')}
                    </span>
                    <span className="ks-settings-rows__value ks-routine-rows__value">
                      <ins>{limitsLabel}</ins>
                    </span>
                  </li>
                </>
              )}
            </ul>
          )}

          {entry.bot.roleMarkdown &&
            (isCreate ||
              entry.action === 'role_edit' ||
              entry.before?.roleMarkdown !== entry.bot.roleMarkdown) && (
              <div className="ks-routine-rows__block">
                <span className="ks-routine-rows__label">
                  {isCreate ? t('bots:changeCard.fieldRoleShort') : t('bots:changeCard.fieldRole')}
                </span>
                <pre className="mt-1 max-h-32 overflow-y-auto rounded-md bg-(--bg-surface) p-2 font-mono text-caption whitespace-pre-wrap text-secondary">
                  {entry.bot.roleMarkdown}
                </pre>
              </div>
            )}

          {entry.action === 'delete' && (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-small text-primary">
              <input
                type="checkbox"
                checked={keepSessions}
                onChange={(e) => setKeepSessions(e.target.checked)}
                className="size-3.5 accent-(--control-on)"
              />
              <span>{t('bots:keepSessionsLabel', { count: entry.sessions ?? 0 })}</span>
            </label>
          )}

          {error && <p className="mt-1.5 text-caption text-danger">{error}</p>}
        </div>
      </PermissionRequest>
    </div>
  )
}

function BotChangeLine({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('bots')
  const outcome = entry.outcome!
  const done = outcome.kind === 'done'
  const botName = done ? (outcome.botName ?? entry.bot.name) : entry.bot.name
  const text = done
    ? t(`changeCard.done_${entry.action}`, { name: botName })
    : outcome.kind === 'failed'
      ? t('changeCard.notDone_failed', { message: outcome.message })
      : t(`changeCard.notDone_${outcome.kind}`, { name: botName })

  return (
    <div
      data-entry-id={entry.id}
      className={cn(
        'flex items-center gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-subtle)/50 px-3 py-1.5 text-small text-secondary',
        className,
      )}
    >
      <span className={done ? 'inline-flex text-(--success)' : 'inline-flex text-tertiary'}>
        <Icon icon={done ? CheckmarkCircle02Icon : CancelCircleIcon} size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {done && entry.action !== 'delete' && (
        <button
          type="button"
          onClick={() => openBot(outcome.botId)}
          className="inline-flex shrink-0 items-center gap-0.5 text-caption font-medium text-(--primary-foreground) hover:underline"
        >
          {t('changeCard.openBot')}
          <Icon icon={ArrowRight01Icon} size={12} />
        </button>
      )}
    </div>
  )
}
