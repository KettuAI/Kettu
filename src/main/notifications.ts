import { Notification, type BrowserWindow } from 'electron'
import type { HostEvent } from '@shared/agent-host'
import type { HostToMain } from '@shared/host-control'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import {
  attentionBackgroundTasks,
  attentionNotice,
  attentionReminder,
  attentionSetting,
  attentionSoundScenario,
  attentionTarget,
  attentionText,
} from '@shared/attention'
import {
  isPlayableNotificationSoundPreset,
  resolveNotificationSound,
  resolveTestNotificationSoundTarget,
  type NotificationSoundPreset,
  type NotificationSoundScenario,
} from '@shared/notification-sounds'
import { pluginNoticeShown } from '@shared/plugin-notice-choices'
import type { HostAttention } from '@shared/remote/host-admin'
import type { SettingsFile } from '@shared/settings'
import { sendCommand, sendEvent } from './events'
import { t } from './i18n'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { notificationSoundPlayer } from './notification-sound'
import type { PluginNoticeWords } from './plugin-system'
import { appFocused, currentWindow } from './window'

const log = createLogger('notifications')

type Attention = Extract<HostToMain, { type: 'host:attention' }>

/** Another host whose attention this computer shows, named in its notification. */
export interface AttentionHost {
  id: string
  name: string
}

// Held so a notification is not garbage collected before it is clicked; one per session, or per
// agent of a host for a pause, so a newer notice replaces the older one instead of stacking.
const shown = new Map<string, Notification>()

export type ThemeSoundResolver = (scenario: NotificationSoundScenario) => Promise<string | null>

let themeSoundResolver: ThemeSoundResolver | null = null

/** Registers a lookup for active theme-supplied notification audio files. */
export function configureThemeSoundResolver(resolver: ThemeSoundResolver | null): void {
  themeSoundResolver = resolver
}

/** Plays the theme sound (when provided) or built-in preset for a notification scenario. */
export function playScenarioSound(
  scenario: NotificationSoundScenario,
  settings: SettingsFile,
  options?: { focused?: boolean; bypassTiming?: boolean },
): void {
  const focused = options?.focused ?? appFocused()
  const preset = resolveNotificationSound(settings.notifications, scenario, {
    focused,
    bypassTiming: options?.bypassTiming,
  })
  if (!preset) return
  const resolver = themeSoundResolver
  if (!resolver) {
    void notificationSoundPlayer.play(preset)
    return
  }
  void resolver(scenario)
    .then(async (themeFile) => {
      if (themeFile && (await notificationSoundPlayer.playFile(themeFile))) return
      await notificationSoundPlayer.play(preset)
    })
    .catch(() => {
      void notificationSoundPlayer.play(preset)
    })
}

/** Plays a sound picked for one kind of notice, when Kettu's sounds are on and it is time for one. */
function playOwnSound(
  sound: NotificationSoundPreset,
  settings: SettingsFile,
  focused: boolean,
): void {
  const { sounds, ...rest } = settings.notifications
  const own = { ...rest, sounds: { ...sounds, turnEnded: sound } }
  const preset = resolveNotificationSound(own, 'turnEnded', { focused })
  if (preset) void notificationSoundPlayer.play(preset)
}

/**
 * Plays the scenario sound for an attention event if its category switch, master sound switch,
 * trigger timing, and scenario preset all allow it.
 */
export function playAttentionSound(
  message: Attention | HostAttention,
  settings: SettingsFile,
  options?: { focused?: boolean },
): void {
  if (!attentionTarget(message)) return
  if (!settings.notifications[attentionSetting(message)]) return
  playScenarioSound(attentionSoundScenario(message), settings, options)
}

/**
 * Plays an immediate Settings preview sound: uses the active theme/mix audio file for `scenario`
 * when configured, falling back to the built-in preset chime.
 */
export async function previewNotificationSound(
  preset: NotificationSoundPreset,
  scenario?: NotificationSoundScenario,
): Promise<boolean> {
  if (!isPlayableNotificationSoundPreset(preset)) {
    return notificationSoundPlayer.preview(preset)
  }
  const resolver = scenario ? themeSoundResolver : null
  if (resolver && scenario) {
    try {
      const themeFile = await resolver(scenario)
      if (themeFile && (await notificationSoundPlayer.playFile(themeFile, { preview: true }))) {
        return true
      }
    } catch {
      // Fall back to the built-in preview preset below.
    }
  }
  return notificationSoundPlayer.preview(preset)
}

/**
 * Returns the focused main app window when it is alive and can render in-app UI, or null when
 * focus is outside the app or on an auxiliary panel (e.g. detached DevTools or the tray panel).
 */
function focusedAppWindow(): BrowserWindow | null {
  if (!appFocused()) return null
  const window = currentWindow()
  return liveContents(window) ? window : null
}

/**
 * An OS notification for what needs the user, on this computer or on another host, shown whenever
 * no main app window is focused (including when focus is on an auxiliary panel such as detached
 * DevTools or the tray panel). A request that can be allowed once offers that and Open; clicking
 * it, or Open, opens its session, as does Allow once when the answer cannot be sent. While one of
 * the app's main windows is focused, a session's turn goes to that window instead, which shows it
 * unless the session is on screen.
 */
