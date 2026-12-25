import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CARD_LIMITS, cardDescription, cardName, type InstalledCard } from '@shared/market-cards'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { keepCard } from '@renderer/stores/market-cards'
import { useHostName } from '@renderer/stores/window-host'
import ReplyCardView from './reply-card'

/** The card once more, as its sample shows it, with what the user may still change before keeping. */
export function KeepCardDialog({
  card,
  page,
  hostId,
  onClose,
}: {
  card: InstalledCard
  page: string
  hostId: string | null
  onClose: () => void
}) {
  const { t, i18n } = useTranslation(['session', 'common'])
  const id = useId()
  const hostName = useHostName()
  const written = {
    name: cardName(card, i18n.language),
    description: cardDescription(card, i18n.language),
  }
  const [name, setName] = useState(written.name)
  const [description, setDescription] = useState(written.description)
  const [busy, setBusy] = useState(false)
  const whole = name.trim() !== '' && description.trim() !== ''

  const keep = async () => {
    if (!whole || busy) return
    setBusy(true)
    try {
      const outcome = await keepCard(hostId, card.ref, {
        ...(name.trim() === written.name ? {} : { name: name.trim() }),
        ...(description.trim() === written.description
          ? {}
          : { description: description.replace(/\s+/g, ' ').trim() }),
      })
      if (!outcome.ok) throw new Error(outcome.problems[0]?.message)
      toast(t('cards.own.kept', { name: name.trim() }))
      onClose()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="rc-keep sm:max-w-[min(880px,calc(100vw-64px))]">
        <DialogHeader>
          <DialogTitle>{t('cards.own.save')}</DialogTitle>
          <DialogDescription>{t('cards.own.saveText')}</DialogDescription>
        </DialogHeader>
        <div className="rc-keep__body">
          <div className="rc-keep__sample">
            <div inert>
              <ReplyCardView
                name={card.ref}
                source={card.sample}
                page={page}
                done
                sessionId={null}
              />
            </div>
          </div>
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>{t('cards.own.name')}</FieldLabel>
              <Input
                id={`${id}-name`}
                maxLength={CARD_LIMITS.nameChars}
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) void keep()
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-when`}>{t('cards.own.when')}</FieldLabel>
              <Textarea
                id={`${id}-when`}
                rows={2}
                maxLength={CARD_LIMITS.descriptionChars}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <FieldDescription className="text-small">
                {t('cards.own.told', { use: card.use })}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{t('cards.own.columns')}</FieldLabel>
              <ul className="rc-keep__columns">
                {card.columns.map((column) => (
                  <li key={column}>{column}</li>
                ))}
              </ul>
            </Field>
          </FieldGroup>
        </div>
        <DialogFooter>
          <span className="rc-keep__where">
            {hostId === null
              ? t('cards.own.here')
              : t('cards.own.where', { host: hostName(hostId) })}
          </span>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button disabled={!whole || busy} onClick={() => void keep()}>
            {t('cards.own.keep')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
