import { useState } from 'react'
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
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { CONFIRM } from '@renderer/features/settings/controls'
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
  const { t } = useTranslation('bots')
  const copyAsMySession = useBotsStore((s) => s.copyAsMySession)
  const [copying, setCopying] = useState(false)

  const confirm = async () => {
    if (copying) return
    setCopying(true)
    try {
      const copied = await copyAsMySession(sessionId, botId)
      toast(t('work.copiedToast'))
      onOpenChange(false)
      onCopied?.(copied.id)
      openSession(copied.id, copied.projectPath)
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setCopying(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !copying && onOpenChange(next)}>
      <AlertDialogContent className={CONFIRM}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('work.copyConfirmTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {projectName
              ? t('work.copyConfirmBody', { project: projectName, bot: botName })
              : t('work.copyConfirmBodyNoProject', { bot: botName })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={copying}>{t('create.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            disabled={copying}
            onClick={(event) => {
              event.preventDefault()
              void confirm()
            }}
          >
            {copying && <Spinner className="size-3.5" />}
            {t('work.copyConfirmAction')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
