import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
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
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { openSession } from '@renderer/stores/view'

export interface CopyWorkSessionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  botId?: string | null
  botName: string
  projectName?: string | null
  onCopied?: (sessionId: string) => void
}

/** Confirms stopping a Bot work session and copying its conversation into a user-owned session. */
export function CopyWorkSessionDialog({
  open,
  onOpenChange,
  sessionId,
  botId,
  botName,
  projectName,
  onCopied,
}: CopyWorkSessionDialogProps) {
  const { t } = useTranslation(['bots', 'common'])
  const copyAsMySession = useBotsStore((s) => s.copyAsMySession)
  const copyingRef = useRef(false)

  const confirm = async () => {
    if (copyingRef.current) return
    copyingRef.current = true
    onOpenChange(false)
    try {
      const copied = await copyAsMySession(sessionId, botId)
      toast(t('work.copiedToast'))
      onCopied?.(copied.id)
      openSession(copied.id, copied.projectPath)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      copyingRef.current = false
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('work.copyConfirmTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {projectName
              ? t('work.copyConfirmBody', { project: projectName, bot: botName })
              : t('work.copyConfirmBodyNoProject', { bot: botName })}
          </AlertDialogDescription>
          <DialogSub>{t('work.copyConfirmSub', { bot: botName })}</DialogSub>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => void confirm()}>
            {t('work.copyConfirmAction')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
