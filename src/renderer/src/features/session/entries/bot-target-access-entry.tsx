// The card a Bot sends when it needs a project or computer it has no grant for: Deny, Just this
// once, or Add to grants as read or write, never more than it asked. A computer's projects are listed here for
// the user only; the Bot sees none of them before the answer.

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CodeFolderIcon,
  ComputerIcon,
  Folder01Icon,
  FolderAddIcon,
  FolderRemoveIcon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { botTargetAccessMigrationLevel } from '@shared/bot-grants'
import {
  botAccessOfLevel,
  botLevelOfAccess,
  normalizeBotProjectPath,
  type BotAccess,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotTargetAccessDecision,
} from '@shared/bots'
import type { BotTargetAccessEntry as Entry } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { emitAppEvent } from '@renderer/app/events'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { botHost, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { BotGrantEffects } from '@renderer/features/permissions/bot-grant-effects'
import { useEntry, useEntryAnimation } from '../use-thread'
import { BotHandoffAskCard, BotHandoffAskLine } from './bot-handoff-ask'
import { revealWaiting } from './helpers'
import { useAnswering } from './use-answering'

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
  if (entry.handoff) {
    return entry.outcome === null ? (
      <BotHandoffAskCard
        sessionId={sessionId}
        entry={entry}
        handoff={entry.handoff}
        className={animation}
      />
    ) : (
      <BotHandoffAskLine entry={entry} handoff={entry.handoff} className={animation} />
    )
  }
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
  const bot = useBotsStore((s) => s.byId[entry.botId])
  const botHome = useBotsStore((s) => s.homes[entry.botId] ?? null) ?? botHost(entry.botId)
  const hostName = useResolvedHostLabel(entry.hostId, entry.hostName, botHome)
  const card = useRef<HTMLDivElement>(null)
  const [hint, setHint] = useState(false)

  // The user may lower what the Bot asked for, never raise it: write can become read.
  const askedLevel: BotGrantLevel = entry.level ?? 'read'
  const levels: BotAccess[] =
    botAccessOfLevel(askedLevel) === 'write' ? ['read', 'write'] : ['read']
  const [access, setAccess] = useState<BotAccess>(botAccessOfLevel(askedLevel))
  const level = botLevelOfAccess(access)
  const requested = useMemo(() => {
    if (!entry.requestedProjectPath) return null
    if (entry.requestedFolder) {
      return {
        path: entry.requestedProjectPath,
        name: entry.requestedProjectName ?? entry.requestedProjectPath,
      }
    }
    const wantKey = normalizeBotProjectPath(entry.requestedProjectPath, entry.platform)
    return (
      entry.availableProjects.find(
        (proj) => normalizeBotProjectPath(proj.path, entry.platform) === wantKey,
      ) ?? null
    )
  }, [
    entry.requestedProjectPath,
    entry.requestedProjectName,
    entry.requestedFolder,
    entry.availableProjects,
    entry.platform,
  ])
  // Without a named project, the user picks the whole computer or some of its projects.
  const [whole, setWhole] = useState(false)
  const [selectedPaths, setSelectedPaths] = useState<string[]>(() =>
    entry.unregisterProjectOnly ? entry.availableProjects.map((proj) => proj.path) : [],
  )

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const existingKeys = useMemo(
    () => new Set(entry.existingProjects.map((p) => normalizeBotProjectPath(p, entry.platform))),
    [entry.existingProjects, entry.platform],
  )
  const selectedKeys = useMemo(
    () => new Set(selectedPaths.map((p) => normalizeBotProjectPath(p, entry.platform))),
    [selectedPaths, entry.platform],
  )

  const toggleProject = (projPath: string) => {
    setHint(false)
    const key = normalizeBotProjectPath(projPath, entry.platform)
    setSelectedPaths((prev) =>
      prev.some((p) => normalizeBotProjectPath(p, entry.platform) === key)
        ? prev.filter((p) => normalizeBotProjectPath(p, entry.platform) !== key)
        : [...prev, projPath],
    )
  }

  const busy = answering !== null || away
  const registerOnly = entry.registerProjectOnly === true
  const unregisterOnly = entry.unregisterProjectOnly === true
  const existingFolderLevel = entry.existingFolderGrantLevel
  const isFolderMigration =
    !registerOnly &&
    !unregisterOnly &&
    !entry.requestedFolder &&
    requested !== null &&
    existingFolderLevel !== undefined
  const migration = botTargetAccessMigrationLevel(level, existingFolderLevel)
  const canPromoteProject =
    entry.requestedFolder === true && entry.hostId === null && requested !== null

  const submit = async (
    decision: BotTargetAccessDecision,
    options?: { registerProject?: boolean; unregisterProject?: boolean },
  ) => {
    if (busy) return
    const registerProject = options?.registerProject === true
    const unregisterProject = options?.unregisterProject === true
    const projectMode: BotHostProjectMode =
      !unregisterOnly && !requested && whole ? 'all_projects' : 'selected_projects'
    const projectPaths = unregisterOnly
      ? requested
        ? [requested.path]
        : selectedPaths
      : requested
        ? [requested.path]
        : whole
          ? []
          : selectedPaths
    if (decision !== 'decline' && projectMode === 'selected_projects' && !projectPaths.length) {
      setHint(true)
      return
    }
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('sessions.answerBotTargetAccess', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(decision === 'decline'
          ? {}
          : {
              projectMode,
              projectPaths,
              ...(unregisterProject ? { unregisterProject: true } : { level }),
              ...(registerProject ? { registerProject: true } : {}),
            }),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const place = requested ? `${requested.name} · ${hostName}` : hostName
  const levelWord = t(`bots:grants.access.${access}`)
  const effectiveLevelWord = t(
    `bots:grants.access.${botAccessOfLevel(isFolderMigration ? migration.targetLevel : level)}`,
  )
  const targetLabel = unregisterOnly
    ? requested
      ? place
      : `${t('bots:targetAccess.unregisterCount', {
          selected: selectedPaths.length,
          total: entry.availableProjects.length,
        })} · ${hostName}`
    : levels.length > 1
      ? place
      : `${place} · ${effectiveLevelWord}`
  const action = unregisterOnly
    ? entry.availableProjects.length > 1
      ? t('bots:targetAccess.wantsUnregisterProjects', { count: entry.availableProjects.length })
      : t('bots:targetAccess.wantsUnregisterProject')
    : registerOnly
      ? t('bots:targetAccess.wantsRegisterProject')
      : isFolderMigration
        ? t('bots:targetAccess.wantsMigrateProject')
        : !requested
          ? t('bots:targetAccess.wantsHost')
          : entry.requestedFolder
            ? askedLevel === 'read'
              ? t('bots:targetAccess.wantsReadFolder')
              : t('bots:targetAccess.wantsWriteFolder')
            : askedLevel === 'read'
              ? t('bots:targetAccess.wantsRead')
              : t('bots:targetAccess.wantsWrite')

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className="ks-permission ks-bot-access"
          agent={{
            name: entry.botName,
            avatar: bot ? (
              <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={20} />
            ) : undefined,
          }}
          action={action}
          target={targetLabel}
          toolIcon={
            <Icon
              icon={
                unregisterOnly
                  ? FolderRemoveIcon
                  : registerOnly
                    ? FolderAddIcon
                    : requested
                      ? entry.requestedFolder
                        ? Folder01Icon
                        : CodeFolderIcon
                      : ComputerIcon
              }
              size={12}
            />
          }
          risk="risky"
          reason={entry.reason || undefined}
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (!next) return
            if (!next.allow) {
              void submit('decline')
              return
            }
            if (unregisterOnly) {
              void submit('allow_permanent', { unregisterProject: true })
              return
            }
            if (registerOnly) {
              void submit('allow_permanent', { registerProject: true })
              return
            }
            if (isFolderMigration) {
              void submit('allow_permanent')
              return
            }
            void submit('allow_once')
          }}
          revocable={false}
          disabled={busy}
          trailingActions={
            registerOnly || unregisterOnly ? undefined : isFolderMigration ? (
              <button
                type="button"
                className="ui-prc__btn ks-permission__always"
                disabled={busy}
                onClick={() => void submit('allow_once')}
              >
                <Icon icon={Tick02Icon} size={14} />
                {t('bots:targetAccess.allowOnce')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="ui-prc__btn ks-permission__always"
                  disabled={busy}
                  onClick={() => void submit('allow_permanent')}
                >
                  <Icon icon={TickDouble02Icon} size={14} />
                  {canPromoteProject
                    ? t('bots:targetAccess.allowFolderPermanent')
                    : t('bots:targetAccess.allowPermanent')}
                </button>
                {canPromoteProject && (
                  <button
                    type="button"
                    className="ui-prc__btn ks-permission__always"
                    disabled={busy}
                    onClick={() => void submit('allow_permanent', { registerProject: true })}
                  >
                    <Icon icon={FolderAddIcon} size={14} />
                    {t('bots:targetAccess.addAsProjectAndAllow')}
                  </button>
                )}
              </>
            )
          }
          labels={{
            title: (name, what) => (
              <Trans
                t={t}
                i18nKey="session:permission.card.title"
                values={{ agent: name, action: what }}
                components={{ b: <b dir="auto" /> }}
              />
            ),
            risk: () =>
              unregisterOnly
                ? t('bots:targetAccess.needsConfirm')
                : t('bots:targetAccess.needsGrant'),
            allow: () =>
              unregisterOnly ? (
                <>
                  <Icon icon={FolderRemoveIcon} size={14} />
                  {t('bots:targetAccess.removeFromSidebar')}
                </>
              ) : registerOnly ? (
                <>
                  <Icon icon={FolderAddIcon} size={14} />
                  {t('bots:targetAccess.addAsProjectAndAllow')}
                </>
              ) : isFolderMigration ? (
                <>
                  <Icon icon={TickDouble02Icon} size={14} />
                  {t('bots:targetAccess.migrateToProject')}
                </>
              ) : (
                <>
                  <Icon icon={Tick02Icon} size={14} />
                  {t('bots:targetAccess.allowOnce')}
                </>
              ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {t('bots:targetAccess.decline')}
              </>
            ),
          }}
        >
          {(unregisterOnly ||
            levels.length > 1 ||
            !requested ||
            isFolderMigration ||
            (bot && !registerOnly)) && (
            <div className="ks-bot-access__body">
              {unregisterOnly && (
                <p className="ks-bot-access__note">{t('bots:targetAccess.unregisterSafeNote')}</p>
              )}
              {unregisterOnly && !requested && (
                <div className="ks-bot-access__picks">
                  {entry.availableProjects.map((proj) => {
                    const key = normalizeBotProjectPath(proj.path, entry.platform)
                    return (
                      <label key={proj.path} className="ks-bot-access__pick" title={proj.path}>
                        <Checkbox
                          checked={selectedKeys.has(key)}
                          disabled={busy}
                          onCheckedChange={() => toggleProject(proj.path)}
                        />
                        <Icon icon={Folder01Icon} size={14} />
                        <span>{proj.name}</span>
                        <small className="min-w-0 truncate">{proj.path}</small>
                      </label>
                    )
                  })}
                </div>
              )}
              {isFolderMigration && existingFolderLevel && (
                <p className="ks-bot-access__note">
                  {migration.raisesLevel
                    ? t('bots:targetAccess.migrateFolderUpgradeNote', {
                        existingLevel: t(
                          `bots:grants.access.${botAccessOfLevel(existingFolderLevel)}`,
                        ),
                        targetLevel: effectiveLevelWord,
                      })
                    : t('bots:targetAccess.migrateFolderSameLevelNote', {
                        existingLevel: t(
                          `bots:grants.access.${botAccessOfLevel(existingFolderLevel)}`,
                        ),
                      })}
                </p>
              )}
              {!unregisterOnly && !requested && (
                <div className="ks-bot-access__picks">
                  <label className="ks-bot-access__pick">
                    <Checkbox
                      checked={whole}
                      disabled={busy}
                      onCheckedChange={(checked) => {
                        setHint(false)
                        setWhole(checked === true)
                      }}
                    />
                    <Icon icon={ComputerIcon} size={14} />
                    <span>{t('bots:grants.wholeComputer')}</span>
                    <small>{t('bots:grants.wholeComputerHint')}</small>
                  </label>
                  {!whole &&
                    entry.availableProjects.map((proj) => {
                      const key = normalizeBotProjectPath(proj.path, entry.platform)
                      const granted = existingKeys.has(key)
                      return (
                        <label key={proj.path} className="ks-bot-access__pick" title={proj.path}>
                          <Checkbox
                            checked={granted || selectedKeys.has(key)}
                            disabled={busy || granted}
                            onCheckedChange={() => toggleProject(proj.path)}
                          />
                          <Icon icon={Folder01Icon} size={14} />
                          <span>{proj.name}</span>
                          {granted && <small>{t('bots:grants.added')}</small>}
                        </label>
                      )
                    })}
                </div>
              )}
              {!unregisterOnly && levels.length > 1 && (
                <div className="ks-bot-access__level">
                  <span>{t('bots:targetAccess.levelOf')}</span>
                  <Dropdown
                    align="start"
                    items={levels.map((option) => ({
                      label: t(`bots:grants.access.${option}`),
                      checked: option === access,
                      onSelect: () => setAccess(option),
                    }))}
                    trigger={({ open, toggle }) => (
                      <button
                        type="button"
                        className="ks-bot-access__levelbtn"
                        aria-haspopup="menu"
                        aria-expanded={open}
                        aria-label={t('bots:targetAccess.levelOf')}
                        disabled={busy}
                        onClick={toggle}
                      >
                        {levelWord}
                        <Icon icon={ArrowDown01Icon} size={12} />
                      </button>
                    )}
                  />
                </div>
              )}
              {bot && !registerOnly && !unregisterOnly && (
                <BotGrantEffects
                  home={botHome}
                  agentId={bot.agentId}
                  grants={[
                    {
                      hostId: entry.hostId,
                      level: isFolderMigration ? migration.targetLevel : level,
                    },
                  ]}
                  place="plain"
                />
              )}
              {hint && (
                <p className="ks-bot-access__hint">
                  {t(
                    unregisterOnly
                      ? 'bots:targetAccess.pickUnregisterHint'
                      : 'bots:targetAccess.pickHint',
                  )}
                </p>
              )}
            </div>
          )}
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

function BotTargetAccessLine({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('bots')
  const botHome = useBotsStore((s) => s.homes[entry.botId] ?? null) ?? botHost(entry.botId)
  const hostName = useResolvedHostLabel(entry.hostId, entry.hostName, botHome)
  const outcome = entry.outcome!

  if (outcome.decision === 'allow_once' || outcome.decision === 'allow_permanent') {
    const names =
      outcome.projectMode === 'all_projects'
        ? `${hostName} · ${t('targetAccess.wholeComputer')}`
        : outcome.projectPaths
            .map((path) => {
              const key = normalizeBotProjectPath(path, entry.platform)
              return (
                entry.availableProjects.find(
                  (proj) => normalizeBotProjectPath(proj.path, entry.platform) === key,
                )?.name ??
                (entry.requestedProjectPath === path ? entry.requestedProjectName : null) ??
                path.split(/[\\/]/).filter(Boolean).at(-1) ??
                path
              )
            })
            .join(', ')
    const rawLevel = outcome.level ?? entry.level ?? 'read'
    const displayLevel =
      outcome.decision === 'allow_permanent' && entry.existingFolderGrantLevel
        ? botTargetAccessMigrationLevel(rawLevel, entry.existingFolderGrantLevel).targetLevel
        : rawLevel
    const level = t(`grants.access.${botAccessOfLevel(displayLevel)}`)
    return (
      <div data-entry-id={entry.id} className={cn('ks-settings-line', className)}>
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className={cn(
            'size-3.5 shrink-0',
            outcome.decision === 'allow_permanent' && 'ks-settings-line__done',
          )}
        />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey={
              outcome.decision === 'allow_permanent'
                ? outcome.unregisteredProjects
                  ? 'targetAccess.unregisteredLine'
                  : outcome.promotedProject
                    ? 'targetAccess.promotedLine'
                    : entry.existingFolderGrantLevel
                      ? 'targetAccess.migratedLine'
                      : 'targetAccess.addedLine'
                : 'targetAccess.onceLine'
            }
            values={{ name: names, level }}
            components={{ b: <b /> }}
          />
        </span>
      </div>
    )
  }

  const text = entry.unregisterProjectOnly
    ? outcome.decision === 'decline'
      ? t('targetAccess.notDoneUnregisterDeclined', { host: hostName })
      : outcome.decision === 'expired'
        ? t('targetAccess.notDoneUnregisterExpired', { host: hostName })
        : t('targetAccess.notDoneUnregisterEnded', { host: hostName })
    : outcome.decision === 'decline'
      ? t('targetAccess.notDoneDeclined', { host: hostName })
      : outcome.decision === 'expired'
        ? t('targetAccess.notDoneExpired', { host: hostName })
        : t('targetAccess.notDoneEnded', { host: hostName })
  return (
    <div data-entry-id={entry.id} className={cn('ks-settings-line', className)}>
      <HugeiconsIcon
        icon={CancelCircleIcon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  )
}
