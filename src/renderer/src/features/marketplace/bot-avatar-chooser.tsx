// Asks which Bot gets a new avatar when there is more than one, then opens that Bot's avatar
// choices.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Button as UiButton } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotsStore } from '@renderer/stores/bots'
import { openBotAvatarPicker } from '@renderer/stores/view'
import { useBotAvatarChooser } from './ready'
import './avatar-packs.css'

export function BotAvatarChooserHost() {
  const { t } = useTranslation(['marketplace', 'common'])
  const open = useBotAvatarChooser((s) => s.open)
  const botsById = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const bots = useMemo(
    () =>
      Object.values(botsById).sort(
        (a, b) =>
          ((homes[a.id] ?? null) === null ? 0 : 1) - ((homes[b.id] ?? null) === null ? 0 : 1),
      ),
    [botsById, homes],
  )
  const close = () => useBotAvatarChooser.setState({ open: false })

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('get.ready.chooseBotTitle')}</DialogTitle>
          <DialogDescription>{t('get.ready.chooseBotBody')}</DialogDescription>
        </DialogHeader>
        <div className="mx-ap-bot-cards">
          {bots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              className="mx-ap-bot-card"
              onClick={() => {
                close()
                openBotAvatarPicker(bot.id)
              }}
            >
              <BotAvatar
                avatar={bot.avatar}
                name={bot.name}
                botId={bot.id}
                size={36}
                surface="sidebar"
              />
              <div className="min-w-0">
                <b>{bot.name}</b>
                <small>@{bot.handle}</small>
              </div>
            </button>
          ))}
        </div>
        <DialogFooter>
          <UiButton variant="outline" size="md" onClick={close}>
            {t('common:actions.cancel')}
          </UiButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
