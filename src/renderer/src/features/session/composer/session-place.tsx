import { Shield01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { TFunction } from 'i18next'
import {
  botAccessOfLevel,
  botChatCeiling,
  botChatLevel,
  botChatOfSession,
  botLevelOfAccess,
  isBotPlaceGrant,
  type BotAccess,
  type BotGrant,
  type BotGrantLevel,
  type BotHostTarget,
} from '@shared/bots'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { basename } from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { openBotManage } from '@renderer/stores/view'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { findProjectForSession, projectFolders, useProjectsStore } from '@renderer/stores/projects'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolveHostLabel } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { WORKTREE_ICON } from '../worktree/worktree-icon'
import { WorktreeHint } from '../worktree/worktree-tag'
import { HostChip } from './host-chip'

/**
 * Where the session runs, on the tray before its branch: the host and the project, shown and not
 * chosen, since both are fixed once the session starts. The project's path is in its tooltip; a
 * session in a worktree marks the project with the worktree's mark, its folder in the tooltip too.
 */
export function SessionPlace({
  sessionId,
  projectPath,
}: {
  sessionId: string
  projectPath: string
}) {
  const { t } = useTranslation(['composer', 'bots'])
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const scratch = useSessionsStore((s) => s.byId[sessionId]?.scratch ?? false)
  const worktree = useSessionsStore((s) => s.byId[sessionId]?.worktree)
  const projectOwner = useSessionsStore((s) => s.byId[sessionId]?.projectOwner)
  const project = useProjectsStore((s) =>
    findProjectForSession(s.projects, { projectPath, projectOwner }),
  )
  const path = hostPath(projectPath)
  const folderLabel = basename(path)
  const showFolder =
    !scratch && !!project && (projectFolders(project).length > 1 || project.path !== projectPath)
  const label =
    origin === 'bot_main'
      ? t('bots:workbench.space')
      : scratch
        ? t('place.noProject')
        : project
          ? showFolder && folderLabel !== project.name
            ? `${project.name} · ${folderLabel}`
            : project.name
          : folderLabel

  return (
    <>
      <HostChip hostId={hostOfPath(projectPath)} />
      <Tooltip>
        <TooltipTrigger
          render={<span className="ui-as-tray-link kettu-tray-link--project" data-static="" />}
        >
          {worktree ? (
            <Glyph icon={WORKTREE_ICON} size={13} />
          ) : scratch ? (
            <Glyph icon={NO_PROJECT_ICON} size={14} />
          ) : (
            <ProjectMark
              icon={project?.icon}
              open
              repo={isProjectRepository(project)}
              folderSize={17}
            />
          )}
          <span className="kettu-tray-link__text">{label}</span>
        </TooltipTrigger>
        <TooltipContent>
          {worktree ? (
            <span className="flex flex-col gap-1.5">
              <span className="break-all">{path}</span>
              <WorktreeHint worktree={worktree} />
            </span>
          ) : (
            path
          )}
        </TooltipContent>
      </Tooltip>
    </>
  )
}

/** A chat reads or writes; writing is full access, within the Bot's grants in a project. */
const CHAT_ACCESS: readonly BotAccess[] = ['read', 'write']

/** Grants the level note names before it folds the rest into a count. */
const NOTE_GRANTS = 3

/** The projects, folders and computers a Bot is granted, each with its level, for the level note. */
function grantLevels(
  grants: readonly BotGrant[],
  targets: readonly BotHostTarget[],
  resolveHostName: (hostId: string | null | undefined, fallback?: string | null) => string,
  t: TFunction<'bots'>,
): string | null {
  const places = grants.filter(isBotPlaceGrant)
  if (places.length === 0) return null
  const items = places.slice(0, NOTE_GRANTS).map((grant) => {
    const targetName = targets.find((target) => target.hostId === grant.hostId)?.name
    const host = resolveHostName(grant.hostId, targetName ?? grant.hostName ?? t('thisComputer'))
    const name =
      grant.kind === 'computer'
        ? host
        : (grant.name ?? grant.path.split(/[\\/]/).filter(Boolean).pop() ?? grant.path)
    return t('chats.levelNoteItem', {
      name,
      level: t(`grants.access.${botAccessOfLevel(grant.level)}`),
    })
  })
  const more = places.length - items.length
  if (more > 0) items.push(t('chats.levelNoteMore', { count: more }))
  return items.join(t('chats.levelNoteSep'))
}

/**
 * The level one of a Bot's chats runs at in its own folder, on the tray after the folder, with a
 * menu to change it up to full access. In a project it never goes beyond the Bot's grants.
 */
export function BotChatLevelMenu({
  botId,
  chatId,
  level,
  ceiling = 'full',
  disabled = false,
}: {
  botId: string
  chatId: string
  level: BotGrantLevel
  /** The highest level the chat may take: a group's entry cap. */
  ceiling?: BotGrantLevel
  disabled?: boolean
}) {
  const { t } = useTranslation('bots')
  const setChatLevel = useBotsStore((s) => s.setChatLevel)
  const grants = useBotsStore(
    useShallow((s) => {
      const list = s.byId[botId]?.grants
      return Array.isArray(list) ? list : []
    }),
  )
  const botHome = useBotsStore((s) => s.homes[botId] ?? null) ?? botHost(botId)
  const resolveHostName = useResolveHostLabel(botHome)
  // Targets name the Bot's computers only when they were read from its home computer.
  const targets = useBotsStore(
    useShallow((s) => (s.targetsHome === (s.homes[botId] ?? null) ? s.targets : [])),
  )
  const granted = grantLevels(grants, targets, resolveHostName, t)
  const access = botAccessOfLevel(level)
  const pick = (next: BotAccess) => {
    if (next === access) return
    void setChatLevel(botId, chatId, botLevelOfAccess(next)).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            className="ui-as-tray-link kettu-tray-link--level"
            aria-label={t('chats.levelTitle')}
          />
        }
      >
        <Glyph icon={Shield01Icon} size={13} />
        <span className="kettu-tray-link__text">{t(`grants.access.${access}`)}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-80">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('chats.levelTitle')}</DropdownMenuLabel>
          {CHAT_ACCESS.map((item) => (
            <DropdownMenuItem
              key={item}
              disabled={item === 'write' && botAccessOfLevel(ceiling) === 'read'}
              onClick={() => pick(item)}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-primary">{t(`grants.access.${item}`)}</span>
                <span className="text-[calc(11.5px*var(--ui-scale))] text-tertiary">
                  {t(`chats.accessHints.${item}`)}
                </span>
              </div>
              {item === access && (
                <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-primary" />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <p className="px-2 pt-1 pb-1.5 text-[calc(11.5px*var(--ui-scale))] leading-4 text-tertiary">
          {granted ? t('chats.levelNoteGrants', { list: granted }) : t('chats.levelNote')}{' '}
          <button
            type="button"
            className="text-secondary underline decoration-(--border-strong) underline-offset-2"
            onClick={() => openBotManage(botId, 'projects')}
          >
            {t('chats.levelNoteLink')}
          </button>
          {t('chats.levelNoteEnd')}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The level menu of the Bot chat whose session is `sessionId`, as its record says. */
export function BotSessionLevelMenu({ sessionId }: { sessionId: string }) {
  const botId = useSessionsStore((s) => s.byId[sessionId]?.bot?.botId)
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const chat = bot ? botChatOfSession(bot, sessionId) : null
  if (!bot || !chat) return null
  return (
    <BotChatLevelMenu
      botId={bot.id}
      chatId={chat.id}
      level={botChatLevel(bot, chat)}
      ceiling={botChatCeiling(bot, chat)}
    />
  )
}
