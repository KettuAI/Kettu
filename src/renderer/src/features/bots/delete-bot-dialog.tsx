// Deleting a Bot: what goes with it and what stays, with an export of what it knew first.

import { useEffect, useState, type ReactNode } from 'react'
import {
  BubbleChatIcon,
  Clock01Icon,
  Folder01Icon,
  Idea01Icon,
  Plug01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { Trans } from '@renderer/components/trans'
import { botChannelConnection, channelModeOf, type BotView } from '@shared/bots'
import { pluginText } from '@shared/plugins'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import {
  archivedHostKey,
  refreshArchivedStats,
  useArchivedStatsStore,
} from '@renderer/stores/archived-sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useBotChannels } from './bot-page-model'
import './bot-pages.css'

const SHOWN_PROJECTS = 2
const NO_STRINGS: readonly string[] = []

function Line({ icon, children }: { icon: IconSvgElement; children: ReactNode }) {
  return (
    <li>
      <Glyph icon={icon} size={14} />
      <span>{children}</span>
    </li>
  )
}

export function DeleteBotDialog({
  bot,
  open,
  onOpenChange,
  onDeleted,
}: {
  bot: BotView
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted: () => void
}) {
  const { t, i18n } = useTranslation('bots')
  const removeBot = useBotsStore((s) => s.remove)
  const exportBot = useBotsStore((s) => s.exportBot)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null)
  const archivedStats = useArchivedStatsStore((s) =>
    open ? (s.byHost[archivedHostKey(botHome)] ?? null) : null,
  )
  const activeChatCount = useSessionsStore((s) => {
    if (!open) return null
    let count = 0
    for (const session of Object.values(s.byId)) {
      if (
        session.bot?.botId === bot.id &&
        session.origin === 'bot_main' &&
        session.empty !== true &&
        (archivedStats === null || !sessionArchived(s.byId, session.id))
      ) {
        count++
      }
    }
    return count
  })
  // The work it ran in its own space goes with it; what it ran in projects stays there.
  const keptCount = useBotsStore((s) => {
    if (!open) return null
    const sessions = new Set<string>()
    for (const req of Object.values(s.requestsById)) {
      if (req.botId === bot.id && req.sessionId && !req.workspace) sessions.add(req.sessionId)
    }
    return sessions.size
  })
  const keptProjects = useBotsStore(
    useShallow((s) => {
      if (!open) return NO_STRINGS
      const projects: string[] = []
      for (const req of Object.values(s.requestsById)) {
        if (req.botId !== bot.id || !req.sessionId || req.workspace) continue
        if (req.projectName && !projects.includes(req.projectName)) projects.push(req.projectName)
      }
      return projects
    }),
  )
  const routineNames = useRoutinesStore(
    useShallow((s) => {
      if (!open) return NO_STRINGS
      const names: string[] = []
      for (const routine of Object.values(s.byId)) {
        if (routine.botId === bot.id) names.push(routine.name)
      }
      return names
    }),
  )
  const channels = useBotChannels(bot.id)
  const [spaceBytes, setSpaceBytes] = useState<number | null>(null)
  const [exportFirst, setExportFirst] = useState(true)
  const [busy, setBusy] = useState(false)
  const [lastShown, setLastShown] = useState<{
    chats: number
    keptCount: number
    keptProjects: readonly string[]
    routineNames: readonly string[]
  }>({ chats: 0, keptCount: 0, keptProjects: NO_STRINGS, routineNames: NO_STRINGS })

  const liveChats =
    activeChatCount === null
      ? null
      : activeChatCount + (archivedStats?.byBot[bot.id]?.mainChats ?? 0)
  if (
    open &&
    liveChats !== null &&
    keptCount !== null &&
    (lastShown.chats !== liveChats ||
      lastShown.keptCount !== keptCount ||
      lastShown.keptProjects !== keptProjects ||
      lastShown.routineNames !== routineNames)
  ) {
    setLastShown({ chats: liveChats, keptCount, keptProjects, routineNames })
  }

  useEffect(() => {
    if (!open) return
    let live = true
    void refreshArchivedStats(botHome)
    listWorkspace(bot.id)
      .then((list) => {
        if (live) setSpaceBytes(list.totalBytes)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [open, bot.id, botHome, listWorkspace])

  const chats = liveChats ?? lastShown.chats
  const kept = {
    count: keptCount ?? lastShown.keptCount,
    projects: open ? keptProjects : lastShown.keptProjects,
  }
  const shownRoutines = open ? routineNames : lastShown.routineNames

  const sep = t('delete.sep')
  const entries = [
    ...channels
      .filter(
        (c) =>
          bot.channels?.[c.channelKey]?.enabled ||
          (channelModeOf(c) === 'connections' && !!botChannelConnection(c, bot.id)),
      )
      .map((c) => pluginText(c.title, c.pluginTitle, i18n.language)),
    ...(bot.webhooks ?? []).map((w) => t('delete.webhook', { name: w.name })),
  ]
  const hasWebhooks = (bot.webhooks?.length ?? 0) > 0

  const projectList = (() => {
    const names = kept.projects.slice(0, SHOWN_PROJECTS)
    const more = kept.projects.length - names.length
    if (more > 0) names.push(t('delete.moreProjects', { count: more }))
    return new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(names)
  })()

  const bold = { b: <b /> }

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (exportFirst && !(await exportBot(bot.id))) return
      await removeBot(bot.id)
      onOpenChange(false)
      onDeleted()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return
        // Each time it opens, the export is offered again.
        if (!next) setExportFirst(true)
        onOpenChange(next)
      }}
    >
      <AlertDialogContent className="kbd data-[size=default]:sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('delete.title', { name: bot.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {bot.activeCount > 0
              ? t('delete.ledeActive', { count: bot.activeCount })
              : t('delete.lede')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="kbd__group">
          <div className="kbd__label">{t('delete.goes')}</div>
          <ul className="kbd__list">
            <Line icon={BubbleChatIcon}>
              <Trans t={t} i18nKey="delete.chats" count={chats} components={bold} />
            </Line>
            <Line icon={Idea01Icon}>
              {spaceBytes ? (
                <Trans
                  t={t}
                  i18nKey="delete.memorySize"
                  count={bot.memoryCount}
                  values={{ size: storageBytes(spaceBytes) }}
                  components={bold}
                />
              ) : (
                <Trans t={t} i18nKey="delete.memory" count={bot.memoryCount} components={bold} />
              )}
            </Line>
            {entries.length > 0 && (
              <Line icon={Plug01Icon}>
                <Trans
                  t={t}
                  i18nKey={hasWebhooks ? 'delete.entriesWebhook' : 'delete.entries'}
                  count={entries.length}
                  values={{ names: entries.join(sep) }}
                  components={bold}
                />
              </Line>
            )}
          </ul>
        </div>
        {(kept.count > 0 || shownRoutines.length > 0) && (
          <div className="kbd__group">
            <div className="kbd__label">{t('delete.stays')}</div>
            <ul className="kbd__list">
              {kept.count > 0 && (
                <Line icon={Folder01Icon}>
                  <Trans
                    t={t}
                    i18nKey={kept.projects.length > 0 ? 'delete.work' : 'delete.workNoProject'}
                    count={kept.count}
                    values={{ projects: projectList }}
                    components={bold}
                  />
                </Line>
              )}
              {shownRoutines.length > 0 && (
                <Line icon={Clock01Icon}>
                  {shownRoutines.length === 1 ? (
                    t('delete.routine', { name: shownRoutines[0] })
                  ) : (
                    <Trans
                      t={t}
                      i18nKey="delete.routines"
                      count={shownRoutines.length}
                      components={bold}
                    />
                  )}
                </Line>
              )}
            </ul>
          </div>
        )}
        <label className="kbd__export">
          <Checkbox
            checked={exportFirst}
            disabled={busy}
            onCheckedChange={(checked) => setExportFirst(checked === true)}
          />
          {t('delete.export')}
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('create.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(e) => {
              e.preventDefault()
              void confirm()
            }}
          >
            {exportFirst ? t('delete.confirmExport') : t('delete.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
