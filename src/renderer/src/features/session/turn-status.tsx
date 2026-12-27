import { memo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { activeBrowserControl } from '@shared/browser'
import { modelWaitKind } from '@shared/turn-phase'
import { Trans } from '@renderer/components/trans'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { duration, tokens } from '@renderer/lib/format'
import { sessionHost } from '@renderer/lib/host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { useSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'
import { useHostSilent } from '@renderer/features/shell/use-host-notice'
import { useBrowserStore } from '@renderer/stores/browser'
import { deviceInUse, useDevicesStore } from '@renderer/stores/devices'
import { terminalInUse, useTerminalsStore } from '@renderer/stores/terminals'
import { useThreadsStore } from '@renderer/stores/threads'
import { isRunningPhase } from './turn-dot-patterns'
import { StatusGlint, TurnDots } from './turn-dots'
import { askedStep, replicaTurnPhase, replicaWritingId, turnTokens } from './turn-phase'
import { clearBeat, setBeatTimeout } from '@renderer/lib/beat'

/** Phases in which the agent thinks or writes rather than works in the app it uses. */
const QUIET_PHASES = new Set([
  'thinking',
  'writing',
  'compacting',
  'approval',
  'question',
  'waiting_background',
  'waiting_model',
])

/** The time since `since` in whole seconds, ticking on its own so nothing around it re-renders. */
export function TurnClock({ since }: { since: number }) {
  useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer: number | null = null
    const stop = () => {
      if (timer !== null) {
        clearBeat(timer)
        timer = null
      }
    }
    // Just past each whole second, so a timer that fires late never skips one.
    const schedule = () => {
      if (isPageHidden()) return
      const delay = 1000 - (Math.max(0, Date.now() - since) % 1000) + 5
      timer = setBeatTimeout(() => {
        timer = null
        setNow(Date.now())
        schedule()
      }, delay)
    }
    const unsubVisibility = subscribePageVisibility((hidden) => {
      if (hidden) {
        stop()
      } else {
        setNow(Date.now())
        stop()
        schedule()
      }
    })
    schedule()
    return () => {
      stop()
      unsubVisibility()
    }
  }, [since])
  const elapsed = Math.max(0, now - since)
  return <span className="tabular">{duration(elapsed - (elapsed % 1000))}</span>
}

/** The same line as the theme draws it, which ticks on its own as `TurnClock` does. */
function ThemedStatus({
  of,
  phase,
  label,
  waiting,
  since,
  tokens: added,
  thought,
  silent,
}: {
  of: ActiveComponent<'thread.working'>
  phase: ReturnType<typeof replicaTurnPhase>['phase']
  label: string
  waiting: boolean
  since: number | null
  tokens: number | null
  thought: number | null
  silent: { since: number; error: string | null } | null
}) {
  const now = useSeconds()
  const secondsFrom = (at: number) => Math.max(0, Math.floor((now - at) / 1000))
  return (
    <Themed
      of={of}
      data={{
        phase,
        label,
        waiting,
        ...(since === null ? {} : { since: secondsFrom(since) }),
        ...(added === null ? {} : { tokens: added }),
        ...(thought === null ? {} : { thinkingTokens: thought }),
        ...(silent
          ? {
              silent: {
                seconds: secondsFrom(silent.since),
                ...(silent.error ? { error: silent.error } : {}),
              },
            }
          : {}),
      }}
      parts={{ dots: isRunningPhase(phase) && <TurnDots phase={phase} /> }}
      // Only the phase is announced: the rest changes too often to read out.
      root={{ role: 'status', 'aria-live': 'off', 'aria-label': label }}
      fallback={label}
    />
  )
}

/**
 * The running turn's status, the thread's last line at the left, where the reply will start: how
 * long it has run, its tokens and its phase, with the attention dot in place of the running dots
 * while it waits for you: to answer, to do a step it asked for, or to hand back the page or the
 * app you took over. While the agent writes a message, that message's own label carries the
 * turn, so this line steps aside: two turn marks never show at once.
 */
