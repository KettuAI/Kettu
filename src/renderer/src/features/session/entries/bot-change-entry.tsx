// Mandatory confirmation card for controlled Bot MCP self-management (create_bot / update_bot / delete_bot).
// Always waits for explicit user confirmation regardless of permission mode; an update shows only
// what it changes, and a delete keeps the work sessions the Bot opened in projects.

import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  botAccessOfLevel,
  BOT_NAME_CHARS,
  DEFAULT_BOT_LIMITS,
  botProjectBasename,
  type BotGrant,
  type BotLimits,
} from '@shared/bots'
import { botToolTitle } from '@shared/bot-tools'
import type { BotChangeEntry as Entry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { emitAppEvent } from '@renderer/app/events'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore, useResolveHostLabel } from '@renderer/stores/hosts'
import { openBot, openBotEditor } from '@renderer/stores/view'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { useAnswering } from './use-answering'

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
    <BotChangeLine sessionId={sessionId} entry={entry} className={animation} />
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
  const effortName = useLevelName()
  const { t } = useTranslation(['bots', 'session'])
  const { answering, error, away, send } = useAnswering(sessionId)
  const { hostId, name: sessionHostName } = useSessionHost(sessionId)
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const resolveHostName = useResolveHostLabel(hostId)
  const proposerBot = useBotsStore((s) =>
    entry.proposer?.botId ? s.byId[entry.proposer.botId] : undefined,
  )
  const card = useRef<HTMLDivElement>(null)
  const [doing, setDoing] = useState(false)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'confirm' | 'decline') => {
    if (away || answering !== null || doing) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('bots.answerChange', {
        sessionId,
        entryId: entry.id,
        decision,
        // The work sessions a deleted Bot opened in projects stay with the user.
        ...(entry.action === 'delete' ? { keepSessions: true } : {}),
      }),
    )
    if (sent && decision === 'confirm') setDoing(true)
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const isCreate = entry.action === 'create'
  const isDelete = entry.action === 'delete'
  const title = t(`bots:changeCard.title_${entry.action}`)
  const confirmLabel = t(`bots:changeCard.confirm_${entry.action}`)
  // A Bot's chat or work session asks as the Bot, any other session as its agent.
  const proposerName = proposerBot?.name ?? entry.proposer?.botName ?? asker
  const homeHostLabel = sessionHostName ?? selfName ?? t('bots:thisComputer')
  const limits = entry.bot.limits ?? DEFAULT_BOT_LIMITS
  const agentLabel = (fields: Entry['bot']): string =>
    [agentName(fields.agentId, hostId), fields.model, fields.effort && effortName(fields.effort)]
      .filter(Boolean)
      .join(' · ')
  const grantLabel = (grant: BotGrant): string =>
    `${grantName(grant, homeHostLabel, resolveHostName)} · ${levelName(grant, t)}`
  const limitsLabel = (value: BotLimits): string => {
    const parts: string[] = []
    if (value.maxConcurrent !== null) {
      parts.push(t('bots:changeCard.limitConcurrent', { count: value.maxConcurrent }))
    }
    if (value.maxDaily !== null) {
      parts.push(t('bots:changeCard.limitDaily', { count: value.maxDaily }))
    }
    if (value.timeLimitMinutes !== null) {
      parts.push(t('bots:changeCard.limitMinutes', { count: value.timeLimitMinutes }))
    }
    if (value.maxUnattendedRounds !== null) {
      parts.push(t('bots:changeCard.limitRounds', { count: value.maxUnattendedRounds }))
    }
    return parts.length > 0 ? parts.join(' · ') : t('bots:changeCard.limitsUnlimited')
  }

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
        description: entry.bot.description,
        roleMarkdown: entry.bot.roleMarkdown ?? '',
        createdBy: entry.proposer?.createdBy,
        proposal: { sessionId, entryId: entry.id, hostId },
      },
    })
  }

  const role = (markdown: string) => (
    <>
      <dt>{t('bots:changeCard.fieldRoleShort')}</dt>
      <dd className="kbh-facts__block">
        <span className="text-secondary">
          {t('bots:changeCard.roleLines', { count: markdown.split('\n').length })}
        </span>
        <pre className="kbh-facts__role">{markdown}</pre>
      </dd>
    </>
  )

  // An update shows only what it changes, each as before -> after.
  const changes: ReactNode[] = []
  const before = entry.before
  if (!isCreate && !isDelete && before) {
    const after = entry.bot
    const row = (key: string, label: string, value: ReactNode) => {
      changes.push(
        <Fragment key={key}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>,
      )
    }
    const diff = (from: ReactNode, to: ReactNode) => (
      <>
        <del>{from}</del>
        <span aria-hidden className="kbh-facts__arrow">
          →
        </span>
        <ins>{to}</ins>
      </>
    )
    const orNone = (text: string) =>
      text.trim() ? text : <span className="text-tertiary">{t('bots:changeCard.empty')}</span>
    if (before.name !== after.name) {
      row('name', t('bots:changeCard.fieldName'), diff(before.name, after.name))
    }
    if (before.handle !== after.handle) {
      row('handle', t('bots:changeCard.fieldHandle'), diff(`@${before.handle}`, `@${after.handle}`))
    }
    if (before.description !== after.description) {
      row(
        'description',
        t('bots:changeCard.fieldDescription'),
        diff(orNone(before.description), orNone(after.description)),
      )
    }
    if (agentLabel(before) !== agentLabel(after)) {
      row(
        'agent',
        t('bots:changeCard.fieldAgentShort'),
        diff(
          agentLabel(before),
          <>
            <AgentMark agent={after.agentId} size={14} hostId={hostId} />
            {agentLabel(after)}
          </>,
        ),
      )
    }
    const grants = grantChanges(before.grants ?? [], after.grants ?? [])
    if (grants.length > 0) {
      row(
        'grants',
        t('bots:changeCard.fieldResources'),
        <span className="kbh-facts__lines">
          {grants.map((change) => (
            <span key={change.key}>
              {change.kind === 'added' ? (
                <ins>{t('bots:changeCard.grantAdded', { grant: grantLabel(change.grant) })}</ins>
              ) : change.kind === 'removed' ? (
                <del>{grantLabel(change.grant)}</del>
              ) : (
                <>
                  {grantName(change.grant, homeHostLabel, resolveHostName)} ·{' '}
                  {diff(levelName(change.from, t), levelName(change.grant, t))}
                </>
              )}
            </span>
          ))}
        </span>,
      )
    }
    const beforeLimits = before.limits ?? DEFAULT_BOT_LIMITS
    if (limitsLabel(beforeLimits) !== limitsLabel(limits)) {
      row(
        'limits',
        t('bots:changeCard.fieldLimits'),
        diff(limitsLabel(beforeLimits), limitsLabel(limits)),
      )
    }
    if (
      (before.showWorkInProjects !== undefined || after.showWorkInProjects !== undefined) &&
      Boolean(before.showWorkInProjects) !== Boolean(after.showWorkInProjects)
    ) {
      row(
        'showWorkInProjects',
        t('bots:changeCard.fieldShowWorkInProjects'),
        diff(
          before.showWorkInProjects
            ? t('bots:changeCard.showWorkInProjectsOn')
            : t('bots:changeCard.showWorkInProjectsOff'),
          after.showWorkInProjects
            ? t('bots:changeCard.showWorkInProjectsOn')
            : t('bots:changeCard.showWorkInProjectsOff'),
        ),
      )
    }
    const toolKeys = (from: typeof before) =>
      new Set((from.ownTools ?? []).map((item) => `${item.kind}:${item.id}`))
    const [had, has] = [toolKeys(before), toolKeys(after)]
    const added = (after.ownTools ?? []).filter((item) => !had.has(`${item.kind}:${item.id}`))
    const gone = (before.ownTools ?? []).filter((item) => !has.has(`${item.kind}:${item.id}`))
    if (added.length + gone.length > 0) {
      row(
        'tools',
        t('bots:tools.card.field'),
        <span className="kbh-facts__lines">
          {added.map((item) => (
            <span key={`+${item.kind}:${item.id}`}>
              <ins>{botToolTitle(item)}</ins>
            </span>
          ))}
          {gone.map((item) => (
            <span key={`-${item.kind}:${item.id}`}>
              <del>{botToolTitle(item)}</del>
            </span>
          ))}
        </span>,
      )
    }
    const usedInstalled = before.installedTools !== false
    const usesInstalled = after.installedTools !== false
    if (usedInstalled !== usesInstalled) {
      const words = (on: boolean) =>
        on ? t('bots:tools.card.installedOn') : t('bots:tools.card.installedOff')
      row(
        'installedTools',
        t('bots:tools.card.installed'),
        diff(words(usedInstalled), words(usesInstalled)),
      )
    }
    if ((before.roleMarkdown ?? '') !== (after.roleMarkdown ?? '')) {
      changes.push(<Fragment key="role">{role(after.roleMarkdown ?? '')}</Fragment>)
    }
  }

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className={cn(
            'ks-permission ks-settings-card ks-routine-card',
            isDelete && 'ks-routine-card--danger',
          )}
          agent={{
            name: proposerName,
            avatar:
              entry.proposer?.botId && proposerAvatar ? (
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
          target={entry.bot.name}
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
            title: () => (
              <span>
                <Trans
                  ns="bots"
                  i18nKey={
                    isCreate
                      ? 'changeCard.proposeCreate'
                      : isDelete
                        ? 'changeCard.proposeDelete'
                        : 'changeCard.proposeUpdate'
                  }
                  values={{ proposer: proposerName }}
                  components={{ bold: <b /> }}
                />
              </span>
            ),
            risk: () => t('session:status.needsApproval'),
            allow: () => (
              <>
                <Icon icon={isDelete ? Delete02Icon : Tick02Icon} size={14} />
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
            <div className="kbh-nb">
              <div className="kbh-nb__id">
                <BotAvatar
                  avatar={entry.bot.avatar}
                  name={entry.bot.name}
                  botId={entry.botId ?? undefined}
                  size={44}
                />
                <div className="kbh-nb__who">
                  <div className="kbh-nb__name">{entry.bot.name}</div>
                  <div className="kbh-nb__handle">
                    @{entry.bot.handle} · {t('bots:changeCard.livesOn', { host: homeHostLabel })}
                  </div>
                </div>
              </div>
              {isCreate ? (
                <dl className="kbh-facts">
                  <dt>{t('bots:changeCard.fieldAgentShort')}</dt>
                  <dd>
                    <AgentMark agent={entry.bot.agentId} size={14} hostId={hostId} />
                    {agentLabel(entry.bot)}
                  </dd>
                  <dt>{t('bots:changeCard.fieldResources')}</dt>
                  <dd>
                    {proposedGrants.length === 0 ? (
                      <span className="text-tertiary">{t('bots:changeCard.noGrants')}</span>
                    ) : (
                      <span className="kbh-facts__lines">
                        {proposedGrants.map((grant, idx) => (
                          <span key={idx}>
                            {Boolean(entry.proposer?.botId) && widerGrantIndices.has(idx) && (
                              <span className="kbh-wider">
                                {t('bots:changeCard.proposerLacks', { name: proposerName })}
                              </span>
                            )}
                            {grantLabel(grant)}
                          </span>
                        ))}
                      </span>
                    )}
                  </dd>
                  <dt>{t('bots:changeCard.fieldEntries')}</dt>
                  <dd>
                    <span className="text-tertiary">{t('bots:changeCard.noneYet')}</span>
                  </dd>
                  {entry.bot.roleMarkdown ? role(entry.bot.roleMarkdown) : null}
                </dl>
              ) : isDelete ? (
                <p className="kbh-note">{t('bots:changeCard.deleteWhat')}</p>
              ) : (
                changes.length > 0 && <dl className="kbh-facts">{changes}</dl>
              )}
            </div>
          </div>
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

type T = TFunction<['bots', 'session']>

function grantName(
  grant: BotGrant,
  homeHost: string,
  resolveHostName: (hostId: string | null | undefined, fallback?: string | null) => string,
): string {
  if (grant.kind === 'mcp_tool') return `${grant.server} · ${grant.tool}`
  if (grant.kind === 'ssh') return grant.name ?? grant.serverId
  if (grant.kind === 'computer') return resolveHostName(grant.hostId, grant.hostName ?? homeHost)
  return grant.name ?? botProjectBasename(grant.path, grant.path.includes('\\') ? 'win32' : 'linux')
}

function levelName(grant: BotGrant, t: T): string {
  if (grant.kind === 'mcp_tool') return t('bots:grants.mcpToolAlways')
  return grant.kind === 'ssh'
    ? t('bots:grants.sshAll')
    : t(`bots:grants.access.${botAccessOfLevel(grant.level)}`)
}

function grantKey(grant: BotGrant): string {
  if (grant.kind === 'mcp_tool') return `mcp_tool:${grant.server}:${grant.tool}`
  if (grant.kind === 'ssh') return `ssh:${grant.serverId}`
  if (grant.kind === 'computer') return `computer:${grant.hostId ?? ''}`
  return `${grant.kind}:${grant.hostId ?? ''}:${grant.path}`
}

type GrantChange =
  | { key: string; kind: 'added'; grant: BotGrant }
  | { key: string; kind: 'removed'; grant: BotGrant }
  | { key: string; kind: 'level'; grant: BotGrant; from: BotGrant }

/** The grants an update adds, takes away or puts at another level. */
function grantChanges(before: readonly BotGrant[], after: readonly BotGrant[]): GrantChange[] {
  const old = new Map(before.map((grant) => [grantKey(grant), grant]))
  const out: GrantChange[] = []
  for (const grant of after) {
    const key = grantKey(grant)
    const was = old.get(key)
    old.delete(key)
    if (!was) out.push({ key, kind: 'added', grant })
    else if (grant.kind !== 'mcp_tool' && was.kind !== 'mcp_tool' && was.level !== grant.level) {
      out.push({ key, kind: 'level', grant, from: was })
    }
  }
  for (const [key, grant] of old) out.push({ key, kind: 'removed', grant })
  return out
}

function BotChangeLine({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation(['bots', 'session'])
  const { name: sessionHostName } = useSessionHost(sessionId)
  const outcome = entry.outcome!
  const done = outcome.kind === 'done'
  const failed = outcome.kind === 'failed'
  const botName = done ? (outcome.botName ?? entry.bot.name) : entry.bot.name
  const opens = done && entry.action !== 'delete' ? outcome.botId : null
  const notes = [
    sessionHostName,
    entry.device ? t('session:settingsChange.answeredOn', { device: entry.device.name }) : null,
  ].filter((note): note is string => !!note)

  const body = failed ? (
    outcome.reason ? (
      t(`bots:changeCard.failed_${outcome.reason}`, {
        handle: outcome.handle ?? entry.bot.handle,
        max: BOT_NAME_CHARS,
      })
    ) : (
      t('bots:changeCard.notDone_failed', { message: outcome.message })
    )
  ) : (
    <Trans
      ns="bots"
      i18nKey={done ? `changeCard.done_${entry.action}` : `changeCard.notDone_${outcome.kind}`}
      values={{ name: botName }}
      components={{ b: <b /> }}
    />
  )

  const content = (
    <>
      <HugeiconsIcon
        icon={done ? CheckmarkCircle02Icon : CancelCircleIcon}
        strokeWidth={1.9}
        aria-hidden
        className={cn('size-3.5 shrink-0', done && 'ks-settings-line__done')}
      />
      <span className="min-w-0 truncate">{body}</span>
      {notes.map((note) => (
        <span key={note} className="ks-settings-line__note">
          · {note}
        </span>
      ))}
    </>
  )

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      {opens !== null ? (
        <button
          type="button"
          className="ks-settings-line ks-settings-line--hit focus-ring"
          onClick={() => openBot(opens)}
        >
          {content}
          <span className="ks-settings-line__trail">
            {t('bots:changeCard.openBot')}
            <Icon icon={ArrowRight01Icon} size={12} />
          </span>
        </button>
      ) : (
        <div className={cn('ks-settings-line', failed && 'ks-settings-line--fail')}>{content}</div>
      )}
    </div>
  )
}
