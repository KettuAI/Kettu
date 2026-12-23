// Overview View 3 · Resolved History (820px centered single column):
// Groups resolved blocking approvals and completed `agentInbox` items by calendar day
// (Today / Yesterday / Earlier), displaying chosen outcomes, user notes, timestamps,
// one-click Reopen, and Open session.

import { useMemo } from 'react'
import { ArrowTurnBackwardIcon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { defaultAgentInboxAnswerLabel, type AgentInboxItem } from '@shared/agent-inbox'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { basename, clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { OverviewRow } from './overview-parts'
import type { DoneBlockingItem } from './use-overview'

const glideHistory = pageGlide('.k-ov-history-row')

export type ResolvedHistoryEntry =
  | { kind: 'message'; key: string; item: AgentInboxItem; hostId: string | null; at: number }
  | { kind: 'blocking-done'; key: string; item: DoneBlockingItem; at: number }

type DayBucket = 'today' | 'yesterday' | 'earlier'

function dayBucketOf(at: number, now: number): DayBucket {
  const diff = daysBefore(at, now)
  if (diff <= 0) return 'today'
  if (diff === 1) return 'yesterday'
  return 'earlier'
}

export function ResolvedView({
  items,
  busyId,
  onReopenMessage,
  onOpenEntrySession,
}: {
  items: readonly ResolvedHistoryEntry[]
  busyId: string | null
  onReopenMessage: (item: AgentInboxItem) => void
  onOpenEntrySession: (entry: ResolvedHistoryEntry) => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const now = useNow()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const botsById = useBotsStore((s) => s.byId)

  const grouped = useMemo(() => {
    const buckets: Record<DayBucket, ResolvedHistoryEntry[]> = {
      today: [],
      yesterday: [],
      earlier: [],
    }
    for (const entry of items) {
      buckets[dayBucketOf(entry.at, now)].push(entry)
    }
    return (['today', 'yesterday', 'earlier'] as const)
      .filter((day) => buckets[day].length > 0)
      .map((day) => ({ day, rows: buckets[day] }))
  }, [items, now])

  if (items.length === 0) {
    return (
      <div className="k-ov-history-scroll">
        <div className="k-ov-history-empty">
          <EmptyState bare title={t('home.emptyDoneTitle')} text={t('home.emptyDoneText')} />
        </div>
      </div>
    )
  }

  return (
    <div className="k-ov-history-scroll">
      <div className="k-ov-history-inner">
        <div className="k-ov-sec-head">
          <div className="k-ov-sec-head__left">
            <h2 className="k-ov-sec-title">{t('workbench.history.title')}</h2>
            <span className="k-ov-sec-meta">
              {t('workbench.history.subtitle', { count: items.length })}
            </span>
          </div>
        </div>

        {grouped.map(({ day, rows }) => (
          <section
            key={day}
            className="k-ov-section"
            aria-label={t(`workbench.history.day.${day}`)}
          >
            <h3 className="k-ov-history-day">{t(`workbench.history.day.${day}`)}</h3>
            <div ref={glideHistory} data-kettu-slot="overview-card" className="k-ov-surface-card">
              {rows.map((entry) => {
                const isMsg = entry.kind === 'message'
                const botId = isMsg ? (entry.item.botId ?? null) : entry.item.botId
                const bot = botId ? botsById[botId] : undefined
                const agentId = isMsg ? (entry.item.agentId ?? null) : entry.item.agentId
                const hostId = isMsg ? entry.hostId : entry.item.hostId
                const agentLabel = bot
                  ? bot.name
                  : isMsg
                    ? entry.item.agentName || (agentId ? agentName(agentId, hostId) : '')
                    : agentId
                      ? agentName(agentId, entry.item.agentHostId)
                      : ''
                const projectPath = isMsg ? (entry.item.projectPath ?? '') : entry.item.projectPath
                const projectLabel = projectPath
                  ? basename(hostPath(projectPath))
                  : ts('project.noProject')
                const remoteLabel = namesHosts || hostId !== null ? hostName(hostId) : null

                const outcomeLabel = isMsg
                  ? (entry.item.done?.label ??
                    defaultAgentInboxAnswerLabel(entry.item, entry.item.done?.answer ?? 'archive'))
                  : entry.item.answerLabel

                const declined = isMsg ? entry.item.done?.answer === 'decline' : entry.item.declined

                const note = isMsg
                  ? typeof entry.item.done?.answer === 'object'
                    ? entry.item.done.answer.text
                    : undefined
                  : entry.item.note

                const mark = bot ? (
                  <BotAvatar
                    avatar={bot.avatar}
                    name={bot.name}
                    botId={bot.id}
                    size={16}
                    surface="sidebar"
                  />
                ) : agentId ? (
                  <AgentMark agent={agentId} size={15} hostId={hostId} />
                ) : (
                  <Icon icon={Layers01Icon} size={15} />
                )
                const timeLabel = day === 'today' ? clockTime(entry.at) : monthDayTime(entry.at)

                return (
                  <OverviewRow
                    key={entry.key}
                    place="done"
                    kind={isMsg ? 'message' : 'approval'}
                    title={entry.item.title}
                    status={outcomeLabel}
                    tone={declined ? 'danger' : 'ok'}
                    who={agentLabel}
                    project={projectLabel}
                    host={remoteLabel}
                    time={timeLabel}
                    detail={note && `${t('workbench.history.notePrefix')}${note}`}
                    buttons={[
                      ...(isMsg
                        ? [
                            {
                              id: 'reopen',
                              label: t('home.actions.reopen'),
                              run: () => onReopenMessage(entry.item),
                              main: true,
                              off: busyId === entry.item.id,
                            },
                          ]
                        : []),
                      {
                        id: 'session',
                        label: t('workbench.history.viewSession'),
                        run: () => onOpenEntrySession(entry),
                      },
                    ]}
                    onOpen={() => onOpenEntrySession(entry)}
                    mark={mark}
                  >
                    <div className="k-ov-history-row">
                      <div className="k-ov-history-row__left">
                        <span className="k-ov-history-row__mark">{mark}</span>
                        <div className="min-w-0 flex-1">
                          <div className="k-ov-history-row__title" dir="auto">
                            {entry.item.title}
                          </div>
                          <div className="k-ov-history-row__meta">
                            <span className="k-ov-check-item">
                              <span
                                className="k-ov-dot"
                                data-tone={declined ? 'danger' : 'ok'}
                                aria-hidden="true"
                              />
                              <span>{outcomeLabel}</span>
                            </span>
                            {agentLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{agentLabel}</span>
                              </>
                            )}
                            {projectLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="truncate">{projectLabel}</span>
                              </>
                            )}
                            {remoteLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{remoteLabel}</span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="k-ov-mono">{timeLabel}</span>
                          </div>
                          {note && (
                            <div className="k-ov-history-row__note" dir="auto">
                              {t('workbench.history.notePrefix')}
                              {note}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="k-ov-history-row__actions">
                        {isMsg && (
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busyId === entry.item.id}
                            onClick={() => onReopenMessage(entry.item)}
                          >
                            <Icon icon={ArrowTurnBackwardIcon} size={12} />
                            <span>{t('home.actions.reopen')}</span>
                          </Button>
                        )}
                        <Button variant="ghost" size="xs" onClick={() => onOpenEntrySession(entry)}>
                          <span>{t('workbench.history.viewSession')}</span>
                        </Button>
                      </div>
                    </div>
                  </OverviewRow>
                )
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}
