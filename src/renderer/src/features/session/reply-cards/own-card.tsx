import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { cardName, OWN_CARDS, type InstalledCard } from '@shared/market-cards'
import type { ReplyCard } from '@shared/reply-cards'
import { emitAppEvent } from '@renderer/app/events'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { openPublishFolder } from '@renderer/features/marketplace/publish-flow'
import { errorMessage, sessionHost } from '@renderer/lib/host'
import { setCardEnabled } from '@renderer/stores/market-cards'
import { flushDraft, readDraft, writeDraft } from '../composer/drafts'
import { useCard } from './card-context'
import { openCard, useKeepsCards } from './market-hooks'

/** The name of the card that draws a block: to its page, or for the user's own what it can do. */
export function CardOrigin({ card, sessionId }: { card: InstalledCard; sessionId: string }) {
  const { t, i18n } = useTranslation('session')
  const name = cardName(card, i18n.language)
  // The composer takes the focus then, not the menu's button.
  const writes = useRef(false)
  if (card.waiting !== undefined) return null
  if (card.author !== OWN_CARDS) {
    return (
      <button type="button" className="rc-from" onClick={() => openCard(card, sessionId)}>
        {name}
      </button>
    )
  }
  const hostId = sessionHost(sessionId)
  const { folder } = card
  const change = () => {
    writes.current = true
    const text = t('cards.own.sayChange', { name, card: card.ref })
    const draft = readDraft(sessionId).trimEnd()
    writeDraft(sessionId, draft ? `${draft}\n\n${text}` : text)
    flushDraft(sessionId)
    emitAppEvent({ kind: 'draft-written', draft: sessionId, focus: true })
  }
  const turn = async (on: boolean) => {
    try {
      await setCardEnabled(hostId, card.ref, on)
      if (on) return
      toast(t('cards.own.turnedOff', { name }), {
        label: t('cards.own.turnOn'),
        onClick: () => void turn(true),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) writes.current = false
      }}
    >
      <DropdownMenuTrigger className="rc-from">{name}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" finalFocus={() => !writes.current}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('cards.own.yours')}</DropdownMenuLabel>
          <DropdownMenuItem onClick={change}>{t('cards.own.change')}</DropdownMenuItem>
          {folder !== undefined && (
            <DropdownMenuItem onClick={() => openPublishFolder({ path: folder, draftId: null })}>
              {t('cards.own.publish')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => void turn(!card.enabled)}>
            {card.enabled ? t('cards.own.turnOff') : t('cards.own.turnOn')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** On a page an agent wrote for one reply: asks it to make a card of the page. */
export function SaveAsCard({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send } = useCard()
  const keeps = useKeepsCards(sessionId, true)
  if (!keeps || memory.saving) return null
  const title = card.set.title ?? t('cards.app.name')
  return (
    <button
      type="button"
      className="rc-from"
      onClick={() => {
        remember({ saving: true })
        send(t('cards.own.saySave', { title }), null)
      }}
    >
      {t('cards.own.save')}
    </button>
  )
}
