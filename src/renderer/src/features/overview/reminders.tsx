// Session reminders in the overview: a due one waits in the review queue until it is handled,
// and those still ahead are listed in the panorama.

import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  cancelWithUndo,
  finishReminder,
  openReminded,
  openTimeMenu,
  sessionTimeAsk,
} from '@renderer/features/reminders/model'
import { reminderTime, reminderTimeShort } from '@renderer/features/reminders/times'
import { planResetShort } from '@renderer/features/sidebar/plan-usage'
import { shortAgo } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { formatShortcut } from '@renderer/lib/platform'
import { pageGlide } from '@renderer/lib/row-glide'
import { openSession } from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { HomeContextMarkdown, HomeFacts } from './home-agent-message'
import { StageActionDock } from './home-blocking-detail'
import { OverviewRow } from './overview-parts'
import { HomeMark } from './queue-rows'
import { useProjectName, type RemindedSession } from './use-reminders'

const glideReminders = pageGlide('.k-ov-routine-row')

export const QueueReminderRow = memo(function QueueReminderRow({
  item: { key, summary, title, hostId, askedAt },
  selected,
  remoteHost,
  now,
  onSelect,
}: {
  item: RemindedSession
  selected: boolean
  remoteHost: string | null
  now: number
  onSelect: (key: string) => void
}) {
  const { t } = useTranslation('overview')
  const project = useProjectName()(summary)
  const mark = (
    <HomeMark size={14} agentId={summary.agentId} agentHostId={hostId} sessionId={summary.id} />
  )
  const root = { 'data-home-row-key': key, role: 'option', 'aria-selected': selected } as const
  return (
    <OverviewRow
      place="queue"
      kind="message"
      title={title}
      status={t('reminder.tag')}
      tone="new"
      project={project}
      host={remoteHost}
      time={shortAgo(askedAt, now)}
      selected={selected}
      onOpen={() => onSelect(key)}
      mark={mark}
      root={root}
    >
      <div
        {...root}
        tabIndex={0}
        data-selected={selected || undefined}
        className="k-ov-q-row"
        title={title}
        onClick={() => onSelect(key)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onSelect(key)
          }
        }}
      >
        <span className="k-ov-q-row__slot">
          <span className="k-ov-q-row__mark">{mark}</span>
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
              <Icon icon={Clock01Icon} size={12} />
              <span>{t('reminder.tag')}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="truncate" dir="auto">
              {project}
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

/** What the agent last said, null while it is read or when it said nothing. */
function useLastReply(sessionId: string): string | null {
  const [reply, setReply] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void host('reminders.lastReply', { sessionId }).then(
      ({ text }) => live && setReply(text),
      () => {},
    )
    return () => {
      live = false
    }
  }, [sessionId])
  return reply
}

/** A due reminder on the reading stage; mounted anew for each. */
export function ReminderDetail({
  item: { reminder, summary },
  header,
  contextChips,
  onLater,
}: {
  item: RemindedSession
  header: ReactNode
  contextChips: ReactNode
  onLater: () => void
}) {
  const { t } = useTranslation('overview')
  const reply = useLastReply(summary.id)
  const [busy, setBusy] = useState(false)
  const { at, setAt, note } = reminder
  return (
    <>
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}
          {note && (
            <div className="k-ov-nonblocking-hint">
              <div className="k-ov-quote__label">{t('reminder.note')}</div>
              <p className="wrap-anywhere text-primary" dir="auto">
                {note}
              </p>
            </div>
          )}
          {reply && (
            <div className="k-ov-quote">
              <div className="k-ov-quote__label">{t('reminder.lastSaid')}</div>
              <HomeContextMarkdown
                markdown={reply}
                projectPath={summary.projectPath}
                sessionId={summary.id}
              />
            </div>
          )}
          <HomeFacts
            facts={[
              {
                label: t('reminder.time'),
                value: t('reminder.timeSet', { time: reminderTime(at), set: reminderTime(setAt) }),
              },
              { label: t('reminder.now'), value: t(`reminder.state.${stateOf(summary)}`) },
            ]}
          />
          {contextChips}
        </div>
      </div>
      <StageActionDock>
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" disabled={busy} onClick={onLater}>
          <span>{t('reminder.again')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void finishReminder(reminder).finally(() => setBusy(false))
          }}
        >
          <span>{t('reminder.done')}</span>
        </Button>
        <Button
          variant="default"
          size="sm"
          data-ov-primary=""
          disabled={busy}
          onClick={() => openReminded(summary.id, reminder.id)}
        >
          <span>{t('reminder.open')}</span>
          <kbd className="k-ov-kbd">{formatShortcut('Mod+Enter')}</kbd>
        </Button>
      </StageActionDock>
    </>
  )
}

