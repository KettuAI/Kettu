// Signing in again to the account an external Bot stands for. Another account is refused: that one
// gets a Bot of its own.

import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { EXTERNAL_NAMES, type ExternalProvider } from '@shared/external-bots'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { RowGroup } from '@renderer/features/settings/rows'
import { rawBotId } from '@renderer/lib/host'
import { KeyRow, SignInButton, SignInCard, SignInNotices } from './connect-page'
import { useExternalOptions, useSignIn } from './sign-in'

interface SignInAgain {
  bot: BotView
  provider: ExternalProvider
  hostId: string | null
}

export function SignInAgainDialog({
  open,
  onOpenChange,
  ...account
}: SignInAgain & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="ui-as kettu-settings ui-sg ui-ss kxb-again">
        <SignInAgainBody {...account} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function SignInAgainBody({ bot, provider, hostId, onDone }: SignInAgain & { onDone: () => void }) {
  const { t } = useTranslation('bots')
  const name = EXTERNAL_NAMES[provider]
  const { options, error } = useExternalOptions(hostId, provider)
  const signIn = useSignIn({
    hostId,
    provider,
    botId: rawBotId(bot.id),
    options,
    onConnected: () => {
      toast(t('external.away.done', { name: bot.name }), undefined, { tone: 'success' })
      onDone()
    },
  })
  const { phase } = signIn
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('external.away.title', { name: bot.name })}</DialogTitle>
        <DialogDescription>
          {t(provider === 'cue' ? 'external.away.noteKey' : 'external.away.note', { name })}
        </DialogDescription>
      </DialogHeader>
      {phase && phase.phase !== 'failed' ? (
        <SignInCard provider={provider} phase={phase} signIn={signIn} />
      ) : (
        <>
          {provider === 'cue' && (
            <RowGroup>
              <KeyRow signIn={signIn} plain />
            </RowGroup>
          )}
          <SignInNotices provider={provider} phase={phase} error={signIn.error ?? error} />
          <div className="kxb-again__foot">
            <SignInButton provider={provider} signIn={signIn} />
          </div>
        </>
      )}
    </>
  )
}
