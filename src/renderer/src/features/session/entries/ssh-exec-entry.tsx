// Card 2 (Batch command approval), Running states (3x3 TurnDots), Card 3 (Canary verification
// with inverted safe buttons on failure), and compact R1 settled summary row with expandable
// per-host exit codes and outputs.

import { memo, useEffect, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  CommandLineIcon,
  Copy01Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  canExpandSshExecSettled,
  hasCommandText,
  singleLineCommandPreview,
} from '@shared/command-preview'
import type { SshExecEntry as Entry, SshExecNodeOutcome } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Bar } from '@renderer/components/ui/bar'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { host } from '@renderer/lib/host'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { cn } from '@renderer/lib/utils'
import { TurnDots } from '../turn-dots'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { SshTargetLabel } from './ssh-target'
import { shortSshTargetName } from './ssh-target-name'
import { useAnswering } from './use-answering'

const COLLAPSED_TARGETS = 6

/** The short name of the server with this alias, which is all a run's progress records. */
function shortNameOf(entry: Entry, alias: string): string {
  return shortSshTargetName(entry.targets.find((target) => target.alias === alias) ?? { alias })
}

export const SshExecEntry = memo(function SshExecEntry({
  sessionId,
  entryId,
  agentName,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const entry = useEntry(sessionId, entryId, 'ssh_exec')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null

  switch (entry.phase) {
    case 'pending_exec':
      return (
        <SshExecApprovalCard
          sessionId={sessionId}
          entry={entry}
          agentName={agentName}
          className={animation}
        />
      )
    case 'canary_running':
    case 'rolling':
      return <SshExecRunningCard entry={entry} className={animation} />
    case 'pending_rollout':
      return <SshCanaryReviewCard sessionId={sessionId} entry={entry} className={animation} />
    case 'settled':
      return <SshExecSettledLine entry={entry} className={animation} />
  }
})

function CommandBlock({ command }: { command: string }) {
  const { t } = useTranslation('session')
  const copy = (): void => {
    void navigator.clipboard?.writeText(command).then(
      () => toast(t('ssh.exec.copied')),
      () => {},
    )
  }
  return (
    <div className="group relative rounded-xl border border-border-subtle bg-(--bg-code-block) px-3 py-2.5">
      <pre
        data-selectable=""
        data-search-body=""
        className="max-h-40 overflow-y-auto pr-7 font-mono text-[calc(12px*var(--ui-scale))] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground"
      >
        {command}
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label={t('ssh.exec.copyCommand')}
        title={t('ssh.exec.copyCommand')}
        className="absolute top-2 right-2 rounded-md p-1 text-tertiary opacity-0 transition-opacity hover:bg-hover hover:text-foreground group-hover:opacity-100 focus:opacity-100"
      >
        <HugeiconsIcon icon={Copy01Icon} size={13} strokeWidth={1.8} />
      </button>
    </div>
  )
}

/** Card 2: Command & batch rollout approval. */
function SshExecApprovalCard({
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
  const { name: hostLabel } = useSessionHost(sessionId)
  const card = useRef<HTMLDivElement>(null)

  const canCanary = entry.targets.length >= 2
  const [canary, setCanary] = useState(canCanary && entry.defaultCanary)
  const [canaryAlias, setCanaryAlias] = useState(
    entry.canaryTargetAlias || entry.targets[0]?.alias || '',
  )
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'run' | 'deny'): Promise<void> => {
    if (away || answering !== null) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('sessions.answerSshExec', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(decision === 'run' && canCanary ? { canary, canaryAlias } : {}),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const isHighRisk = entry.highRiskMatches.length > 0
  const shownTargets = expanded ? entry.targets : entry.targets.slice(0, COLLAPSED_TARGETS)
  const hiddenCount = Math.max(0, entry.targets.length - shownTargets.length)
  const disabled = answering !== null || away
  const danger = entry.hasProduction || isHighRisk

  const primaryLabel =
    canCanary && canary
      ? t('ssh.exec.runCanary', { alias: shortNameOf(entry, canaryAlias) })
      : entry.targets.length > 1
        ? t('ssh.exec.runAll', { count: entry.targets.length })
        : t('ssh.exec.runOne')

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="command-approval" scope="thread" elevated>
        <section
          aria-label={t('ssh.exec.cardLabel')}
          className={cn(
            'overflow-hidden rounded-2xl border bg-(--thread-card) shadow-(--thread-card-shadow)',
            danger ? 'border-(--danger-border)' : 'border-border-strong',
          )}
        >
          {/* Header */}
          <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-3">
            <div
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-lg',
                danger ? 'bg-(--danger-tint) text-(--danger)' : 'bg-subtle text-foreground',
              )}
            >
              <HugeiconsIcon icon={CommandLineIcon} size={15} strokeWidth={1.8} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-ui font-semibold text-foreground">
                  {t('ssh.exec.title', { count: entry.targets.length })}
                </span>
                {entry.hasProduction && (
                  <span className="rounded-md bg-(--danger-tint) px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-semibold tracking-wide text-(--danger)">
                    PROD
                  </span>
                )}
                {isHighRisk && (
                  <span className="rounded-md bg-(--danger-tint) px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-semibold text-(--danger)">
                    {t('ssh.exec.highRiskBadge')}
                  </span>
                )}
                {entry.fullAccessOverride && (
                  <span className="rounded-md bg-subtle px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-secondary">
                    {t('ssh.exec.fullAccessGuard')}
                  </span>
                )}
              </div>
              <p className="text-[calc(12px*var(--ui-scale))] text-secondary">
                {t('ssh.exec.subtitle', { agent: agentName, host: hostLabel ?? 'localhost' })}
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-(--warning-tint) px-2.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium text-(--attention)">
              <span className="size-1.5 rounded-full bg-(--attention-dot)" />
              {t('status.needsApproval')}
            </span>
          </div>

          {/* Body */}
          <div className="flex flex-col gap-3 px-4 py-3">
            {isHighRisk && (
              <div className="flex items-start gap-2 rounded-xl border border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-[calc(12px*var(--ui-scale))] text-(--danger)">
                <HugeiconsIcon
                  icon={Alert02Icon}
                  size={15}
                  strokeWidth={1.9}
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0">
                  <p className="font-semibold">{t('ssh.exec.highRiskWarning')}</p>
                  <p className="mt-0.5 opacity-90">
                    {entry.highRiskMatches.map((m) => m.label).join(' · ')}
                  </p>
                </div>
              </div>
            )}

            <CommandBlock command={entry.command} />

            {/* Targets */}
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap gap-1.5">
                {shownTargets.map((target) => (
                  <span
                    key={target.id}
                    className={cn(
                      'inline-flex max-w-full flex-wrap items-center gap-x-1.5 rounded-md border px-2 py-0.5 text-[calc(11px*var(--ui-scale))]',
                      target.tier === 'production'
                        ? 'border-(--danger-border) bg-(--danger-tint) text-foreground'
                        : 'border-border-subtle bg-surface text-secondary',
                    )}
                  >
                    <SshTargetLabel target={target} />
                    {target.tier === 'production' && (
                      <span className="text-[calc(10px*var(--ui-scale))] font-semibold text-(--danger)">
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

            {/* Canary toggle */}
            {canCanary && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-subtle px-3 py-2 text-hint">
                <label className="flex cursor-pointer items-center gap-2 text-foreground">
                  <input
                    type="checkbox"
                    checked={canary}
                    disabled={disabled}
                    onChange={(e) => setCanary(e.target.checked)}
                    className="size-4 rounded border-border-strong accent-(--focus)"
                  />
                  <span>{t('ssh.exec.canaryToggle')}</span>
                </label>
                {canary && (
                  <select
                    value={canaryAlias}
                    disabled={disabled}
                    onChange={(e) => setCanaryAlias(e.target.value)}
                    className="h-7 max-w-full min-w-0 rounded-md border border-border-default bg-surface px-2 text-[calc(11px*var(--ui-scale))] text-foreground outline-none focus:border-(--focus)"
                  >
                    {entry.targets.map((target) => (
                      <option key={target.id} value={target.alias}>
                        {`${target.endpoint} \u00b7 ${shortSshTargetName(target)}`}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-subtle px-4 py-2.5">
            <Button
              type="button"
              variant="outline"
              size="dialog"
              disabled={disabled}
              className="ui-prc__btn--deny"
              onClick={() => void answer('deny')}
            >
              <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} />
              <span>{t('ssh.exec.cancel')}</span>
            </Button>
            <Button
              type="button"
              variant={isHighRisk ? 'destructive' : 'default'}
              size="dialog"
              disabled={disabled}
              data-answer-enter=""
              onClick={() => void answer('run')}
            >
              <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
              <span>{primaryLabel}</span>
            </Button>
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

/** Running state for canary_running and rolling phases using Kettu's 3x3 TurnDots. */
function SshExecRunningCard({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('session')
  const [expanded, setExpanded] = useState(false)
  const total = entry.progress?.total ?? entry.targets.length
  const completed = entry.progress?.completed ?? 0
  const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0
  const hasCommand = hasCommandText(entry.command)
  const commandPreview = singleLineCommandPreview(entry.command)

  const header = (
    <>
      <TurnDots phase="working" className="size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-ui font-medium text-foreground">
          {entry.phase === 'canary_running'
            ? t('ssh.exec.runningCanary', {
                alias: shortNameOf(
                  entry,
                  entry.progress?.currentAlias ||
                    entry.canaryTargetAlias ||
                    entry.targets[0]?.alias ||
                    '',
                ),
              })
            : t('ssh.exec.rollingProgress', { completed, total, failed: 0 })}
        </p>
        {!expanded && commandPreview && (
          <p
            title={entry.command}
            className="truncate font-mono text-[calc(11px*var(--ui-scale))] text-secondary"
          >
            {commandPreview}
          </p>
        )}
      </div>
      {entry.phase === 'rolling' && (
        <span className="shrink-0 font-mono text-[calc(11px*var(--ui-scale))] text-tertiary tabular-nums">
          {pct}%
        </span>
      )}
      {hasCommand && (
        <HugeiconsIcon
          icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
          size={13}
          strokeWidth={1.8}
          className="shrink-0 text-tertiary transition-colors group-hover/running:text-foreground"
        />
      )}
    </>
  )

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <section className="rounded-2xl border border-border-default bg-(--thread-card) px-4 py-3 shadow-(--thread-card-shadow)">
        {hasCommand ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="group/running flex w-full items-center gap-2.5 rounded-lg text-left outline-none focus-visible:focus-ring"
          >
            {header}
          </button>
        ) : (
          <div className="flex items-center gap-2.5">{header}</div>
        )}
        {entry.phase === 'rolling' && (
          <Bar
            className="mt-2.5 [--bar-fill:var(--thread-fox)] [--bar-height:--spacing(1.5)]"
            value={pct}
          />
        )}
        {expanded && hasCommand && (
          <div className="mt-2.5">
            <CommandBlock command={entry.command} />
          </div>
        )}
      </section>
    </div>
  )
}

/** Card 3: Canary result inspection with inverted safe defaults when canary failed. */
function SshCanaryReviewCard({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation('session')
  const { answering, error, away, send } = useAnswering(sessionId)
  const card = useRef<HTMLDivElement>(null)
  const canary = entry.canaryResult
  const failed =
    !canary || canary.status !== 'ok' || (canary.exitCode !== null && canary.exitCode !== 0)
  const remainingCount = Math.max(0, entry.targets.length - 1)
  const canaryAlias = canary?.alias ?? entry.canaryTargetAlias
  const canaryTarget = entry.targets.find((target) => target.alias === canaryAlias)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'continue' | 'stop'): Promise<void> => {
    if (away || answering !== null) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('sessions.answerSshRollout', { sessionId, entryId: entry.id, decision }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const disabled = answering !== null || away
  const preview = [canary?.stdout, canary?.stderr].filter(Boolean).join('\n').trim()

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="command-approval" scope="thread" elevated>
        <section
          aria-label={t('ssh.canary.cardLabel')}
          className={cn(
            'overflow-hidden rounded-2xl border bg-(--thread-card) shadow-(--thread-card-shadow)',
            failed ? 'border-(--danger-border)' : 'border-border-strong',
          )}
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-3">
            <div
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-lg',
                failed
                  ? 'bg-(--danger-tint) text-(--danger)'
                  : 'bg-(--success-tint) text-(--success)',
              )}
            >
              <HugeiconsIcon
                icon={failed ? Alert02Icon : CheckmarkCircle02Icon}
                size={15}
                strokeWidth={1.9}
              />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-ui font-semibold text-foreground">
                {failed
                  ? t('ssh.canary.failedTitle', { alias: shortNameOf(entry, canaryAlias) })
                  : t('ssh.canary.passedTitle', { alias: shortNameOf(entry, canaryAlias) })}
              </p>
              {canaryTarget && (
                <p
                  dir="ltr"
                  className="font-mono text-[calc(11px*var(--ui-scale))] [overflow-wrap:anywhere] text-secondary"
                >
                  {canaryTarget.endpoint}
                </p>
              )}
              <p className="font-mono text-[calc(11px*var(--ui-scale))] text-secondary tabular-nums">
                {t('ssh.canary.meta', {
                  code: canary?.exitCode ?? '—',
                  ms: canary?.durationMs ?? 0,
                  remaining: remainingCount,
                })}
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-(--warning-tint) px-2.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium text-(--attention)">
              <span className="size-1.5 rounded-full bg-(--attention-dot)" />
              {t('status.needsApproval')}
            </span>
          </div>

          <div className="flex flex-col gap-2.5 px-4 py-3">
            {canary?.error && (
              <p className="rounded-lg bg-(--danger-tint) px-3 py-2 text-hint text-(--danger)">
                {canary.error}
              </p>
            )}
            {preview ? (
              <pre
                data-selectable=""
                className="max-h-44 overflow-y-auto rounded-xl border border-border-subtle bg-(--bg-code-block) p-3 font-mono text-[calc(11px*var(--ui-scale))] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground"
              >
                {preview}
              </pre>
            ) : (
              <p className="text-hint text-tertiary">{t('ssh.canary.noOutput')}</p>
            )}
            {failed && (
              <div className="flex items-center gap-2 text-[calc(12px*var(--ui-scale))] text-(--danger)">
                <HugeiconsIcon icon={Shield01Icon} size={14} strokeWidth={1.9} />
                <span>{t('ssh.canary.failedAdvice')}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-subtle px-4 py-2.5">
            {failed ? (
              <>
                <Button
                  type="button"
                  variant="destructive-outline"
                  size="dialog"
                  disabled={disabled}
                  onClick={() => void answer('continue')}
                >
                  <span>{t('ssh.canary.forceContinue', { count: remainingCount })}</span>
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="dialog"
                  disabled={disabled}
                  className="ui-prc__btn--deny"
                  data-answer-enter=""
                  onClick={() => void answer('stop')}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} />
                  <span>{t('ssh.canary.abortRecommended')}</span>
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="dialog"
                  disabled={disabled}
                  className="ui-prc__btn--deny"
                  onClick={() => void answer('stop')}
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} />
                  <span>{t('ssh.canary.abort', { count: remainingCount })}</span>
                </Button>
                <Button
                  type="button"
                  size="dialog"
                  disabled={disabled}
                  data-answer-enter=""
                  onClick={() => void answer('continue')}
                >
                  <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
                  <span>{t('ssh.canary.continue', { count: remainingCount })}</span>
                </Button>
              </>
            )}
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

/** Compact R1 summary row after execution settles, expandable to inspect per-host results. */
function SshExecSettledLine({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('session')
  const [expanded, setExpanded] = useState(false)
  const outcome = entry.outcome
  const nodes = outcome && 'nodes' in outcome ? outcome.nodes : []
  const succeeded = nodes.filter((n) => n.status === 'ok').length
  const failed = nodes.filter((n) => n.status === 'failed' || n.status === 'timeout').length
  const skipped = nodes.filter((n) => n.status === 'skipped' || n.status === 'cancelled').length

  const isOk = outcome?.kind === 'done' && failed === 0
  const isPartial = outcome?.kind === 'stopped_on_error' || (outcome?.kind === 'done' && failed > 0)

  let label: string
  if (!outcome) {
    label = t('ssh.exec.settledCancelled')
  } else if (outcome.kind === 'done') {
    label =
      failed === 0
        ? t('ssh.exec.settledOk', { count: succeeded })
        : t('ssh.exec.settledPartial', { succeeded, failed })
  } else if (outcome.kind === 'stopped_on_error') {
    label = t('ssh.exec.settledCircuitBroken', { succeeded, failed, skipped })
  } else if (outcome.kind === 'canary_stopped') {
    label = t('ssh.exec.settledAbortedCanary')
  } else if (outcome.kind === 'denied') {
    label = t('ssh.exec.settledDenied')
  } else if (outcome.kind === 'expired') {
    label = t('ssh.exec.settledTimeout')
  } else {
    label = t('ssh.exec.settledCancelled')
  }

  const hasCommand = hasCommandText(entry.command)
  const canExpand = canExpandSshExecSettled(entry.command, nodes.length)
  const commandPreview = singleLineCommandPreview(entry.command)

  const rowContent = (
    <>
      <HugeiconsIcon
        icon={isOk ? CheckmarkCircle02Icon : isPartial ? Alert02Icon : CancelCircleIcon}
        size={14}
        strokeWidth={1.9}
        className={cn(
          'shrink-0',
          isOk ? 'text-(--success)' : isPartial ? 'text-(--danger)' : 'text-tertiary',
        )}
      />
      <span className="shrink-0">{label}</span>
      {commandPreview && (
        <span
          title={entry.command}
          className="min-w-0 truncate rounded bg-subtle px-1.5 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-foreground"
        >
          {commandPreview}
        </span>
      )}
      {canExpand && (
        <HugeiconsIcon
          icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
          size={12}
          strokeWidth={1.8}
          className="ml-auto shrink-0 text-tertiary"
        />
      )}
    </>
  )

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      {canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center gap-1.5 rounded-md py-1 text-left text-hint text-secondary outline-none hover:text-foreground focus-visible:focus-ring"
        >
          {rowContent}
        </button>
      ) : (
        <div className="flex w-full items-center gap-1.5 py-1 text-left text-hint text-secondary">
          {rowContent}
        </div>
      )}

      {expanded && canExpand && (
        <div className="mt-1.5 mb-2 flex flex-col gap-1.5 pl-5">
          {hasCommand && <CommandBlock command={entry.command} />}
          {nodes.map((item) => (
            <NodeResultRow key={item.serverId} entry={entry} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}

/** What an SSH command ran and what each server answered, inside its call's row. */
export function SshExecDetails({ entry }: { entry: Entry }) {
  const nodes = entry.outcome && 'nodes' in entry.outcome ? entry.outcome.nodes : []
  return (
    <div className="flex flex-col gap-1.5">
      {hasCommandText(entry.command) && <CommandBlock command={entry.command} />}
      {nodes.map((item) => (
        <NodeResultRow key={item.serverId} entry={entry} item={item} />
      ))}
    </div>
  )
}

function NodeResultRow({ entry, item }: { entry: Entry; item: SshExecNodeOutcome }) {
  const { t } = useTranslation('session')
  const ok = item.status === 'ok'
  const skipped = item.status === 'skipped' || item.status === 'cancelled'
  const target = entry.targets.find(({ id }) => id === item.serverId)
  const preview = [item.stdout, item.stderr, item.error].filter(Boolean).join('\n').trim()
  return (
    <div className="rounded-xl border border-border-subtle bg-surface px-3 py-2 text-[calc(12px*var(--ui-scale))]">
      <div className="flex flex-wrap items-center gap-2">
        {target ? (
          <SshTargetLabel target={target} />
        ) : (
          <span className="font-mono font-semibold text-foreground">{item.alias}</span>
        )}
        <span
          className={cn(
            'rounded px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium',
            ok
              ? 'bg-(--success-tint) text-(--success)'
              : skipped
                ? 'bg-subtle text-tertiary'
                : 'bg-(--danger-tint) text-(--danger)',
          )}
        >
          {ok
            ? t('ssh.nodeStatus.ok', { code: item.exitCode ?? 0 })
            : skipped
              ? t('ssh.nodeStatus.skipped')
              : t('ssh.nodeStatus.failed', { code: item.exitCode ?? 'err' })}
        </span>
        <span className="ml-auto font-mono text-[calc(11px*var(--ui-scale))] text-tertiary tabular-nums">
          {item.durationMs} ms
        </span>
      </div>
      {preview && (
        <pre
          data-selectable=""
          className="mt-1.5 max-h-28 overflow-y-auto rounded-lg bg-(--bg-code-block) p-2 font-mono text-[calc(11px*var(--ui-scale))] whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-secondary"
        >
          {preview}
        </pre>
      )}
    </div>
  )
}
