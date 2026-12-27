import { useState, type ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { compactDuration } from '@renderer/lib/format'
import { errorMessage, reloadAppWindow } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openReport } from '@renderer/stores/report'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { RefreshCacheButton } from '@renderer/web/refresh-cache-action'
import { Glyph } from './glyph'
import { runningHere, useAnyRunningHere, useHostNotice, type HostNotice } from './use-host-notice'

/** The sessions a question names; the rest are counted. */
const NAMED = 4
const MINUTE = 60_000

/**
 * The agent host's state while it is away or does not answer: a card at the sidebar's foot, where
 * it moves and covers nothing of the page.
 */
export function HostNoticeCard({ className }: { className?: string }) {
  const notice = useHostNotice()
  if (!notice) return null
  // Each state starts over, so a question about a host that answered again is not asked later.
  return <Card key={notice.kind} notice={notice} className={className} />
}

function Card({ notice, className }: { notice: HostNotice; className?: string }) {
  const { t } = useTranslation('shell')
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const running = useAnyRunningHere()

  const restart = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.kettu.agents.restart()
    } catch (e) {
      setAsking(false)
      setError(errorMessage(e))
      setBusy(false)
    }
  }

  if (notice.kind === 'returning' || (busy && notice.kind === 'silent')) {
    const returning = notice.kind === 'returning' ? notice : null
    return (
      <Frame className={cn('flex min-h-11 items-center gap-2.5', className)}>
        <Spinner className="size-3.5 shrink-0 text-(--shell-muted)" />
        <span className="min-w-0 text-control font-medium text-pretty text-(--shell-ink)">
          {returning?.away
            ? t('hostBanner.reconnectingTo', { name: returning.away })
            : t(returning?.resuming ? 'hostBanner.reconnecting' : 'hostNotice.restarting')}
        </span>
      </Frame>
    )
  }
  if (asking) {
    return (
      <Frame className={className}>
        <Interrupts />
        <Actions>
          <Button size="xs" className="flex-1" disabled={busy} onClick={() => void restart()}>
            {t('hostNotice.restartNow')}
          </Button>
          <Button size="xs" variant="outline" className="flex-1" onClick={() => setAsking(false)}>
            {t('hostNotice.wait')}
          </Button>
        </Actions>
      </Frame>
    )
  }
  const silent = notice.kind === 'silent'
  const revoked = notice.kind === 'revoked'
  return (
    <Frame className={className}>
      <div className="flex items-start gap-2.25">
        <Glyph icon={Alert02Icon} size={16} className="mt-px shrink-0 text-danger" />
        <div className="min-w-0 flex-1">
          <Title>
            {t(
              silent ? 'hostNotice.silent' : revoked ? 'hostNotice.revoked' : 'hostNotice.stopped',
            )}
          </Title>
          <Note bad={error !== null}>
            {error ??
              (notice.kind === 'silent' ? (
                <SilentFor since={notice.since} running={running} />
              ) : (
                t(revoked ? 'hostNotice.revokedNote' : 'hostNotice.stoppedNote')
              ))}
          </Note>
        </div>
      </div>
      <Actions>
        {revoked ? (
          <Button size="xs" className="flex-1" onClick={reloadAppWindow}>
            {t('hostBanner.reloadWindow')}
          </Button>
        ) : (
          <>
            <Button
              size="xs"
              className="flex-1"
              disabled={busy}
              onClick={() => (silent && running ? setAsking(true) : void restart())}
            >
              {busy && <Spinner data-icon="inline-start" className="size-3" />}
              {t('hostBanner.restart')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              className="flex-1"
              onClick={() => void openReport({ origin: silent ? 'silent' : 'host' })}
            >
              {t('hostBanner.reportProblem')}
            </Button>
          </>
        )}
      </Actions>
      {isWeb && notice.kind === 'stopped' && (
        <RefreshCacheButton variant="quiet" size="xs" className="mt-1.25 w-full" />
      )}
    </Frame>
  )
}

function Frame({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      role="status"
      data-host-notice=""
      className={cn(
        'app-region-no-drag relative rounded-xl bg-(--shell-card) px-2.75 pt-2.75 pb-2.5 shadow-(--shell-card-shadow) motion-safe:animate-in motion-safe:animation-duration-(--duration-slow) motion-safe:fade-in',
        className,
      )}
    >
      {children}
    </div>
  )
}

function Title({ children }: { children: ReactNode }) {
  return (
    <div className="text-[calc(12.5px*var(--ui-scale))] leading-snug font-semibold text-(--shell-ink)">
      {children}
    </div>
  )
}

function Note({ bad = false, children }: { bad?: boolean; children: ReactNode }) {
  return (
    <p
      className={cn(
        'mt-0.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-pretty wrap-anywhere',
        bad ? 'text-danger' : 'text-(--shell-muted)',
      )}
    >
      {children}
    </p>
  )
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="mt-2.25 flex items-center gap-1.5">{children}</div>
}

function SilentFor({ since, running }: { since: number; running: boolean }) {
  const { t } = useTranslation('shell')
  const minutes = Math.floor((useNow() - since) / MINUTE)
  if (minutes < 1) return t(running ? 'hostNotice.silentNote' : 'hostNotice.silentIdleNote')
  return t(running ? 'hostNotice.silentNoteFor' : 'hostNotice.silentIdleNoteFor', {
    time: compactDuration(minutes * MINUTE),
  })
}

/** What a restart interrupts, before the user says that it may. */
function Interrupts() {
  const { t } = useTranslation('shell')
  const now = useNow()
  const sessions = useSessionsStore(useShallow((s) => runningHere(s.byId)))
  const more = sessions.length - NAMED
  return (
    <>
      <Title>{t('hostNotice.interrupts', { count: sessions.length })}</Title>
      <Note>{t('hostNotice.interruptsNote')}</Note>
      <ul className="mt-2 border-y border-border-subtle py-1.25 text-control text-(--shell-ink)">
        {sessions.slice(0, NAMED).map((session) => (
          <li
            key={session.id}
            className="flex h-[calc(26px*var(--ui-scale))] items-center gap-1.75"
          >
            <AgentMark agent={session.agentId} size={14} />
            <span className="min-w-0 flex-1 truncate" dir="auto">
              {sessionTitle(session)}
            </span>
            {session.turnStartedAt != null && (
              <span className="shrink-0 text-[calc(11.5px*var(--ui-scale))] text-(--shell-muted) tabular">
                {compactDuration(now - session.turnStartedAt)}
              </span>
            )}
          </li>
        ))}
        {more > 0 && (
          <li className="flex h-[calc(26px*var(--ui-scale))] items-center text-(--shell-muted)">
            {t('hostNotice.more', { count: more })}
          </li>
        )}
      </ul>
    </>
  )
}