export function notifyAttention(
  message: Attention | HostAttention,
  settings: SettingsFile,
  allowOnce: (sessionId: string, requestId: string, optionId: string) => boolean,
  host: AttentionHost | null = null,
): void {
  const target = attentionTarget(message, host?.id)
  if (!target) {
    log.warn('Ignored a malformed attention message')
    return
  }
  if (!settings.notifications[attentionSetting(message)]) return
  const title = host
    ? t('notifications.onHost', { host: host.name, title: message.title })
    : message.title
  const window = focusedAppWindow()
  if (window) {
    // Suppress focused toast and sound when the user is actively viewing the originating side chat.
    if (
      'sideSessionId' in message &&
      typeof message.sideSessionId === 'string' &&
      message.front?.local
    ) {
      return
    }
    const notice = attentionNotice(message, title, host?.id)
    if (notice) sendEvent(liveContents(window), 'app:attention', notice)
    playScenarioSound(attentionSoundScenario(message), settings, { focused: true })
    return
  }
  playScenarioSound(attentionSoundScenario(message), settings, { focused: false })
  if (!Notification.isSupported()) return

  const { command, key } = target
  const answer = message.kind === 'permission' ? validAnswer(message.allowOnce) : null
  const reminder = attentionReminder(message)
  const text = attentionText({ ...message, title })
  const background = attentionBackgroundTasks(message)
  shown.get(key)?.close()
  const notification = new Notification({
    title: text.title,
    // First, since the system cuts a long body at its end.
    body:
      background > 0
        ? t('notifications.stillRunning', { count: background, body: text.body })
        : text.body,
    // Custom per-scenario audio plays through notificationSoundPlayer; keep OS chime silent.
    silent: true,
    ...(answer
      ? {
          actions: [
            { type: 'button' as const, text: t('notifications.allowOnce') },
            { type: 'button' as const, text: t('notifications.open') },
          ],
        }
      : reminder
        ? {
            actions: [
              { type: 'button' as const, text: t('notifications.open') },
              { type: 'button' as const, text: t('notifications.remindAgain') },
            ],
          }
        : {}),
  })
  const forget = (): void => {
    if (shown.get(key) === notification) shown.delete(key)
  }
  notification.on('click', () => {
    forget()
    sendCommand(command)
  })
  notification.on('action', (details) => {
    forget()
    if (reminder && details.actionIndex === 1 && command.kind === 'open-session') {
      const { sessionId, hostId } = command
      sendCommand({
        kind: 'snooze-reminder',
        sessionId,
        ...(hostId ? { hostId } : {}),
        reminder,
        title,
      })
      return
    }
    const allowed =
      details.actionIndex === 0 &&
      answer !== null &&
      message.kind === 'permission' &&
      allowOnce(message.sessionId, answer.requestId, answer.optionId)
    if (!allowed) sendCommand(command)
  })
  notification.on('close', forget)
  notification.on('failed', (_, error) => {
    forget()
    log.warn(`Notification failed: ${error}`)
  })
  shown.set(key, notification)
  notification.show()
}

/** A session's reminder was handled or put off, on whichever computer: its notification goes. */
export function closeReminder(sessionId: string, hostId: string | null = null): void {
  const key = `reminder:${sessionId}`
  shown.get(hostId === null ? key : `${hostId}:${key}`)?.close()
}

/** Another computer said what became of one of its reminders. */
export function closeRemoteReminder(hostId: string, event: unknown): void {
  const { type, reminder } = (event ?? {}) as Partial<
    Extract<HostEvent, { type: 'reminder.changed' }>
  >
  if (type !== 'reminder.changed' || !reminder || reminder.status === 'due') return
  closeReminder(reminder.sessionId, hostId)
}

/** The request a notification may allow once, when the host sent one that reads as one. */
function validAnswer(value: unknown): { requestId: string; optionId: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const { requestId, optionId } = value as Record<string, unknown>
  return typeof requestId === 'string' &&
    typeof optionId === 'string' &&
    requestId.length <= 200 &&
    optionId.length <= 200
    ? { requestId, optionId }
    : null
}

let discovery: { requestId: number; notification: Notification } | null = null
/** The request last notified, which its later events do not notify again. */
let notifiedRequest: number | null = null

/**
 * A device of the account asks to be added: an OS notification while no main app window is
 * focused, whose click shows the window that asks the owner. It goes once the request ends.
 */
