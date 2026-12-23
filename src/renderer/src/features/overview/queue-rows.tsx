// The rows of the overview's queue: what waits for you, deliveries and messages.

import { memo } from 'react'
import { Layers01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { BotRequest } from '@shared/bots'
import type { HomeTagTone } from '@shared/home-inbox'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { basename, shortAgo } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { isBatchEligible, type InboxEntryItem, type InboxRequestItem } from './inbox-model'
import { OverviewRow } from './overview-parts'

/* ---------- Agent / Bot / Workflow Mark ---------- */

export const HomeMark = memo(function HomeMark({
  size,
  agentId,
  agentHostId = null,
  botId,
  sessionId,
  fallbackBotFromSession = true,
  task,
}: {
  size: number
  agentId?: InboxEntryItem['agentId'] | null
  agentHostId?: string | null
  botId?: string | null
  sessionId?: string | null
  fallbackBotFromSession?: boolean
  task?: Extract<InboxRequestItem, { source: 'task' }>['task']
}) {
  const fallbackAgentId = useSessionsStore((s) =>
    !task && !agentId && sessionId ? (s.byId[sessionId]?.agentId ?? null) : null,
  )
  const fallbackBotId = useSessionsStore((s) =>
    !task && fallbackBotFromSession && !botId && sessionId
      ? (s.byId[sessionId]?.bot?.botId ?? null)
      : null,
  )
  const resolvedAgentId = agentId ?? fallbackAgentId
  const resolvedBotId = botId ?? fallbackBotId
  const bot = useBotsStore((s) => (resolvedBotId ? s.byId[resolvedBotId] : undefined))

  if (task) return <TaskRing task={task} size={size} />
  if (bot) {
    return (
      <BotAvatar
        avatar={bot.avatar}
        name={bot.name}
        botId={bot.id}
        size={size >= 18 ? 20 : 16}
        surface="sidebar"
      />
    )
  }
  if (resolvedAgentId) {
    return <AgentMark agent={resolvedAgentId} size={size} hostId={agentHostId} />
  }
  return <Icon icon={Layers01Icon} size={size} />
})

/** What the arrow keys and screen readers find a row of the queue by. */
const queueRoot = (key: string, selected: boolean) =>
  ({ 'data-home-row-key': key, role: 'option', 'aria-selected': selected }) as const

/* ---------- Queue Rows (2-line compact, ZERO left colored stripe) ---------- */

export const QueueBlockingRow = memo(function QueueBlockingRow({
  item,
  selected,
  checked,
  sending,
  tagLabel,
  tagTone,
  projectLabel,
  remoteHost,
  now,
  onSelect,
  onToggleBatch,
}: {
  item: InboxRequestItem
  selected: boolean
  checked: boolean
  sending: boolean
  tagLabel: string
  tagTone: HomeTagTone
  projectLabel: string
  remoteHost: string | null
  now: number
  onSelect: (key: string) => void
  onToggleBatch: (key: string) => void
}) {
  const batchable = item.source === 'entry' && isBatchEligible(item)
  const botId = item.source !== 'task' ? (item.summary.bot?.botId ?? null) : null
  const dotTone = tagTone === 'danger' ? 'danger' : 'waiting'

  return (
    <OverviewRow
      place="queue"
      kind={
        item.source === 'task'
          ? 'workflow'
          : item.requestKind === 'permission' || item.requestKind === 'access'
            ? 'approval'
            : 'question'
      }
      title={item.title}
      code={item.monoTitle === true}
      status={tagLabel}
      tone={dotTone}
      project={projectLabel}
      host={remoteHost}
      time={shortAgo(item.askedAt, now)}
      selected={selected}
      chosen={checked}
      busy={sending}
      onCheck={batchable ? () => onToggleBatch(item.key) : undefined}
      onOpen={() => onSelect(item.key)}
      mark={
        item.source === 'task' ? (
          <HomeMark size={16} task={item.task} />
        ) : (
          <HomeMark size={14} agentId={item.agentId} agentHostId={item.agentHostId} botId={botId} />
        )
      }
      root={queueRoot(item.key, selected || checked)}
    >
      <div
        data-home-row-key={item.key}
        role="option"
        tabIndex={0}
        aria-selected={selected || checked}
        data-selected={selected || undefined}
        data-batchable={batchable || undefined}
        data-checked={checked || undefined}
        data-sending={sending || undefined}
        className="k-ov-q-row"
        title={item.title}
        onClick={() => onSelect(item.key)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(item.key)
          }
        }}
      >
        <span
          className="k-ov-q-row__slot"
          onClick={
            batchable
              ? (e) => {
                  e.stopPropagation()
                  onToggleBatch(item.key)
                }
              : undefined
          }
        >
          <span className="k-ov-q-row__mark">
            {sending ? (
              <Icon icon={Tick02Icon} size={14} />
            ) : item.source === 'task' ? (
              <HomeMark size={16} task={item.task} />
            ) : (
              <HomeMark
                size={14}
                agentId={item.agentId}
                agentHostId={item.agentHostId}
                botId={botId}
              />
            )}
          </span>
          {batchable && (
            <span
              role="checkbox"
              aria-checked={checked}
              aria-label={item.title}
              className="k-ov-q-row__check"
              data-checked={checked || undefined}
            >
              {checked && <Icon icon={Tick02Icon} size={11} stroke={2.6} />}
            </span>
          )}
        </span>

        <div className="k-ov-q-row__content">
          <div className="k-ov-q-row__top">
            <span className="k-ov-q-row__title" data-mono={item.monoTitle || undefined} dir="auto">
              {item.title}
            </span>
            <span className="k-ov-q-row__time k-ov-mono k-ov-num">
              {shortAgo(item.askedAt, now)}
            </span>
          </div>
          <div className="k-ov-q-row__sub">
            <span className="k-ov-q-row__kind" data-danger={tagTone === 'danger' || undefined}>
              <span className="k-ov-dot" data-tone={dotTone} aria-hidden="true" />
              <span>{tagLabel}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="truncate" dir="auto">
              {projectLabel}
            </span>
            {remoteHost && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{remoteHost}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </OverviewRow>
  )
})

