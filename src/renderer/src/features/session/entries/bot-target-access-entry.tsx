// Just-In-Time target computer & project authorization card for Kettu Bots (bot_target_access).
// Shows registered projects on the target computer locally for the user to pick without leaking
// any unassigned project information to the Bot prior to explicit approval.

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  LaptopIcon,
  LockIcon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { grantLevelRank } from '@shared/bot-grants'
import {
  BOT_GRANT_LEVELS,
  normalizeBotProjectPath,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotTargetAccessDecision,
} from '@shared/bots'
import type { BotTargetAccessEntry as Entry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { emitAppEvent } from '@renderer/app/events'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useAnswering } from './use-answering'

const LEVEL_LABELS = {
  read: 'bots:targetAccess.levelRead',
  write: 'bots:targetAccess.levelWrite',
  commands: 'bots:targetAccess.levelCommands',
  full: 'bots:targetAccess.levelFull',
} as const satisfies Record<BotGrantLevel, string>

export const BotTargetAccessEntry = memo(function BotTargetAccessEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const entry = useEntry(sessionId, entryId, 'bot_target_access')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return entry.outcome === null ? (
    <BotTargetAccessCard sessionId={sessionId} entry={entry} className={animation} />
  ) : (
    <BotTargetAccessLine entry={entry} className={animation} />
  )
})

