// Shared rename and delete dialogs for Bot chats, reused across the Bot workbench and sidebar.

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  canCloseBotChatRenameDialog,
  INITIAL_BOT_CHAT_RENAME_STATE,
  resolveBotChatRenameSubmission,
  submitBotChatRenameDialog,
  syncBotChatRenameTarget,
  type BotChatRenameDialogState,
  type BotChatRenameSave,
} from '@shared/bot-chat-rename'
import type { BotChat } from '@shared/bots'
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
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { Input } from '@renderer/components/ui/input'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { selectRenameText } from '@renderer/lib/rename-selection'

export function BotChatRenameDialog({
  target,
  initialTitle,
  onClose,
  onSave,
}: {
  target: BotChat | null
  initialTitle: string
  onClose: () => void
  onSave: BotChatRenameSave<BotChat>
}) {
  const { t } = useTranslation(['bots', 'common'])
  const [state, setState] = useState<BotChatRenameDialogState>(() =>
    syncBotChatRenameTarget(INITIAL_BOT_CHAT_RENAME_STATE, target, initialTitle),
  )
  const inFlightRef = useRef(false)
  const generationRef = useRef(0)
  const selectedTargetIdRef = useRef<string | null>(null)

  const targetId = target?.id ?? null
  if (targetId !== state.targetId) {
    setState(syncBotChatRenameTarget(state, target, initialTitle))
  }

  useEffect(() => {
    inFlightRef.current = false
    generationRef.current += 1
    if (targetId === null) selectedTargetIdRef.current = null
    return () => {
      inFlightRef.current = false
      generationRef.current += 1
      selectedTargetIdRef.current = null
    }
  }, [targetId])

  const submit = async () => {
    if (inFlightRef.current) return
    const generation = generationRef.current
    await submitBotChatRenameDialog({
      target,
      draft: state.draft,
      saving: state.saving,
      onSave,
      onClose,
      onSavingChange: (saving) => {
        inFlightRef.current = saving
        setState((prev) => (prev.saving === saving ? prev : { ...prev, saving }))
      },
      onUnhandledError: (error) => {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      },
      isCurrentAttempt: () => generationRef.current === generation,
    })
  }

  const canSubmit = resolveBotChatRenameSubmission(state, target) !== null

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && canCloseBotChatRenameDialog(state.saving)) onClose()
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('chats.renameTitle')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Input
            autoFocus
            value={state.draft}
            placeholder={t('chats.renamePlaceholder')}
            maxLength={120}
            disabled={state.saving}
            onFocus={(event) => {
              if (targetId === null || selectedTargetIdRef.current === targetId) return
              selectedTargetIdRef.current = targetId
              selectRenameText(event.currentTarget)
            }}
            onChange={(event) => {
              const nextDraft = event.target.value
              setState((prev) => ({ ...prev, draft: nextDraft }))
            }}
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={state.saving}
              onClick={() => {
                if (canCloseBotChatRenameDialog(state.saving)) onClose()
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" size="md" disabled={!canSubmit}>
              {t('chats.renameSave')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function BotChatDeleteDialog({
  botName,
  target,
  title,
  onClose,
  onArchive,
  onDelete,
}: {
  botName: string
  target: BotChat | null
  title: string
  onClose: () => void
  onArchive: (target: BotChat) => void
  onDelete: (target: BotChat) => void
}) {
  const { t } = useTranslation(['bots', 'common'])
  const [shown, setShown] = useState<{ target: BotChat; title: string } | null>(null)
  if (target && (shown?.target.id !== target.id || shown.title !== title)) {
    setShown({ target, title })
  }
  const active = target ?? shown?.target ?? null
  const shownTitle = target ? title : (shown?.title ?? '')

  return (
    <AlertDialog
      protected
      surface="confirm"
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {active ? t('chats.deleteTitle', { title: shownTitle }) : ''}
          </AlertDialogTitle>
          <AlertDialogDescription>{t('chats.deleteBody')}</AlertDialogDescription>
        </AlertDialogHeader>
        <DialogLedger
          rows={[
            {
              label: t('common:dialog.stays'),
              items: [t('chats.deleteStaysBot', { name: botName }), t('chats.deleteStaysWork')],
            },
          ]}
        />
        <AlertDialogFooter>
          {active && !active.archived && (
            <Button
              type="button"
              variant="outline"
              size="md"
              className="sm:mr-auto"
              onClick={() => {
                onClose()
                onArchive(active)
              }}
            >
              {t('chats.deleteInsteadArchive')}
            </Button>
          )}
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (!target) return
              onClose()
              onDelete(target)
            }}
          >
            {t('chats.deleteConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