export const QueueBotDeliveryRow = memo(function QueueBotDeliveryRow({
  rowKey,
  request,
  selected,
  remoteHost,
  now,
  onSelect,
}: {
  rowKey: string
  request: BotRequest
  selected: boolean
  remoteHost: string | null
  now: number
  onSelect: (key: string) => void
}) {
  const { t } = useTranslation('overview')
  const askedAt = request.delivery?.reportedAt ?? request.endedAt ?? request.updatedAt
  const title = request.delivery?.summary || request.title

  return (
    <OverviewRow
      place="queue"
      kind="delivery"
      title={title}
      status={t('workbench.stage.botDeliveryTag')}
      tone="new"
      project={request.projectName}
      host={remoteHost}
      time={shortAgo(askedAt, now)}
      selected={selected}
      onOpen={() => onSelect(rowKey)}
      mark={
        <HomeMark
          size={16}
          agentId={request.agentId}
          agentHostId={request.targetHostId ?? null}
          botId={request.botId}
        />
      }
      root={queueRoot(rowKey, selected)}
    >
      <div
        data-home-row-key={rowKey}
        role="option"
        tabIndex={0}
        aria-selected={selected}
        data-selected={selected || undefined}
        className="k-ov-q-row"
        title={title}
        onClick={() => onSelect(rowKey)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(rowKey)
          }
        }}
      >
        <span className="k-ov-q-row__slot">
          <span className="k-ov-q-row__mark">
            <HomeMark
              size={16}
              agentId={request.agentId}
              agentHostId={request.targetHostId ?? null}
              botId={request.botId}
            />
          </span>
        </span>

        <div className="k-ov-q-row__content">
          <div className="k-ov-q-row__top">
            <span className="k-ov-q-row__title" dir="auto">
              {title}
            </span>
            <span className="k-ov-q-row__time k-ov-mono k-ov-num">{shortAgo(askedAt, now)}</span>
          </div>
          <div className="k-ov-q-row__sub">
            <span className="k-ov-q-row__kind">
              <span className="k-ov-dot" data-tone="primary" aria-hidden="true" />
              <span>{t('workbench.stage.botDeliveryTag')}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="truncate" dir="auto">
              {request.projectName}
            </span>
            {remoteHost && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{remoteHost}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </OverviewRow>
  )
})

export const QueueMessageRow = memo(function QueueMessageRow({
  rowKey,
  msg,
  msgHostId,
  selected,
  sending,
  tagLabel,
  tagTone,
  remoteHost,
  now,
  onSelect,
}: {
  rowKey: string
  msg: AgentInboxItem
  msgHostId: string | null
  selected: boolean
  sending: boolean
  tagLabel: string
  tagTone: HomeTagTone
  remoteHost: string | null
  now: number
  onSelect: (key: string) => void
}) {
  const dotTone = tagTone === 'danger' ? 'danger' : msg.unread ? 'primary' : 'ok'
  const projectLabel = msg.projectPath ? basename(hostPath(msg.projectPath)) : msg.taskTitle

  return (
    <OverviewRow
      place="queue"
      kind="message"
      title={msg.title}
      status={tagLabel}
      tone={dotTone === 'primary' ? 'new' : dotTone}
      project={projectLabel}
      host={remoteHost}
      time={shortAgo(msg.createdAt, now)}
      selected={selected}
      busy={sending}
      onOpen={() => onSelect(rowKey)}
      mark={
        <HomeMark
          size={14}
          agentId={msg.agentId}
          agentHostId={msgHostId}
          botId={msg.botId}
          sessionId={msg.sessionId}
        />
      }
      root={queueRoot(rowKey, selected)}
    >
      <div
        data-home-row-key={rowKey}
        role="option"
        tabIndex={0}
        aria-selected={selected}
        data-selected={selected || undefined}
        data-sending={sending || undefined}
        className="k-ov-q-row"
        title={msg.title}
        onClick={() => onSelect(rowKey)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(rowKey)
          }
        }}
      >
        <span className="k-ov-q-row__slot">
          <span className="k-ov-q-row__mark">
            {sending ? (
              <Icon icon={Tick02Icon} size={14} />
            ) : (
              <HomeMark
                size={14}
                agentId={msg.agentId}
                agentHostId={msgHostId}
                botId={msg.botId}
                sessionId={msg.sessionId}
              />
            )}
          </span>
        </span>

        <div className="k-ov-q-row__content">
          <div className="k-ov-q-row__top">
            <span className="k-ov-q-row__title" dir="auto">
              {msg.title}
            </span>
            <span className="k-ov-q-row__time k-ov-mono k-ov-num">
              {shortAgo(msg.createdAt, now)}
            </span>
          </div>
          <div className="k-ov-q-row__sub">
            <span className="k-ov-q-row__kind" data-danger={tagTone === 'danger' || undefined}>
              <span className="k-ov-dot" data-tone={dotTone} aria-hidden="true" />
              <span>{tagLabel}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="truncate" dir="auto">
              {projectLabel}
            </span>
            {remoteHost && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{remoteHost}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </OverviewRow>
  )
})