function stateOf({ status }: SessionSummary): 'idle' | 'running' | 'waiting' | 'failed' {
  if (status === 'running' || status === 'starting') return 'running'
  if (status === 'awaiting_permission') return 'waiting'
  return status === 'failed' || status === 'auth_required' ? 'failed' : 'idle'
}

/** The reminders still ahead, soonest first. */
export function PendingReminders({
  items,
  now,
  hostFilter,
}: {
  items: readonly RemindedSession[]
  now: number
  hostFilter: string | null
}) {
  const { t } = useTranslation('overview')
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const projectName = useProjectName()
  const sorted = useMemo(() => [...items].sort((a, b) => a.reminder.at - b.reminder.at), [items])
  return (
    <section className="k-ov-section" aria-label={t('reminder.tag')}>
      <div className="k-ov-sec-head">
        <div className="k-ov-sec-head__left">
          <h2 className="k-ov-sec-title">{t('reminder.tag')}</h2>
          <span className="k-ov-sec-meta">{t('reminder.pending', { count: sorted.length })}</span>
        </div>
      </div>
      <div ref={glideReminders} data-kettu-slot="overview-card" className="k-ov-surface-card">
        {sorted.map(({ key, reminder, summary, title, hostId }) => {
          const time = reminderTimeShort(reminder.at, now)
          const left = reminder.at - now < DAY ? planResetShort(reminder.at, now) : null
          const countdown = left && t('workbench.panorama.routines.inTime', { time: left })
          const project = projectName(summary)
          const remote = namesHosts && hostFilter === null ? hostName(hostId) : null
          const open = () => openSession(summary.id, summary.projectPath)
          const change = (at: Element | null) =>
            openTimeMenu({ ...sessionTimeAsk(summary.id, title), named: at === null }, at)
          const cancel = () => void cancelWithUndo(summary.id)
          return (
            <OverviewRow
              key={key}
              place="routines"
              kind="routine"
              title={title}
              tone="muted"
              time={time}
              detail={reminder.note ?? countdown}
              project={project}
              host={remote}
              buttons={[
                { id: 'change', label: t('reminder.change'), run: () => change(null), main: true },
                { id: 'cancel', label: t('reminder.cancel'), run: cancel },
              ]}
              onOpen={open}
              mark={<Icon icon={Clock01Icon} size={16} />}
            >
              <div className="k-ov-routine-row">
                <button type="button" className="k-ov-routine-row__main" onClick={open}>
                  <div className="k-ov-routine-row__name truncate" dir="auto">
                    {title}
                  </div>
                  <div className="k-ov-routine-row__meta">
                    <span className="k-ov-mono shrink-0">{time}</span>
                    {reminder.note ? (
                      // A long note leaves room for where the session is.
                      <MetaPart className="max-w-1/2 shrink-0 truncate">{reminder.note}</MetaPart>
                    ) : (
                      countdown && <MetaPart className="shrink-0">{countdown}</MetaPart>
                    )}
                    <MetaPart className="truncate">{project}</MetaPart>
                    {remote && <MetaPart className="truncate">{remote}</MetaPart>}
                  </div>
                </button>
                <Button
                  variant="outline"
                  size="xs"
                  className="k-ov-routine-row__run"
                  onClick={(event) => change(event.currentTarget)}
                >
                  {t('reminder.change')}
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  className="k-ov-routine-row__run"
                  onClick={cancel}
                >
                  {t('reminder.cancel')}
                </Button>
              </div>
            </OverviewRow>
          )
        })}
      </div>
    </section>
  )
}

function MetaPart({ className, children }: { className: string; children: string }) {
  return (
    <>
      <span aria-hidden="true">·</span>
      <span className={className} dir="auto">
        {children}
      </span>
    </>
  )
}

const DAY = 24 * 60 * 60_000
