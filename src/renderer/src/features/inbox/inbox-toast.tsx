// In-app toast under the title bar when a new non-muted Inbox message arrives while the user is
// looking elsewhere. Goes away by itself after the configured toast duration.

import './inbox.css'
import './inbox-toast.css'
import { useEffect, useRef } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InboxVisualKind } from '@shared/inbox-groups'
import { Icon } from '@renderer/components/affect/app-shell'
import { useBotsStore } from '@renderer/stores/bots'
import { useSettingsStore } from '@renderer/stores/settings'
import { inboxVisualIcon } from './inbox-icons'
import { InboxIdentityMark } from './inbox-mark'
import { openInboxSender, useInboxUiStore, type InboxToastPayload } from './inbox-store'

const DEFAULT_TOAST_MS = 8_000

function toastVisualKind(toastItem: InboxToastPayload): InboxVisualKind | null {
  if (toastItem.hasItems) return 'items'
  switch (toastItem.kind) {
    case 'failed':
      return 'fail'
    case 'hand_off':
      return 'hand'
    case 'default_chosen':
      return 'chosen'
    case 'report':
      return 'report'
    default:
      return null
  }
}

export default function InboxToastHost() {
  const { t } = useTranslation('overview')
  const toastItem = useInboxUiStore((s) => s.inboxToast)
  const dismiss = useInboxUiStore((s) => s.dismissInboxToast)
  const toastDuration = useSettingsStore((s) => s.settings.notifications.toastDuration)
  const botsById = useBotsStore((s) => s.byId)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!toastItem) return
    const ms =
      typeof toastDuration === 'number' && toastDuration > 0
        ? toastDuration * 1_000
        : DEFAULT_TOAST_MS
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      dismiss(toastItem.itemId)
    }, ms)
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [toastItem, toastDuration, dismiss])

  if (!toastItem) return null

  const bot = toastItem.botId ? (botsById[toastItem.botId] ?? null) : null
  const visualKind = toastVisualKind(toastItem)

  return (
    <div className="k-ib-toast" role="status" data-kettu-region="inbox-toast">
      {bot ? (
        <span className="k-ib-who k-ib-who--sm">
          <InboxIdentityMark bot={bot} size={18} botSize={24} hostId={toastItem.hostId} />
        </span>
      ) : visualKind ? (
        <span className="k-ib-toast__icon" data-kind={visualKind} aria-hidden="true">
          <Icon icon={inboxVisualIcon(visualKind)} size={18} stroke={1.7} />
        </span>
      ) : (
        <span className="k-ib-who k-ib-who--sm">
          <InboxIdentityMark agentId={toastItem.agentId} size={18} hostId={toastItem.hostId} />
        </span>
      )}
      <span className="k-ib-toast__body">
        <b className="k-ib-toast__name" dir="auto">
          {toastItem.title}
        </b>
        <small className="k-ib-toast__title" dir="auto">
          {toastItem.senderName}
        </small>
      </span>
      <button
        type="button"
        className="k-ib-btn"
        onClick={() => openInboxSender(toastItem.senderKey)}
      >
        {t('inbox.actions.open')}
      </button>
      <button
        type="button"
        className="k-ib-pop__icon-btn k-ib-pop__icon-btn--close"
        aria-label={t('inbox.actions.close')}
        onClick={() => dismiss(toastItem.itemId)}
      >
        <Icon icon={Cancel01Icon} size={14} stroke={1.9} />
      </button>
    </div>
  )
}
