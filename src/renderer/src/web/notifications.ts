// The web client's notifications: what the host would notify its own window about, shown by the
// browser while this page is open and not in front, by this browser's own choices. Browsers give
// them only on https and localhost. A page in the background that the host reaches by Web Push
// leaves them to the push (push.ts), which also reaches it closed.

import {
  attentionBackgroundTasks,
  attentionSetting,
  attentionTarget,
  attentionText,
} from '@shared/attention'
import {
  resolveTestNotificationSoundTarget,
  type NotificationSoundScenario,
} from '@shared/notification-sounds'
import type { AppCommand } from '@shared/ipc'
import type { HostAttention } from '@shared/remote/host-admin'
import type { SettingsFile } from '@shared/settings'
import { playWebNotificationSound } from '@renderer/lib/notification-sound'
import type { PushClick } from './push-store'

/** The browser's notifications, as far as they are used here. */
export type BrowserNotifications = Pick<typeof Notification, 'permission' | 'requestPermission'> &
  (new (title: string, options?: NotificationOptions) => Pick<Notification, 'onclick' | 'close'>)

export interface WebNotifyDeps {
  /** Null where the browser gives none, as on plain http. */
  notifications: BrowserNotifications | null
  settings(): SettingsFile
  /** Whether this page is in front: shown and focused. */
  inFront(): boolean
  /** Brings the page forward and runs what a click opens. */
  open(command: AppCommand): void
  /** Remote host that emitted the attention event, or null/undefined for this page's own host. */
  hostId?: string | null
  /** Relay id of the host that emitted the attention event, when known, for SW click routing. */
  clickHost?: string | null
  /** Whether the host pushes this one to this browser instead. */
  pushed?(attention: HostAttention): boolean
  /** Adds to a finished turn's text that background tasks still run. */
  stillRunning?(count: number, body: string): string
  /** Plays an active theme/mix audio override for a scenario when configured. */
  playThemeSound?(scenario: NotificationSoundScenario): Promise<boolean>
}

/** This browser's notifications here: none outside https and localhost. */
export function browserNotifications(): BrowserNotifications | null {
  return window.isSecureContext && 'Notification' in window ? Notification : null
}

/** Why the browser shows no notifications here, if it shows none. */
export function notificationsProblem(
  notifications: BrowserNotifications | null,
): 'insecure' | 'denied' | null {
  if (!notifications) return 'insecure'
  return notifications.permission === 'denied' ? 'denied' : null
}

/** Shows what needs the user when this browser allows it, its switch is on and the page is away. */
export async function notifyAttention(
  attention: HostAttention,
  deps: WebNotifyDeps,
): Promise<boolean> {
  const target = attentionTarget(attention, deps.hostId)
  const { notifications } = deps
  if (!target || !notifications || notifications.permission !== 'granted') return false
  const settings = deps.settings()
  if (!settings.notifications[attentionSetting(attention)]) return false
  if (deps.inFront() || deps.pushed?.(attention)) return false
  const { title, body } = attentionText(attention)
  const background = attentionBackgroundTasks(attention)
  // The tag makes a newer notice for the same session replace the older one.
  const options: NotificationOptions = {
    body: background > 0 ? (deps.stillRunning?.(background, body) ?? body) : body,
    tag: target.key,
    silent: true,
  }
  // Safari on iPhone and iPad shows only a service worker's notifications.
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
  if (registration) {
    const clickHost = deps.clickHost || undefined
    const click: PushClick = {
      type: 'kettu-notification-click',
      ...(clickHost ? { host: clickHost } : {}),
      command: clickHost ? (attentionTarget(attention)?.command ?? target.command) : target.command,
    }
    try {
      await registration.showNotification(title, { ...options, data: click })
      return true
    } catch {
      // Fall back to the constructor when the worker is not ready to show notifications.
    }
  }
  try {
    const shown = new notifications(title, options)
    shown.onclick = () => {
      shown.close()
      deps.open(target.command)
    }
    return true
  } catch {
    return false
  }
}

/** Settings > Notifications' sample: asks the browser the first time, then shows it. */
export async function notifyTest(
  deps: Pick<WebNotifyDeps, 'notifications' | 'settings' | 'playThemeSound'>,
  text: { title: string; body: string },
): Promise<boolean> {
  const { notifications } = deps
  if (!notifications) return false
  const permission =
    notifications.permission === 'default'
      ? await notifications.requestPermission()
      : notifications.permission
  if (permission !== 'granted') return false
  const target = resolveTestNotificationSoundTarget(deps.settings().notifications)
  if (target) {
    void (async () => {
      const playedCustom =
        (await deps.playThemeSound?.(target.scenario).catch(() => false)) ?? false
      if (!playedCustom) await playWebNotificationSound(target.preset)
    })()
  }
  const options = { body: text.body, silent: true }
  // Safari on iPhone and iPad shows only a service worker's notifications.
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
  if (registration) await registration.showNotification(text.title, options)
  else new notifications(text.title, options)
  return true
}
