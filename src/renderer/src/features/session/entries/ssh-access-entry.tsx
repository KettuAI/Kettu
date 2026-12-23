// Card 1: Session SSH Access Grant card (pending) and compact R1 settled line (with Revoke).
// Built purely with Kettu-native UI primitives and semantic tokens from tokens.css.

import { memo, useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  ServerStack02Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { resolveSshLeaseHostId, revokeSshAccessLease } from '@shared/ssh-lease-revoke'
import { sshServerDisplayName, type SshLeaseDurationMinutes } from '@shared/ssh-vault'
import type { SshAccessEntry as Entry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host, hostAt, sessionHost } from '@renderer/lib/host'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { cn } from '@renderer/lib/utils'
import { loadHostSshLeases, useHostSshState, useSshServerName } from '@renderer/stores/ssh-vault'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { useAnswering } from './use-answering'

const DURATIONS: readonly SshLeaseDurationMinutes[] = [15, 30, 0]
const COLLAPSED_TARGETS = 5

export const SshAccessEntry = memo(function SshAccessEntry({
  sessionId,
  entryId,
  agentName,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const entry = useEntry(sessionId, entryId, 'ssh_access')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return entry.outcome === null ? (
    <SshAccessCard
      sessionId={sessionId}
      entry={entry}
      agentName={agentName}
      className={animation}
    />
  ) : (
    <SshAccessLine sessionId={sessionId} entry={entry} className={animation} />
  )
})

function SshAccessCard({
  sessionId,
  entry,
  agentName,
  className,
}: {
  sessionId: string
  entry: Entry
  agentName: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const { answering, error, away, send } = useAnswering(sessionId)
  const { name: hostLabel, hostId: summaryHostId } = useSessionHost(sessionId)
  const serverName = useSshServerName(resolveSshLeaseHostId(summaryHostId, sessionHost(sessionId)))
  const card = useRef<HTMLDivElement>(null)
  const [duration, setDuration] = useState<SshLeaseDurationMinutes>(entry.defaultDurationMinutes)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'allow' | 'allow_readonly' | 'deny'): Promise<void> => {
    if (away || answering !== null) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('sessions.answerSshAccess', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(decision !== 'deny' ? { durationMinutes: duration } : {}),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const hasProduction = entry.targets.some((target) => target.tier === 'production')
  const shownTargets = expanded ? entry.targets : entry.targets.slice(0, COLLAPSED_TARGETS)
  const hiddenCount = Math.max(0, entry.targets.length - shownTargets.length)
  const disabled = answering !== null || away

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <section
          aria-label={t('ssh.access.cardLabel')}
          className={cn(
            'overflow-hidden rounded-2xl border bg-(--thread-card) shadow-(--thread-card-shadow)',
            hasProduction ? 'border-(--danger-border)' : 'border-border-strong',
          )}
        >
          {/* Header */}
          <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-3">
            <div
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-lg',
                hasProduction ? 'bg-(--danger-tint) text-(--danger)' : 'bg-subtle text-foreground',
              )}
            >
              <HugeiconsIcon icon={ServerStack02Icon} size={15} strokeWidth={1.8} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-ui font-semibold text-foreground">
                  {t('ssh.access.title', { agent: agentName })}
                </span>
                <span
                  className={cn(
                    'rounded-md px-1.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium',
                    entry.requestedLevel === 'exec'
                      ? 'bg-(--warning-tint) text-(--warning)'
                      : 'bg-(--success-tint) text-(--success)',
                  )}
                >
                  {entry.requestedLevel === 'exec' ? t('ssh.level.exec') : t('ssh.level.read')}
                </span>
                {entry.groupLabel && (
                  <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-secondary">
                    {entry.groupLabel}
                  </span>
                )}
                {hasProduction && (
                  <span className="rounded-md bg-(--danger-tint) px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-semibold tracking-wide text-(--danger)">
                    PROD
                  </span>
                )}
              </div>
              <p className="text-[calc(12px*var(--ui-scale))] text-secondary">
                {t('ssh.access.subtitle', {
                  count: entry.targets.length,
                  host: hostLabel ?? 'localhost',
                })}
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-(--warning-tint) px-2.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium text-(--attention)">
              <span className="size-1.5 rounded-full bg-(--attention-dot)" />
              {t('status.needsApproval')}
            </span>
          </div>

          {/* Body */}
          <div className="flex flex-col gap-3 px-4 py-3">
            {entry.reason && (
              <p
                className="rounded-lg bg-subtle px-3 py-2 text-hint text-foreground"
                data-selectable=""
              >
                {entry.reason}
              </p>
            )}

            {/* Target list */}
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap gap-1.5">
                {shownTargets.map((target) => (
                  <span
                    key={target.id}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 font-mono text-[calc(11px*var(--ui-scale))]',
                      target.tier === 'production'
                        ? 'border-(--danger-border) bg-(--danger-tint) text-foreground'
                        : 'border-border-subtle bg-surface text-foreground',
                    )}
                  >
                    <span className="font-semibold">
                      {serverName(target.id, sshServerDisplayName(target))}
                    </span>
                    <span className="text-tertiary">{target.endpoint}</span>
                    {target.jumpAlias && (
                      <span className="text-tertiary">via {target.jumpAlias}</span>
                    )}
                    {target.tier === 'production' && (
                      <span className="font-sans text-[calc(10px*var(--ui-scale))] font-semibold text-(--danger)">
                        PROD
                      </span>
                    )}
                  </span>
                ))}
              </div>
              {(hiddenCount > 0 || expanded) && entry.targets.length > COLLAPSED_TARGETS && (
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => !prev)}
                  className="inline-flex w-fit items-center gap-1 text-[calc(12px*var(--ui-scale))] font-medium text-secondary hover:text-foreground"
                >
                  <HugeiconsIcon
                    icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
                    size={13}
                    strokeWidth={1.8}
                  />
                  <span>
                    {expanded
                      ? t('ssh.targets.collapse')
                      : t('ssh.targets.showMore', { count: hiddenCount })}
                  </span>
                </button>
              )}
            </div>

            {hasProduction && (
              <div className="flex items-start gap-2 rounded-xl border border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-[calc(12px*var(--ui-scale))] text-(--danger)">
                <HugeiconsIcon
                  icon={Shield01Icon}
                  size={15}
                  strokeWidth={1.9}
                  className="mt-0.5 shrink-0"
                />
                <span>{t('ssh.access.prodNotice')}</span>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border-subtle bg-subtle px-4 py-2.5">
            <div
              role="radiogroup"
              aria-label={t('ssh.access.durationLabel')}
              className="inline-flex items-center rounded-lg bg-surface p-0.5 text-[calc(12px*var(--ui-scale))] shadow-xs"
            >
              {DURATIONS.map((opt) => {
                const active = duration === opt
                return (
                  <button
                    key={String(opt)}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled}
                    onClick={() => setDuration(opt)}
                    className={cn(
                      'rounded-md px-2 py-1 font-medium transition-colors',
                      active
                        ? 'bg-subtle text-foreground shadow-xs'
                        : 'text-secondary hover:text-foreground',
                    )}
                  >
                    {opt === 0
                      ? t('ssh.duration.session')
                      : t('ssh.duration.minutes', { minutes: opt })}
                  </button>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="dialog"
                disabled={disabled}
                className="ui-prc__btn--deny"
                onClick={() => void answer('deny')}
              >
                <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} />
                <span>{t('ssh.access.deny')}</span>
              </Button>

              {entry.requestedLevel === 'exec' && (
                <Button
                  type="button"
                  variant="outline"
                  size="dialog"
                  disabled={disabled}
                  onClick={() => void answer('allow_readonly')}
                >
                  <span>{t('ssh.access.allowReadOnly')}</span>
                </Button>
              )}

              <Button
                type="button"
                size="dialog"
                disabled={disabled}
                data-answer-enter=""
                onClick={() => void answer('allow')}
              >
                <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
                <span>{t('ssh.access.allow')}</span>
              </Button>
            </div>
          </div>
        </section>
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </ProtectedSurface>
    </div>
  )
}

function SshAccessLine({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation('session')
  const { hostId: summaryHostId } = useSessionHost(sessionId)
  const hostId = resolveSshLeaseHostId(summaryHostId, sessionHost(sessionId))
  const { leases } = useHostSshState(hostId)
  const serverName = useSshServerName(hostId)
  const [revoking, setRevoking] = useState(false)
  const revokingRef = useRef(false)
  const [expanded, setExpanded] = useState(false)
  const outcome = entry.outcome!

  const leaseId = outcome.kind === 'granted' && !outcome.revoked ? outcome.leaseId : null
  const leaseStillActive = leaseId !== null && leases.some((l) => l.id === leaseId)

  const handleRevoke = async (): Promise<void> => {
    if (!leaseId || revokingRef.current) return
    revokingRef.current = true
    setRevoking(true)
    try {
      const result = await revokeSshAccessLease({
        hostId,
        leaseId,
        request: hostAt,
        refreshLeases: loadHostSshLeases,
      })
      if (result.status === 'revoked') {
        toast(t('ssh.access.revokedToast'))
      } else if (result.status === 'not_revoked') {
        toast(t('ssh.access.revokeNotFoundToast'), undefined, { tone: 'warning' })
      } else {
        toast(errorMessage(result.error), undefined, { tone: 'warning' })
      }
    } finally {
      revokingRef.current = false
      setRevoking(false)
    }
  }

  const ok = outcome.kind === 'granted' && !outcome.revoked
  const summary =
    outcome.kind === 'granted'
      ? outcome.revoked
        ? t('ssh.access.settledRevoked', { count: entry.targets.length })
        : t('ssh.access.settledGranted', {
            level: outcome.level === 'exec' ? t('ssh.level.exec') : t('ssh.level.read'),
            count: entry.targets.length,
            duration:
              outcome.durationMinutes === 0
                ? t('ssh.duration.session')
                : t('ssh.duration.minutes', { minutes: outcome.durationMinutes }),
          })
      : outcome.kind === 'denied'
        ? t('ssh.access.settledDenied', { count: entry.targets.length })
        : outcome.kind === 'expired'
          ? t('ssh.access.settledTimeout')
          : t('ssh.access.settledCancelled')

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <div className="flex flex-wrap items-center gap-2 py-1 text-hint text-secondary">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex min-w-0 items-center gap-1.5 text-left hover:text-foreground"
        >
          <HugeiconsIcon
            icon={ok ? CheckmarkCircle02Icon : CancelCircleIcon}
            size={14}
            strokeWidth={1.9}
            className={cn('shrink-0', ok ? 'text-(--success)' : 'text-tertiary')}
          />
          <span className="truncate">{summary}</span>
          {entry.device && (
            <span className="text-[calc(11px*var(--ui-scale))] text-tertiary">
              · {t('ssh.approvedFrom', { device: entry.device.name })}
            </span>
          )}
          <HugeiconsIcon
            icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
            strokeWidth={1.8}
            className="shrink-0 text-tertiary"
          />
        </button>

        {leaseStillActive && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={revoking}
            className="ml-auto text-(--danger) hover:bg-(--danger-tint) hover:text-(--danger)"
            onClick={() => void handleRevoke()}
          >
            {t('ssh.access.revoke')}
          </Button>
        )}
      </div>

      {expanded && (
        <div className="mt-1 mb-1 flex flex-wrap gap-1.5 pl-5">
          {entry.targets.map((target) => (
            <span
              key={target.id}
              className="rounded-md bg-subtle px-2 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-secondary"
            >
              {serverName(target.id, sshServerDisplayName(target))} ({target.endpoint})
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
