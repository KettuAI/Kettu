// Asks before archived sessions are deleted.

import { useEffect, useMemo, useState } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  createConfirmOnceGuard,
  resolveArchivedBotName,
  resolveDeleteArchivedDialogState,
} from '@shared/archived-actions'
import { canDeleteBotRequest, isBotWorkSession } from '@shared/bots'
import { deleteSession } from '@renderer/app/actions'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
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
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { offerWorktreeRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { errorMessage } from '@renderer/lib/host'
import { setBotRecord } from '@renderer/stores/bot-panel'
import { ensureBotRequest } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import type { ArchivedEntry } from './archived-model'
import { DialogLedger, DialogNote } from '@renderer/components/ui/dialog-parts'
import { attachArchivedBotsGlide } from './settings-glide'

/** Maximum rows shown inside the bulk delete list before it scrolls. */
const DELETE_LIST_CAP = 8

export function DeleteArchivedDialog({
  targets,
  skippedRunning,
  hostId,
  onOpenChange,
  onDeleted,
}: {
  targets: ArchivedEntry[] | null
  skippedRunning: number
  hostId: string | null
  onOpenChange: (open: boolean) => void
  onDeleted: (removedIds: string[]) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const botsById = useBotsStore((s) => s.byId)
  // Keep the last targets while the dialog animates out so its title and list do not flash empty.
  const [shown, setShown] = useState<ArchivedEntry[]>([])
  const [shownSkipped, setShownSkipped] = useState(0)
  if (targets !== null && (targets !== shown || skippedRunning !== shownSkipped)) {
    setShown(targets)
    setShownSkipped(skippedRunning)
  }
  const open = targets !== null
  const {
    first,
    several,
    subTotal,
    liveOwningBots,
    singleBotWork,
    singleBotName,
    description: dialogDescription,
  } = useMemo(() => resolveDeleteArchivedDialogState(shown, botsById), [shown, botsById])

  const description = (() => {
    switch (dialogDescription.kind) {
      case 'many':
        return t('archived.deleteManyBody')
      case 'manyBotWorkSingleBot':
        return t('archived.deleteManyBotWorkSingleBotBody', { bot: dialogDescription.bot })
      case 'manyBotWorkMixed':
        return t('archived.deleteManyBotWorkMixedBody', {
          count: dialogDescription.count,
          bots: dialogDescription.botNames.join(t('archived.botOwnerListSep')),
        })
      case 'oneBotWork':
        return t('archived.deleteOneBotWorkBody', { bot: dialogDescription.bot })
      case 'oneWithSubs':
        return t('archived.deleteOneBodyWithSubs', { count: dialogDescription.count })
      case 'one':
        return t('archived.deleteOneBody')
    }
  })()

  const openBotWorkRecord = (botId: string) => {
    onOpenChange(false)
    openBot(botId)
    setBotRecord(botId, true)
  }

  const [confirmGuard] = useState(() => createConfirmOnceGuard<ArchivedEntry[]>())
  useEffect(() => {
    if (targets === null) confirmGuard.reset()
  }, [targets, confirmGuard])

  const confirmDelete = async () => {
    if (!confirmGuard.claim(targets)) return
    const list = targets
    onOpenChange(false)
    if (list.length === 0) return
    await offerWorktreeRemoval(
      list.map((e) => e.summary),
      'deleting',
    )
    const removed: string[] = []
    const crossHostRequestCleanup = new Map<string, string[]>()
    let firstError: string | null = null
    for (const entry of list) {
      try {
        await deleteSession(entry.summary.id)
        removed.push(entry.summary.id)
        // Same-host sessions sync Bot work records atomically on the backend; for cross-host
        // Bot work sessions whose owning Bot lives on another host, clean matching ended records.
        const botId = entry.summary.bot?.botId
        if (botId && isBotWorkSession(entry.summary)) {
          const home = useBotsStore.getState().homes[botId] ?? null
          if (home !== hostId) {
            await ensureBotRequest(botId, { sessionId: entry.summary.id }).catch(() => {})
            const matchedIds = Object.values(useBotsStore.getState().requestsById)
              .filter(
                (req) =>
                  req.botId === botId &&
                  req.sessionId === entry.summary.id &&
                  (canDeleteBotRequest(req) || Boolean(req.supersededBy)),
              )
              .map((req) => req.id)
            if (matchedIds.length > 0) {
              const bucket = crossHostRequestCleanup.get(botId)
              if (bucket) bucket.push(...matchedIds)
              else crossHostRequestCleanup.set(botId, matchedIds)
            }
          }
        }
      } catch (error) {
        if (firstError === null) firstError = errorMessage(error)
      }
    }
    if (crossHostRequestCleanup.size > 0) {
      const { deleteRequests } = useBotsStore.getState()
      for (const [botId, ids] of crossHostRequestCleanup) {
        await deleteRequests(botId, ids).catch(() => {})
      }
    }
    if (removed.length > 0) onDeleted(removed)
    if (firstError !== null) {
      toast(
        removed.length > 0
          ? t('archived.deletedSome', {
              done: removed.length,
              total: list.length,
              error: firstError,
            })
          : firstError,
      )
    } else if (list.length === 1) {
      toast(t('archived.deleted'))
    } else {
      toast(t('archived.deletedCount', { count: removed.length }))
    }
  }

  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {several
              ? t('archived.deleteManyTitle', { count: shown.length })
              : t('archived.deleteOneTitle', { title: first?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {singleBotWork && (
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.goes'),
                tone: 'gone',
                items: [
                  t('archived.deleteOneBotWorkGoesChat'),
                  ...(subTotal > 0
                    ? [t('archived.deleteOneBotWorkGoesSubs', { count: subTotal })]
                    : []),
                  t('archived.deleteOneBotWorkGoesRecord', { bot: singleBotName }),
                ],
              },
            ]}
          />
        )}
        {several && (
          <div
            className="k-ar-dlg-list"
            data-scrollable={shown.length > DELETE_LIST_CAP || undefined}
          >
            {shown.map((entry) => {
              const botOwner =
                isBotWorkSession(entry.summary) && entry.summary.bot
                  ? resolveArchivedBotName(
                      entry.summary.bot,
                      entry.summary.bot.botId ? botsById[entry.summary.bot.botId] : undefined,
                    )
                  : null
              return (
                <div key={entry.summary.id} className="k-ar-dlg-row">
                  <AgentMark agent={entry.agentId} size={15} hostId={hostId} />
                  <span className="k-ar-dlg-row__t" title={entry.title}>
                    {entry.title}
                  </span>
                  {botOwner && (
                    <span className="k-ar-dlg-row__subs" title={botOwner}>
                      {botOwner}
                    </span>
                  )}
                  {entry.subSessionCount > 0 && (
                    <span className="k-ar-dlg-row__subs k-num">
                      {t('archived.subSessions', { count: entry.subSessionCount })}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {shownSkipped > 0 && (
          <DialogNote tone="info">
            {t('archived.deleteBotWorkRunningSkipped', { count: shownSkipped })}
          </DialogNote>
        )}
        {liveOwningBots.length > 0 && (
          <div ref={attachArchivedBotsGlide} className="k-ar-dlg-bots">
            {liveOwningBots.map((item) => (
              <button
                key={item.botId}
                type="button"
                className="k-ar-dlg-bot"
                aria-label={t('archived.openBotRecordAria', { bot: item.name })}
                onClick={() => openBotWorkRecord(item.botId)}
              >
                <BotAvatar
                  avatar={item.live.avatar}
                  name={item.live.name}
                  botId={item.live.id}
                  size={20}
                />
                <span className="k-ar-dlg-bot__name" title={item.name}>
                  {item.name}
                </span>
                <span className="k-ar-dlg-bot__go">
                  {t('archived.openBotRecord')}
                  <Icon icon={ArrowRight01Icon} size={13} />
                </span>
              </button>
            ))}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void confirmDelete()}>
            {several
              ? t('archived.deleteManyConfirm', { count: shown.length })
              : t('archived.deleteOneConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