function BotTargetAccessCard({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation(['bots', 'session'])
  const { answering, error, away, send } = useAnswering(sessionId)
  const card = useRef<HTMLDivElement>(null)

  const [projectMode, setProjectMode] = useState<BotHostProjectMode>('selected_projects')
  // The user may lower the level the Bot asked for, never raise it.
  const askedLevel: BotGrantLevel = entry.level ?? 'read'
  const levels = BOT_GRANT_LEVELS.filter(
    (level) => grantLevelRank(level) <= grantLevelRank(askedLevel),
  )
  const [level, setLevel] = useState<BotGrantLevel>(askedLevel)
  const [selectedPaths, setSelectedPaths] = useState<string[]>(() => {
    if (!entry.requestedProjectPath) return []
    const wantKey = normalizeBotProjectPath(entry.requestedProjectPath, entry.platform)
    const matched = entry.availableProjects.find(
      (proj) => normalizeBotProjectPath(proj.path, entry.platform) === wantKey,
    )
    return matched ? [matched.path] : []
  })

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const existingKeys = useMemo(
    () => new Set(entry.existingProjects.map((p) => normalizeBotProjectPath(p, entry.platform))),
    [entry.existingProjects, entry.platform],
  )
  const requestedKey = useMemo(
    () =>
      entry.requestedProjectPath
        ? normalizeBotProjectPath(entry.requestedProjectPath, entry.platform)
        : null,
    [entry.requestedProjectPath, entry.platform],
  )
  const selectedKeys = useMemo(
    () => new Set(selectedPaths.map((p) => normalizeBotProjectPath(p, entry.platform))),
    [selectedPaths, entry.platform],
  )

  const toggleProject = (projPath: string) => {
    const key = normalizeBotProjectPath(projPath, entry.platform)
    setSelectedPaths((prev) =>
      prev.some((p) => normalizeBotProjectPath(p, entry.platform) === key)
        ? prev.filter((p) => normalizeBotProjectPath(p, entry.platform) !== key)
        : [...prev, projPath],
    )
  }

  const busy = answering !== null || away
  const allowDisabled = busy || (projectMode === 'selected_projects' && selectedPaths.length === 0)

  const submit = async (decision: BotTargetAccessDecision) => {
    if (busy) return
    if (decision !== 'decline' && allowDisabled) return
    const focused = !!card.current?.contains(document.activeElement)
    const sent = await send(decision, () =>
      host('sessions.answerBotTargetAccess', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(decision === 'decline'
          ? {}
          : {
              projectMode,
              projectPaths: projectMode === 'selected_projects' ? selectedPaths : [],
              level,
            }),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const title = entry.alreadyAuthorizedHost
    ? t('bots:targetAccess.titleAddProject')
    : t('bots:targetAccess.title')
  const subtitle = entry.alreadyAuthorizedHost
    ? t('bots:targetAccess.subtitleAddProject', {
        bot: entry.botName,
        host: entry.hostName,
      })
    : t('bots:targetAccess.subtitle', {
        bot: entry.botName,
        host: entry.hostName,
      })

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <div
        role="dialog"
        aria-label={title}
        className="rounded-xl border border-(--border-default) bg-(--bg-surface) shadow-(--elevation-card)"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-(--border-subtle) px-4 py-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-(--bg-subtle) text-secondary">
              {entry.hostId === null ? (
                <Icon icon={entry.platform === 'darwin' ? LaptopIcon : ComputerIcon} size={15} />
              ) : (
                <HostIcon platform={entry.platform} className="size-3.5" />
              )}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-semibold text-primary">{title}</span>
                <span className="rounded-md bg-(--bg-subtle) px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                  {entry.hostName}
                </span>
                <span
                  className={cn(
                    'rounded-md px-1.5 py-0.5 text-[10.5px] font-medium',
                    entry.online
                      ? 'bg-(--success-tint) text-(--success)'
                      : 'bg-(--bg-subtle) text-tertiary',
                  )}
                >
                  {entry.online ? t('bots:work.online') : t('bots:work.offline')}
                </span>
              </div>
              <p className="mt-0.5 text-[12px] text-secondary">{subtitle}</p>
            </div>
          </div>
          <span className="shrink-0 rounded-md bg-(--warning-tint) px-2 py-0.5 text-[11px] font-medium text-(--warning)">
            {t('session:status.needsApproval')}
          </span>
        </div>

        {/* Body: reason, zero-leakage hint, scope picker, project checklist */}
        <div className="flex flex-col gap-3 px-4 py-3">
          {entry.reason && (
            <div className="rounded-lg bg-(--bg-subtle) px-3 py-2 text-[12px] leading-relaxed text-secondary">
              <span className="mr-1.5 font-medium text-primary">
                {t('bots:targetAccess.reasonLabel')}:
              </span>
              <span>{entry.reason}</span>
            </div>
          )}

          {!entry.alreadyAuthorizedHost && (
            <div className="flex items-start gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-subtle)/60 px-3 py-2 text-[11.5px] leading-snug text-tertiary">
              <span className="mt-0.5 inline-flex shrink-0 text-secondary">
                <Icon icon={LockIcon} size={13} />
              </span>
              <span>{t('bots:targetAccess.privacyNote', { bot: entry.botName })}</span>
            </div>
          )}

          {/* Scope selector */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium text-secondary">
              {t('bots:targetAccess.scopeLabel')}
            </span>
            <div
              role="radiogroup"
              aria-label={t('bots:targetAccess.scopeLabel')}
              className="grid grid-cols-2 gap-1.5 rounded-lg bg-(--bg-subtle) p-1"
            >
              {(
                [
                  ['selected_projects', t('bots:targetAccess.scopeSelected')],
                  ['all_projects', t('bots:targetAccess.scopeAll')],
                ] as const
              ).map(([mode, label]) => {
                const active = projectMode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={busy}
                    onClick={() => setProjectMode(mode)}
                    className={cn(
                      'rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors',
                      active
                        ? 'bg-(--bg-surface) text-primary shadow-(--elevation-control)'
                        : 'text-tertiary hover:text-primary',
                    )}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {levels.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-medium text-secondary">
                {t('bots:targetAccess.levelLabel')}
              </span>
              <div
                role="radiogroup"
                aria-label={t('bots:targetAccess.levelLabel')}
                className="flex flex-wrap gap-1.5 rounded-lg bg-(--bg-subtle) p-1"
              >
                {levels.map((option) => {
                  const active = level === option
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={busy}
                      onClick={() => setLevel(option)}
                      className={cn(
                        'flex-1 rounded-md px-2.5 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors',
                        active
                          ? 'bg-(--bg-surface) text-primary shadow-(--elevation-control)'
                          : 'text-tertiary hover:text-primary',
                      )}
                    >
                      {t(LEVEL_LABELS[option])}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {projectMode === 'all_projects' ? (
            <p className="text-[12px] text-secondary">
              {t('bots:targetAccess.scopeAllHint', {
                count: entry.availableProjects.length,
                host: entry.hostName,
              })}
            </p>
          ) : entry.availableProjects.length === 0 ? (
            <p className="rounded-lg bg-(--bg-subtle) px-3 py-2.5 text-[12px] text-tertiary">
              {t('bots:targetAccess.noAvailableProjects')}
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <div className="max-h-44 overflow-y-auto rounded-lg border border-(--border-subtle) p-1">
                {entry.availableProjects.map((proj) => {
                  const key = normalizeBotProjectPath(proj.path, entry.platform)
                  const isExisting = existingKeys.has(key)
                  const isRequested = requestedKey === key
                  const checked = selectedKeys.has(key)
                  return (
                    <label
                      key={proj.path}
                      className={cn(
                        'flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-(--bg-hover)',
                        busy && 'pointer-events-none opacity-65',
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={busy}
                        onCheckedChange={() => toggleProject(proj.path)}
                        className="mt-0.5"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-primary">
                            {proj.name}
                          </span>
                          {isRequested && (
                            <span className="shrink-0 rounded bg-(--control-on-tint) px-1.5 py-0.5 text-[10px] font-medium text-(--control-on)">
                              {t('bots:targetAccess.requestedTag')}
                            </span>
                          )}
                          {isExisting && (
                            <span className="shrink-0 rounded bg-(--bg-subtle) px-1.5 py-0.5 text-[10px] font-medium text-tertiary">
                              {t('bots:targetAccess.alreadyAuthorizedTag')}
                            </span>
                          )}
                        </div>
                        <div
                          title={proj.path}
                          className="truncate font-mono text-[11px] text-tertiary"
                        >
                          {proj.path}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
              {selectedPaths.length === 0 && (
                <p className="text-[11.5px] text-(--warning)">
                  {t('bots:targetAccess.selectProjectHint')}
                </p>
              )}
            </div>
          )}

          {error && <p className="text-caption text-danger">{error}</p>}
        </div>

        {/* Footer actions: Decline | Allow once | Allow permanently */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-(--border-subtle) px-4 py-2.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void submit('decline')}
            className="ui-prc__btn--deny"
          >
            <Icon icon={Cancel01Icon} size={13} />
            {t('bots:targetAccess.decline')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={allowDisabled}
            onClick={() => void submit('allow_once')}
          >
            <Icon icon={Tick02Icon} size={13} />
            {t('bots:targetAccess.allowOnce')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={allowDisabled}
            data-answer-enter=""
            onClick={() => void submit('allow_permanent')}
          >
            <Icon icon={TickDouble02Icon} size={13} />
            {t('bots:targetAccess.allowPermanent')}
          </Button>
        </div>
      </div>
    </div>
  )
}

function BotTargetAccessLine({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('bots')
  const outcome = entry.outcome!
  const allowed = outcome.decision === 'allow_once' || outcome.decision === 'allow_permanent'

  const text =
    outcome.decision === 'allow_permanent'
      ? outcome.projectMode === 'all_projects'
        ? t('targetAccess.donePermanentAll', { host: entry.hostName })
        : t('targetAccess.donePermanentSelected', {
            host: entry.hostName,
            count: outcome.projectPaths.length,
          })
      : outcome.decision === 'allow_once'
        ? outcome.projectMode === 'all_projects'
          ? t('targetAccess.doneOnceAll', { host: entry.hostName })
          : t('targetAccess.doneOnceSelected', {
              host: entry.hostName,
              count: outcome.projectPaths.length,
            })
        : outcome.decision === 'decline'
          ? t('targetAccess.notDoneDeclined', { host: entry.hostName })
          : outcome.decision === 'expired'
            ? t('targetAccess.notDoneExpired', { host: entry.hostName })
            : t('targetAccess.notDoneEnded', { host: entry.hostName })

  return (
    <div
      data-entry-id={entry.id}
      className={cn(
        'flex items-center gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-subtle)/50 px-3 py-1.5 text-small text-secondary',
        className,
      )}
    >
      <span className={allowed ? 'inline-flex text-(--success)' : 'inline-flex text-tertiary'}>
        <Icon icon={allowed ? CheckmarkCircle02Icon : CancelCircleIcon} size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
    </div>
  )
}
