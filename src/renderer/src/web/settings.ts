// The web client's settings. What takes effect on the host is the host's: read from it once
// connected, followed through its events and written there. The rest is this browser's own and
// stays in its localStorage, as a window's would stay with that window.

import { isInAppToastDuration } from '@shared/attention-toast'
import { sanitizeHostWorkspaces } from '@shared/host-workspaces'
import { isNotificationSoundTiming, normalizeNotificationSounds } from '@shared/notification-sounds'
import { readProjectSortMode } from '@shared/project-sort'
import {
  HOST_SETTING_KEYS,
  READ_ONLY_HOST_SETTING_KEYS,
  readOnlyHostKeys,
  splitSettingsPatch,
  withHostSettings,
  type HostAdminEvent,
  type HostSettingsPart,
} from '@shared/remote/host-admin'
import {
  DEFAULT_SETTINGS,
  isConversationWidth,
  isEffortStyle,
  isFontFamilyName,
  isTerminalFontSize,
  isTokenUnit,
  isTurnUsageDisplay,
  migrateCodeSize,
  normalizeAppIcon,
  normalizeTextSize,
  normalizeUiSize,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  normalizeToolbarSettings,
  normalizeZoom,
  readSidebarOrder,
  readSidebarArrangement,
  readSidebarPages,
  readSidebarStyle,
  readUsageIndicators,
  type SettingsFile,
  type SettingsPatch,
} from '@shared/settings'
import { readModelLine } from '@shared/model-line'
import { readPluginNoticeChoices } from '@shared/plugin-notice-choices'
import { readPluginSlotChoices } from '@shared/plugin-slot-key'
import { readTrayWidgets } from '@shared/tray-widgets'
import {
  sanitizeShortcutOverrides,
  sanitizeStopSessionShortcut,
  sanitizeToggleWindowShortcut,
} from '@shared/shortcuts'
import type { LinkState } from '@shared/remote/link'

const KEY = 'kettu.settings'

/** How long the first read waits for the host's part before it answers with the defaults. */
export const HOST_WAIT_MS = 3000

/** What the settings take from the channel: a `HostLink`, or a test's own. */
export interface SettingsLink {
  request(method: string, params: unknown): Promise<unknown>
  onAdminEvent(listener: (event: HostAdminEvent) => void): () => void
  onState(listener: (state: LinkState) => void): () => void
}

type Section = Exclude<
  keyof SettingsFile,
  | 'version'
  | 'unread'
  | 'agentRegistrationVersion'
  | 'remoteDirectVersion'
  | 'startedSessionsLimitsVersion'
  | 'usageLogsVersion'
  | 'closeSidePanelWithLastTabVersion'
  | 'projectMoves'
>

/** The keys this browser keeps, by section: every key the host does not take. */
const CLIENT_KEYS: Partial<Record<Section, readonly string[]>> = Object.fromEntries(
  (Object.keys(DEFAULT_SETTINGS) as (keyof SettingsFile)[]).flatMap((section) => {
    if (
      section === 'version' ||
      section === 'unread' ||
      section === 'agentRegistrationVersion' ||
      section === 'remoteDirectVersion' ||
      section === 'startedSessionsLimitsVersion' ||
      section === 'usageLogsVersion' ||
      section === 'closeSidePanelWithLastTabVersion' ||
      section === 'projectMoves' ||
      section === 'hostWorkspaces'
    ) {
      return []
    }
    const host = (HOST_SETTING_KEYS as Partial<Record<Section, 'all' | readonly string[]>>)[section]
    if (host === 'all') return []
    const readOnly = (
      READ_ONLY_HOST_SETTING_KEYS as Partial<Record<Section, 'all' | readonly string[]>>
    )[section]
    if (readOnly === 'all') return []
    const defaultKeys = Object.keys(DEFAULT_SETTINGS[section])
    if (section === 'terminal') defaultKeys.push('fontFamily')
    const keys = defaultKeys.filter((key) => !host?.includes(key) && !readOnly?.includes(key))
    return keys.length > 0 ? [[section, keys]] : []
  }),
)