export function notifyDiscovery(
  event: DiscoveryRequestEvent,
  settings: SettingsFile,
  show: () => void,
): void {
  if (event.request.state !== 'confirm') {
    if (discovery?.requestId === event.requestId) {
      discovery.notification.close()
      discovery = null
    }
    // The remote host counts from 1 again once it restarts, which ends its open request too.
    if (notifiedRequest === event.requestId) notifiedRequest = null
    return
  }
  // The same request again, now that its device confirmed the code, is no new notice, even when
  // the first one was dismissed, failed, or already seen in a focused window.
  if (notifiedRequest === event.requestId || event.request.approved) return
  notifiedRequest = event.requestId
  if (focusedAppWindow()) {
    playScenarioSound('approval', settings, { focused: true })
    return
  }
  playScenarioSound('approval', settings, { focused: false })
  if (!Notification.isSupported()) return
  discovery?.notification.close()
  const notification = new Notification({
    title: t('notifications.discoveryTitle'),
    body: t('notifications.discoveryBody', { name: event.request.device.name }),
    silent: true,
  })
  const forget = (): void => {
    if (discovery?.notification === notification) discovery = null
  }
  notification.on('click', () => {
    forget()
    show()
  })
  notification.on('close', forget)
  notification.on('failed', (_, error) => {
    forget()
    log.warn(`Notification failed: ${error}`)
  })
  discovery = { requestId: event.requestId, notification }
  notification.show()
}

/**
 * A device joined this computer: an OS notification, focused or not, with Remove; Remove and its
 * click both do `ask`, the device's page with its remove confirmation, as removing asks first.
 */
export function notifyJoined(
  device: { id: string; name: string },
  hostName: string,
  settings: SettingsFile,
  ask: () => void,
): void {
  playScenarioSound('turnEnded', settings, { focused: appFocused() })
  if (!Notification.isSupported()) return
  const key = `joined:${device.id}`
  shown.get(key)?.close()
  const notification = new Notification({
    title: t('notifications.joinedTitle', { name: device.name, host: hostName }),
    body: t('notifications.joinedBody'),
    silent: true,
    actions: [{ type: 'button' as const, text: t('notifications.remove') }],
  })
  const forget = (): void => {
    if (shown.get(key) === notification) shown.delete(key)
  }
  notification.on('click', () => {
    forget()
    ask()
  })
  notification.on('action', () => {
    forget()
    ask()
  })
  notification.on('close', forget)
  notification.on('failed', (_, error) => {
    forget()
    log.warn(`Notification failed: ${error}`)
  })
  shown.set(key, notification)
  notification.show()
}

/**
 * A notice of Kettu's own, such as its update, as an OS notification while no main app window is
 * focused; a newer one of the same key replaces it, and its click does `open`.
 */
export function notifyNotice(
  key: string,
  words: { title: string; body: string },
  settings: SettingsFile,
  open: () => void,
): void {
  if (focusedAppWindow()) {
    playScenarioSound('turnEnded', settings, { focused: true })
    return
  }
  playScenarioSound('turnEnded', settings, { focused: false })
  if (!Notification.isSupported()) return
  shown.get(key)?.close()
  const notification = new Notification({ ...words, silent: true })
  const forget = (): void => {
    if (shown.get(key) === notification) shown.delete(key)
  }
  notification.on('click', () => {
    forget()
    open()
  })
  notification.on('close', forget)
  notification.on('failed', (_, error) => {
    forget()
    log.warn(`Notification failed: ${error}`)
  })
  shown.set(key, notification)
  notification.show()
}

/**
 * A plugin's notification, under its name, shown focused or not since nothing in the window says
 * it; null while the user keeps plugins' notifications, or those of its kind, away.
 */
export function notifyPlugin(
  words: PluginNoticeWords,
  settings: SettingsFile,
  done: { clicked(): void; closed(): void },
): Notification | null {
  const focused = appFocused()
  const how = pluginNoticeShown(settings, words.kind, focused)
  if (!how) return null
  if (how.sound === undefined) playScenarioSound('turnEnded', settings, { focused })
  else playOwnSound(how.sound, settings, focused)
  const { plugin, title, body } = words
  const notification = new Notification({
    title: t('notifications.fromPlugin', { plugin, title }),
    body,
    silent: true,
  })
  notification.on('click', done.clicked)
  notification.on('close', done.closed)
  notification.on('failed', (_, error) => {
    done.closed()
    log.warn(`Notification failed: ${error}`)
  })
  notification.show()
  return notification
}

/** How long a plan limit notice another host also says counts as the same one. */
const REPEAT_MS = 30 * 60_000

/**
 * Every host signed in to an account says its plan limit notices, and two agents may share an
 * account across hosts; this computer says each window's notice once.
 */
export class RepeatedNotices {
  private readonly seen = new Map<string, number>()

  repeated(message: HostAttention, now = Date.now()): boolean {
    if (message.kind !== 'plan-limit' || typeof message.key !== 'string') return false
    for (const [key, at] of this.seen) if (now - at >= REPEAT_MS) this.seen.delete(key)
    const key = `${message.key}:${message.level}`
    if (this.seen.has(key)) return true
    this.seen.set(key, now)
    return false
  }
}

/** A sample from Settings › Notifications, shown even while a window is focused. */
export function notifyTest(settings: SettingsFile): boolean {
  if (!Notification.isSupported()) return false
  const target = resolveTestNotificationSoundTarget(settings.notifications)
  if (target) void previewNotificationSound(target.preset, target.scenario)
  const notification = new Notification({
    title: t('notifications.testTitle'),
    body: t('notifications.testBody'),
    silent: true,
  })
  notification.on('failed', (_, error) => log.warn(`Test notification failed: ${error}`))
  notification.show()
  return true
}
