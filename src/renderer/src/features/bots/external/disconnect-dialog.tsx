import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { botChats, type BotView } from '@shared/bots'
import { EXTERNAL_NAMES } from '@shared/external-bots'
import { Trans } from '@renderer/components/trans'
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
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'

/** Takes an external Bot out of Kettu: its sign-in and Kettu's copies, nothing at the service. */
export function DisconnectDialog({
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
  const { t } = useTranslation('bots')
  const removeBot = useBotsStore((s) => s.remove)
  const [busy, setBusy] = useState(false)
  const service = bot.external ? EXTERNAL_NAMES[bot.external.provider] : bot.name
  const chats = botChats(bot).filter((chat) => chat.sessionId !== null).length
  const bold = { b: <b /> }

  const confirm = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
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
      protected
      surface="confirm"
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('external.disconnect.title', { name: bot.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('external.disconnect.note', { service })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <DialogLedger
          rows={[
            {
              label: t('external.disconnect.goes'),
              tone: 'gone',
              items: [
                <Trans key="signIn" t={t} i18nKey="external.disconnect.signIn" components={bold} />,
                ...(chats > 0
                  ? [
                      <Trans
                        key="chats"
                        t={t}
                        i18nKey="external.disconnect.chats"
                        count={chats}
                        components={bold}
                      />,
                    ]
                  : []),
              ],
            },
          ]}
        />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('create.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault()
              void confirm()
            }}
          >
            {t('external.disconnect.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
