// The card a Bot sends when it needs a project or computer it has no grant for: Deny, Just this
// once, or Add to grants at the level asked or lower. A computer's projects are listed here for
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
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { botTargetAccessMigrationLevel, grantLevelRank } from '@shared/bot-grants'
import {
  BOT_GRANT_LEVELS,
  normalizeBotProjectPath,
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
import { useEntry, useEntryAnimation } from '../use-thread'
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

  // The user may lower the level the Bot asked for, never raise it.
  const askedLevel: BotGrantLevel = entry.level ?? 'read'
  const levels = BOT_GRANT_LEVELS.filter(
    (level) => grantLevelRank(level) <= grantLevelRank(askedLevel),
  )
  const [level, setLevel] = useState<BotGrantLevel>(askedLevel)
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
  const [selectedPaths, setSelectedPaths] = useState<string[]>([])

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
  const existingFolderLevel = entry.existingFolderGrantLevel
  const isFolderMigration =
    !registerOnly &&
    !entry.requestedFolder &&
    requested !== null &&
    existingFolderLevel !== undefined
  const migration = botTargetAccessMigrationLevel(level, existingFolderLevel)
  const canPromoteProject =
    entry.requestedFolder === true && entry.hostId === null && requested !== null

  const submit = async (decision: BotTargetAccessDecision, registerProject = false) => {
    if (busy) return
    const projectMode: BotHostProjectMode =
      !requested && whole ? 'all_projects' : 'selected_projects'
    const projectPaths = requested ? [requested.path] : whole ? [] : selectedPaths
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
              level,
              ...(registerProject ? { registerProject: true } : {}),
            }),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const place = requested ? `${requested.name} · ${hostName}` : hostName
  const levelWord = t(`bots:grants.levels.${level}`)
  const effectiveLevelWord = t(
    `bots:grants.levels.${isFolderMigration ? migration.targetLevel : level}`,
  )
  const action = registerOnly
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
          target={levels.length > 1 ? place : `${place} · ${effectiveLevelWord}`}
          toolIcon={
            <Icon
              icon={
                registerOnly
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
            if (registerOnly) {
              void submit('allow_permanent', true)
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
            registerOnly ? undefined : isFolderMigration ? (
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
                    onClick={() => void submit('allow_permanent', true)}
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
            risk: () => t('bots:targetAccess.needsGrant'),
            allow: () =>
              registerOnly ? (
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
          {(levels.length > 1 || !requested || isFolderMigration) && (
            <div className="ks-bot-access__body">
              {isFolderMigration && existingFolderLevel && (
                <p className="ks-bot-access__note">
                  {migration.raisesLevel
                    ? t('bots:targetAccess.migrateFolderUpgradeNote', {
                        existingLevel: t(`bots:grants.levels.${existingFolderLevel}`),
                        targetLevel: effectiveLevelWord,
                      })
                    : t('bots:targetAccess.migrateFolderSameLevelNote', {
                        existingLevel: t(`bots:grants.levels.${existingFolderLevel}`),
                      })}
                </p>
              )}
              {!requested && (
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
              {levels.length > 1 && (
                <div className="ks-bot-access__level">
                  <span>{t('bots:targetAccess.levelOf')}</span>
                  <Dropdown
                    align="start"
                    items={levels.map((option) => ({
                      label: t(`bots:grants.levels.${option}`),
                      checked: option === level,
                      onSelect: () => setLevel(option),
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
              {hint && <p className="ks-bot-access__hint">{t('bots:targetAccess.pickHint')}</p>}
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
    const level = t(`grants.levels.${displayLevel}`)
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
                ? outcome.promotedProject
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

  const text =
    outcome.decision === 'decline'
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
