import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cardName, type InstalledCard } from '@shared/market-cards'
import { lazyPart } from '@renderer/components/lazy-part'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, sessionHost } from '@renderer/lib/host'
import { dropCard } from '@renderer/stores/market-cards'
import { useCard } from './card-context'
import { CardButton, CardFooter } from './parts'

const KeepCardDialog = lazyPart(() =>
  import('./keep-card-dialog').then((module) => ({ default: module.KeepCardDialog })),
)

/**
 * Under a card the session's agent wrote, drawn with the reply's own table: whether to keep it. One
 * that could not draw goes back to the agent with the reason instead.
 */
export function KeepCard({
  card,
  page,
  failure,
}: {
  card: InstalledCard
  page: string
  failure: string | null
}) {
  const { t, i18n } = useTranslation('session')
  const { sessionId, memory, remember, send } = useCard()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (sessionId === null) return null
  const name = cardName(card, i18n.language)
  const drop = async () => {
    setBusy(true)
    try {
      await dropCard(sessionHost(sessionId), card.ref)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const fix = () => {
    remember({ saving: true })
    send(t('cards.own.sayFix', { name, reason: failure }), null)
  }
  return (
    <>
      <CardFooter hint={failure === null ? t('cards.own.waits') : t('cards.own.failed')}>
        <CardButton quiet disabled={busy} onClick={() => void drop()}>
          {t('cards.own.drop')}
        </CardButton>
        {failure === null ? (
          <CardButton disabled={busy} onClick={() => setOpen(true)}>
            {t('cards.own.keep')}
          </CardButton>
        ) : (
          <CardButton disabled={busy || memory.saving} onClick={fix}>
            {t('cards.own.fix')}
          </CardButton>
        )}
      </CardFooter>
      {open && (
        <KeepCardDialog
          card={card}
          page={page}
          hostId={sessionHost(sessionId)}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