export const TurnStatus = memo(function TurnStatus({
  sessionId,
  afterSent,
}: {
  sessionId: string
  afterSent: boolean
}) {
  const { t } = useTranslation(['session', 'control', 'shell'])
  const themed = useThemeComponent('thread.working')
  const tokenUnit = useTokenUnit()
  const startedAt = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.turnStartedAt ?? null,
  )
  const added = useThreadsStore((s) => turnTokens(s.replicas[sessionId]?.state?.session))
  const { phase, count } = useThreadsStore(
    useShallow((s) => replicaTurnPhase(s.replicas[sessionId])),
  )
  const modelWait = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.modelWait ?? null)
  const thinkingTokens = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.thinkingTokens ?? 0,
  )
  const clockOffset = useThreadsStore((s) => s.replicas[sessionId]?.clockOffset ?? 0)
  const writing = useThreadsStore((s) => replicaWritingId(s.replicas[sessionId]) !== null)
  const asked = useThreadsStore((s) => askedStep(s.replicas[sessionId]?.state))
  // The session's page on this computer: the user holds it, or a call of the agent's acts on it.
  const page = useBrowserStore((s) => {
    const control = activeBrowserControl(s.bySession[sessionId])
    if (control?.kind === 'you') return 'you'
    return control?.kind === 'agent' && control.acting ? 'using' : null
  })
  // The app the session uses on its computer: the user holds it, or the agent works in it.
  const computer = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.computer ?? null)
  // A device of the session's: the user holds it, or a call of the agent's acts on it.
  const device = useDevicesStore(
    useShallow((s) => {
      const used = deviceInUse(s.devices, sessionId)
      const control = used?.operator.control
      const state =
        control?.kind === 'you'
          ? 'you'
          : control?.kind === 'agent' && control.acting
            ? 'using'
            : null
      return { state, name: used?.name ?? '' }
    }),
  )
  // A terminal its agent started that the user took over.
  const terminal = useTerminalsStore((s) => {
    const used = terminalInUse(s, sessionId)
    return used?.control.kind === 'you' ? used.name : null
  })
  const app = computer?.app ?? null
  const appHeld = computer?.control === 'you'
  const appUsed = !!app && !appHeld && !QUIET_PHASES.has(phase)
  // What it last said is out of date while the host answers nothing.
  const silent = useHostSilent() && sessionHost(sessionId) === null
  // The device or terminal the user holds, which the turn waits for.
  const holding = device.state === 'you' ? device.name : terminal
  const waiting =
    phase === 'approval' ||
    phase === 'question' ||
    asked !== null ||
    page === 'you' ||
    appHeld ||
    holding !== null
  // While an agent message carries the turn's writing indicator (or whenever the phase is writing
  // without a user-hold prompt taking precedence), step aside so only AIAnswer renders Writing.
  if (!waiting && (writing || phase === 'writing')) return null
  const separator = <i aria-hidden>·</i>
  const showsModelWait =
    phase === 'waiting_model' &&
    modelWait !== null &&
    asked === null &&
    page === null &&
    !appHeld &&
    holding === null &&
    !appUsed &&
    device.state !== 'using'
  const waitKind = modelWaitKind(modelWait)
  const modelWaitLabel = showsModelWait
    ? modelWait.attempt !== undefined
      ? modelWait.maxAttempts !== undefined
        ? t('thread.modelWait.retryingOf', {
            attempt: modelWait.attempt,
            max: modelWait.maxAttempts,
          })
        : t('thread.modelWait.retrying', { attempt: modelWait.attempt })
      : t(waitKind === 'preparing' ? 'thread.modelWait.preparing' : 'thread.phase.waiting_model')
    : null
  const text = silent
    ? t('shell:hostNotice.silent')
    : asked
      ? t(`control:status.asks.${asked}`)
      : page === 'you'
        ? t('control:status.you.tab')
        : appHeld
          ? t('control:status.you.app', { target: app ?? t('control:held.computer') })
          : holding !== null
            ? t('control:status.you.app', { target: holding })
            : page === 'using'
              ? t('control:status.using.browser')
              : appUsed
                ? t('control:status.using.app', { target: app })
                : device.state === 'using'
                  ? t('control:status.using.app', { target: device.name })
                  : (modelWaitLabel ?? t(`thread.phase.${phase}`, { count }))
  // The thought's estimate follows its own label only, never one of an app or a step to do.
  const thought =
    phase === 'thinking' &&
    thinkingTokens > 0 &&
    !waiting &&
    page === null &&
    device.state !== 'using'
      ? thinkingTokens
      : null
  const modelWaitError = showsModelWait && modelWait.error ? modelWait.error : null
  if (themed) {
    return (
      <ThemedStatus
        of={themed}
        phase={phase}
        label={text}
        waiting={waiting}
        since={startedAt === null ? null : startedAt + clockOffset}
        tokens={added}
        thought={thought}
        silent={
          showsModelWait ? { since: modelWait.since + clockOffset, error: modelWaitError } : null
        }
      />
    )
  }
  const statusLine = (
    <div role="status" className="ks-status" data-after-sent={afterSent ? '' : undefined}>
      {waiting ? <span aria-hidden className="ks-status__attn" /> : <TurnDots phase={phase} />}
      {/* Only the phase is announced; the clock and the count change too often to read out. */}
      {startedAt !== null && (
        <>
          <span aria-live="off">
            <TurnClock since={startedAt + clockOffset} />
          </span>
          {separator}
        </>
      )}
      {added !== null && (
        <>
          <span aria-live="off" className="tabular">
            {t('thread.tokens', { count: added, tokens: tokens(added, tokenUnit) })}
          </span>
          {separator}
        </>
      )}
      <span
        key={
          (silent ? 'silent' : null) ??
          asked ??
          page ??
          (appHeld ? 'app-held' : holding !== null ? 'held' : appUsed ? 'app' : device.state) ??
          (showsModelWait ? `waiting_model:${waitKind}:${modelWait.attempt ?? 0}` : phase)
        }
        className={cn(
          'ks-status__label min-w-0 animate-in truncate animation-duration-(--duration-base) fade-in slide-in-from-bottom-1',
          !waiting && !silent && 'ks-status__label--shimmer',
        )}
        data-text={!waiting && !silent ? text : undefined}
      >
        {text}
        {!waiting && !silent && <StatusGlint text={text} />}
      </span>
      {thought !== null && (
        <>
          {separator}
          <span aria-live="off" className="shrink-0 tabular">
            {t('thread.thinkingTokens', { count: thought, tokens: tokens(thought, tokenUnit) })}
          </span>
        </>
      )}
      {showsModelWait && (
        <>
          {separator}
          <span aria-live="off" className="shrink-0 tabular">
            {waitKind === 'preparing' ? (
              <Trans
                t={t}
                i18nKey="thread.modelWait.silentFor"
                components={{ time: <TurnClock since={modelWait.since + clockOffset} /> }}
              />
            ) : (
              <>
                {t('thread.modelWait.waitedPrefix')}
                <TurnClock since={modelWait.since + clockOffset} />
              </>
            )}
          </span>
        </>
      )}
    </div>
  )
  if (!modelWaitError) return statusLine
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {statusLine}
      <div className="min-w-0 pl-5">
        <span className="block truncate font-mono text-meta text-tertiary" title={modelWaitError}>
          {t('thread.modelWait.lastError', { error: modelWaitError })}
        </span>
      </div>
    </div>
  )
})
