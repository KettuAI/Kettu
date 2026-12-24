// Where a Bot's Routine sends its results: nowhere but Kettu, or one chat the Bot is paired with or
// has joined. The host refuses any other, and looks the chat up again before it sends.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RoutineChat, RoutineChats, RoutineDelivery } from '@shared/routine-delivery'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { hostAt } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { Row, Select } from './kit'

const keyOf = (chat: Pick<RoutineChat, 'channelKey' | 'chatId'>) =>
  JSON.stringify([chat.channelKey, chat.chatId])

export function DeliveryField({
  hostId,
  botId,
  value,
  onChange,
}: {
  hostId: string | null
  botId: string
  value: RoutineDelivery | null
  onChange: (value: RoutineDelivery | null) => void
}) {
  const { t } = useTranslation('routines')
  // Pairing a chat or joining a group changes the Bot, and so what there is to pick.
  const bot = useBotsStore((s) => s.byId[botId])
  const [read, setRead] = useState<({ botId: string } & RoutineChats) | null>(null)
  useEffect(() => {
    let current = true
    hostAt(hostId, 'routines.deliveryTargets', { botId })
      .then((chats) => {
        if (current) setRead({ botId, ...chats })
      })
      // The host is away, which the page says; the saved chat stays shown.
      .catch(() => {})
    return () => {
      current = false
    }
  }, [hostId, botId, bot])

  const targets = read?.botId === botId ? read.targets : null
  const blocked = (read?.botId === botId && read.blocked) || []
  const picked = value ? keyOf(value) : ''
  const stuck = value ? blocked.find((x) => keyOf(x) === picked) : undefined
  const missing =
    value !== null && targets !== null && !stuck && !targets.some((x) => keyOf(x) === picked)
  const nameOf = (chat: RoutineDelivery) => {
    const { channelTitle: channel, chatTitle: name } = chat
    if (!chat.direct) return `${channel} · ${name ?? t('delivery.group')}`
    return `${channel} · ${name ? t('delivery.privateWith', { name }) : t('delivery.private')}`
  }
  const options = [
    { value: '', label: t('delivery.none') },
    ...(value && (targets === null || missing)
      ? [
          {
            value: picked,
            label: missing ? t('delivery.unavailable', { chat: nameOf(value) }) : nameOf(value),
          },
        ]
      : []),
    ...(targets ?? []).map((chat) => ({ value: keyOf(chat), label: nameOf(chat) })),
    ...blocked.map((chat) => ({
      value: keyOf(chat),
      label: nameOf(chat),
      blocked: t(
        chat.why === 'needs_thread'
          ? 'delivery.needsThread'
          : chat.updatePluginId
            ? 'delivery.replyOnlyUpdate'
            : 'delivery.replyOnly',
      ),
    })),
  ]
  const note = missing
    ? t('delivery.goneNote')
    : stuck
      ? t(stuck.why === 'needs_thread' ? 'delivery.needsThreadNote' : 'delivery.replyOnlyNote', {
          chat: nameOf(stuck),
        })
      : targets?.length === 0 && blocked.length === 0
        ? t('delivery.emptyNote')
        : t('delivery.note')
  const old = stuck ?? blocked.find((chat) => chat.updatePluginId)

  return (
    <Row
      title={t('delivery.title')}
      note={
        old?.updatePluginId ? (
          <>
            {note}{' '}
            <button
              type="button"
              className="k-rs__link"
              onClick={() => openPluginPage(old.updatePluginId!, { tab: 'plugins', hostId })}
            >
              {t('delivery.updatePlugin', { channel: old.channelTitle })}
            </button>
          </>
        ) : (
          note
        )
      }
    >
      <Select
        label={t('delivery.title')}
        value={picked}
        options={options}
        onChange={(next) => onChange((targets ?? []).find((x) => keyOf(x) === next) ?? null)}
      />
    </Row>
  )
}