export class WebSettings {
  /** This browser's part, over the defaults; the host's keys stay at theirs. */
  private client: SettingsFile
  private host: HostSettingsPart | null = null
  private link: SettingsLink | null = null
  /** Whether a read stops waiting for the host's part: it came, failed, or was waited for. */
  private settled = false
  private readonly waiters: (() => void)[] = []
  private readonly listeners = new Set<(settings: SettingsFile) => void>()

  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null,
    private readonly wait = HOST_WAIT_MS,
  ) {
    const stored = readStored(storage)
    this.client = merge(DEFAULT_SETTINGS, stored ?? {})
    // Closing the last tab in the side panel now collapses the panel by default. Stored browser
    // settings from before this change turn it on once; turning it off again stays persisted.
    if (stored !== null && stored.closeSidePanelWithLastTabVersion !== 1) {
      this.client = {
        ...this.client,
        appearance: { ...this.client.appearance, closeSidePanelWithLastTab: true },
        closeSidePanelWithLastTabVersion: 1,
      }
      try {
        storage?.setItem(KEY, JSON.stringify(clientPart(this.client)))
      } catch {
        // Private browsing or a full quota: the change holds until the page closes.
      }
    }
  }

  /**
   * Takes the host's part over `link` from now on: read at each connection, since changes made
   * while away are not sent again, and followed through the host's events in between.
   */
  attach(link: SettingsLink): void {
    if (this.link) return
    this.link = link
    link.onAdminEvent((event) => {
      if (event.type === 'settings.changed') this.takeHost(event.settings)
    })
    link.onState((state) => {
      if (state.kind === 'connected') void this.read(link)
      else if (state.kind === 'stopped') this.settle()
    })
  }

  /**
   * The whole file. Once connected to a host, the first read waits a while for the host's part
   * and then answers with what it has; a part that comes later is told to `onChanged`.
   */
  async get(): Promise<SettingsFile> {
    if (this.link && !this.settled) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => this.settle(), this.wait)
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    return this.current()
  }

  /** The file as it stands now, with the defaults for the host's part until it comes. */
  current(): SettingsFile {
    return this.host ? withHostSettings(this.client, this.host) : this.client
  }

  /**
   * Writes the host's part of `patch` on the host first, and only once it took it, this
   * browser's part, so a refused change leaves nothing half done.
   */
  async update(patch: SettingsPatch): Promise<SettingsFile> {
    const webRemoteAdmin = this.host?.remote?.webRemoteAdmin === true
    const readOnly = readOnlyHostKeys(patch as Record<string, unknown>, { webRemoteAdmin })
    if (readOnly.length > 0) {
      throw new Error(`Only the host itself can change these settings: ${readOnly.join(', ')}`)
    }
    const { host, client } = splitSettingsPatch(patch, { webRemoteAdmin })
    if (host) {
      if (!this.link) throw new Error('This page is not connected to the host')
      this.host = (await this.link.request('settings.update', { patch: host })) as HostSettingsPart
      this.settle()
    }
    if (client) {
      this.client = merge(this.client, client)
      try {
        this.storage?.setItem(KEY, JSON.stringify(clientPart(this.client)))
      } catch {
        // Private browsing or a full quota: the change holds until the page closes.
      }
    }
    return this.changed()
  }

  /** The host's part as a call answered it, such as choosing a program there. */
  takeHost(part: HostSettingsPart): void {
    const same = this.host !== null && JSON.stringify(this.host) === JSON.stringify(part)
    this.host = part
    this.settle()
    if (!same) this.changed()
  }

  onChanged(listener: (settings: SettingsFile) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private async read(link: SettingsLink): Promise<void> {
    try {
      this.takeHost((await link.request('settings.get', undefined)) as HostSettingsPart)
    } catch (error) {
      console.error("Could not read the host's settings", error)
      this.settle()
    }
  }

  private settle(): void {
    this.settled = true
    for (const done of this.waiters.splice(0)) done()
  }

  private changed(): SettingsFile {
    const file = this.current()
    for (const listener of this.listeners) listener(file)
    return file
  }
}

type StoredWebSettings = SettingsPatch & { closeSidePanelWithLastTabVersion?: unknown }

