// The avatar beside a Bot's name in its settings, which opens the picker to change it.

import { useEffect, useState } from 'react'
import { Edit02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotAvatar as BotAvatarSpec, BotView } from '@shared/bots'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { clearBotAvatarPick, useViewStore } from '@renderer/stores/view'
import type { PendingAvatarUpload } from './avatar-image'
import { AvatarPicker } from './avatar-picker'
import { BotAvatar } from './bot-avatar'

export function IdentityAvatar({
  bot,
  home,
  onPick,
}: {
  bot: BotView
  home: string | null
  onPick: (avatar: BotAvatarSpec) => void
}) {
  const { t } = useTranslation('bots')
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const applyPackAvatar = useBotsStore((s) => s.applyPackAvatar)
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [upload, setUpload] = useState<PendingAvatarUpload | null>(null)
  // Opened with its avatar picker open, as from the Ready toast of an avatar pack.
  const avatarPick = useViewStore((s) => s.botAvatarPick === bot.id)
  const [seenAvatarPick, setSeenAvatarPick] = useState(false)
  if (avatarPick !== seenAvatarPick) {
    setSeenAvatarPick(avatarPick)
    if (avatarPick) setAvatarOpen(true)
  }
  useEffect(() => {
    if (avatarPick) clearBotAvatarPick()
  }, [avatarPick])

  // An external Bot goes by its service's own mark, which the color of its account tints.
  if (bot.external)
    return <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={56} />
  return (
    <span className="ui-as-anchor">
      <button
        type="button"
        className="kbn-ident__avatar"
        aria-label={t('create.changeAvatar')}
        aria-haspopup="dialog"
        aria-expanded={avatarOpen}
        onClick={() => setAvatarOpen((o) => !o)}
      >
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          imageDataUrl={upload?.previewUrl ?? null}
          size={56}
        />
        <span className="kbn-ident__edit" aria-hidden>
          <Icon icon={Edit02Icon} size={11} />
        </span>
      </button>
      <Popover
        open={avatarOpen}
        onClose={() => setAvatarOpen(false)}
        className="ui-as-menu kbn-avatar-pop"
      >
        <div className="kbn-avatar-pop__body">
          <AvatarPicker
            value={bot.avatar}
            name={bot.name}
            botId={bot.id}
            hostId={home}
            pendingUpload={upload}
            onChange={(avatar: BotAvatarSpec) => {
              if (avatar.kind !== 'image' && avatar.kind !== 'pack') onPick(avatar)
            }}
            onPackSelect={(sel) => {
              setUpload(null)
              applyPackAvatar(bot.id, sel.packId, sel.avatarId, sel.palette, {
                sourceHostId: sel.sourceHostId,
              }).catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            }}
            onUploadReady={(ready) => {
              setUpload(ready)
              if (!ready) return
              uploadAvatar(bot.id, ready.mimeType, ready.dataBase64).catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            }}
          />
        </div>
      </Popover>
    </span>
  )
}