function readStored(storage: Pick<Storage, 'getItem'> | null): StoredWebSettings | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(KEY) ?? 'null')
    return typeof value === 'object' && value !== null ? (value as StoredWebSettings) : null
  } catch {
    return null
  }
}

/** What this browser stores: its own keys of each section. */
function clientPart(settings: SettingsFile): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      Object.entries(CLIENT_KEYS).map(([section, keys]) => {
        const values = settings[section as Section] as Record<string, unknown>
        return [
          section,
          Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]])),
        ]
      }),
    ),
    closeSidePanelWithLastTabVersion: 1,
    hostWorkspaces: settings.hostWorkspaces,
  }
}

/**
 * `patch` over `settings` for this browser's keys, each value kept only where it has the type
 * the default has, since what was stored may come from an older build.
 */
function merge(settings: SettingsFile, patch: SettingsPatch): SettingsFile {
  const next = { ...settings }
  for (const [section, keys] of Object.entries(CLIENT_KEYS) as [Section, readonly string[]][]) {
    const given = (patch as Record<string, unknown>)[section]
    if (typeof given !== 'object' || given === null) continue
    const defaults = DEFAULT_SETTINGS[section] as Record<string, unknown>
    const merged: Record<string, unknown> = { ...settings[section] }
    for (const [key, value] of Object.entries(given)) {
      if (!keys.includes(key)) continue
      if (section === 'terminal' && key === 'fontFamily') {
        if (value === null) delete merged[key]
        else if (typeof value === 'string' && isFontFamilyName(value)) merged[key] = value
        continue
      }
      const fallback = defaults[key]
      // A null default, as the default agent's, takes an id in its place.
      if (fallback === null) {
        if (value === null || typeof value === 'string') merged[key] = value
      } else if (typeof value === typeof fallback) merged[key] = value
    }
    ;(next as Record<string, unknown>)[section] = merged
  }
  const rawAppearance =
    typeof patch.appearance === 'object' && patch.appearance !== null
      ? (patch.appearance as Record<string, unknown>)
      : null
  const toolbar =
    rawAppearance &&
    ('toolbarLeft' in rawAppearance ||
      'toolbarRight' in rawAppearance ||
      'toolbarHidden' in rawAppearance)
      ? normalizeToolbarSettings(
          'toolbarLeft' in rawAppearance
            ? rawAppearance.toolbarLeft
            : settings.appearance.toolbarLeft,
          'toolbarRight' in rawAppearance
            ? rawAppearance.toolbarRight
            : settings.appearance.toolbarRight,
          'toolbarHidden' in rawAppearance
            ? rawAppearance.toolbarHidden
            : settings.appearance.toolbarHidden,
        )
      : normalizeToolbarSettings(
          next.appearance.toolbarLeft,
          next.appearance.toolbarRight,
          next.appearance.toolbarHidden,
        )
  next.appearance = {
    ...next.appearance,
    appIcon: normalizeAppIcon(next.appearance.appIcon) ?? DEFAULT_SETTINGS.appearance.appIcon,
    macSyncAppBundleIcon:
      typeof next.appearance.macSyncAppBundleIcon === 'boolean'
        ? next.appearance.macSyncAppBundleIcon
        : DEFAULT_SETTINGS.appearance.macSyncAppBundleIcon,
    trayIconStyle:
      next.appearance.trayIconStyle === null
        ? null
        : (normalizeTrayIconStyle(next.appearance.trayIconStyle) ?? null),
    trayIconColor:
      normalizeTrayIconColor(next.appearance.trayIconColor) ??
      DEFAULT_SETTINGS.appearance.trayIconColor,
    effortStyle: isEffortStyle(next.appearance.effortStyle)
      ? next.appearance.effortStyle
      : DEFAULT_SETTINGS.appearance.effortStyle,
    modelLine: readModelLine(next.appearance.modelLine),
    uiSize: normalizeUiSize(next.appearance.uiSize) ?? DEFAULT_SETTINGS.appearance.uiSize,
    textSize:
      normalizeTextSize(
        rawAppearance && 'textSize' in rawAppearance
          ? rawAppearance.textSize
          : next.appearance.textSize,
      ) ?? DEFAULT_SETTINGS.appearance.textSize,
    codeSize:
      migrateCodeSize(
        rawAppearance && 'codeSize' in rawAppearance
          ? rawAppearance.codeSize
          : next.appearance.codeSize,
      ) ?? DEFAULT_SETTINGS.appearance.codeSize,
    zoom:
      normalizeZoom(
        rawAppearance && 'zoom' in rawAppearance ? rawAppearance.zoom : next.appearance.zoom,
      ) ?? DEFAULT_SETTINGS.appearance.zoom,
    conversationWidth: isConversationWidth(next.appearance.conversationWidth)
      ? next.appearance.conversationWidth
      : DEFAULT_SETTINGS.appearance.conversationWidth,
    sidebarStyle: readSidebarStyle(next.appearance.sidebarStyle),
    sidebarArrangement: readSidebarArrangement(next.appearance.sidebarArrangement),
    projectSort: readProjectSortMode(next.appearance.projectSort),
    sidebarOrder: readSidebarOrder(next.appearance.sidebarOrder),
    sidebarHidden: readSidebarPages(next.appearance.sidebarHidden),
    pluginSlots: readPluginSlotChoices(next.appearance.pluginSlots),
    ...toolbar,
    trayWidgets: readTrayWidgets(next.appearance.trayWidgets),
  }
  next.terminal = {
    ...next.terminal,
    fontSize: isTerminalFontSize(next.terminal.fontSize)
      ? next.terminal.fontSize
      : DEFAULT_SETTINGS.terminal.fontSize,
  }
  next.usage = {
    ...next.usage,
    tokenUnit: isTokenUnit(next.usage.tokenUnit)
      ? next.usage.tokenUnit
      : DEFAULT_SETTINGS.usage.tokenUnit,
    turnDisplay: isTurnUsageDisplay(next.usage.turnDisplay)
      ? next.usage.turnDisplay
      : DEFAULT_SETTINGS.usage.turnDisplay,
    indicators: readUsageIndicators(next.usage.indicators),
  }
  const givenSounds =
    typeof patch.notifications?.sounds === 'object' &&
    patch.notifications.sounds !== null &&
    !Array.isArray(patch.notifications.sounds)
      ? patch.notifications.sounds
      : undefined
  next.notifications = {
    ...next.notifications,
    soundTiming: isNotificationSoundTiming(next.notifications.soundTiming)
      ? next.notifications.soundTiming
      : DEFAULT_SETTINGS.notifications.soundTiming,
    toastDuration: isInAppToastDuration(next.notifications.toastDuration)
      ? next.notifications.toastDuration
      : DEFAULT_SETTINGS.notifications.toastDuration,
    pluginKinds: readPluginNoticeChoices(next.notifications.pluginKinds),
    sounds: normalizeNotificationSounds(
      givenSounds
        ? { ...settings.notifications.sounds, ...givenSounds }
        : settings.notifications.sounds,
    ),
  }
  const givenOverrides =
    typeof patch.shortcuts?.overrides === 'object' &&
    patch.shortcuts.overrides !== null &&
    !Array.isArray(patch.shortcuts.overrides)
      ? patch.shortcuts.overrides
      : settings.shortcuts.overrides
  const givenToggleWindow =
    typeof patch.shortcuts?.toggleWindow === 'string'
      ? patch.shortcuts.toggleWindow
      : settings.shortcuts.toggleWindow
  const givenStopSession =
    typeof patch.shortcuts?.stopSession === 'string'
      ? patch.shortcuts.stopSession
      : settings.shortcuts.stopSession
  next.shortcuts = {
    overrides: sanitizeShortcutOverrides(givenOverrides),
    toggleWindow: sanitizeToggleWindowShortcut(givenToggleWindow),
    // A browser captures no screen, so these stay as they are.
    captureArea: settings.shortcuts.captureArea,
    captureAreaGlobal: settings.shortcuts.captureAreaGlobal,
    stopSession: sanitizeStopSessionShortcut(givenStopSession),
  }
  next.hostWorkspaces = sanitizeHostWorkspaces(
    patch.hostWorkspaces !== undefined ? patch.hostWorkspaces : settings.hostWorkspaces,
  )
  return next
}
