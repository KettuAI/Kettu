import { describe, expect, it } from 'vitest'
import {
  NOTIFICATION_SOUND_PRESETS,
  NOTIFICATION_SOUND_SCENARIOS,
} from '@shared/notification-sounds'
import { THEME_MIX_PARTS } from '@shared/themes'
import { TRAY_WIDGET_CATALOG } from '@shared/tray-widgets'
import { USER_FONT_KEYS } from '@shared/user-fonts'
import { CUSTOM_MODEL_TIERS } from '@shared/workflow'
import { settingFields, validateSettingsPatch } from '../settings-schema'
import { CLIENT_PREFS_KEYS, PORTABLE_SETTINGS_KEYS } from './provider'
import { SPLIT_SETTINGS, withoutSplitParts } from './split-settings'

const HOW_TO_FIX = `

A synced setting takes other values than the table in this test says.
- A setting that is new since the last release: add its line.
- A setting that is already released: do NOT just change its line. Released versions refuse a field
  or value they do not know, and every other setting that arrives with it, so their sync stops.
  Give the new part a key of its own in SPLIT_SETTINGS (split-settings.ts) and in
  PORTABLE_SETTINGS_KEYS, or keep it on the device.
`

/** What each synced setting takes, unless that is just a switch or free text. */
const TAKES: Record<string, string> = {
  'appearance.appIcon':
    'kettu ink paper orange-flat ink-sheets paper-sheets origami-kettu origami-warm origami-orange origami-ink origami-paper origami-night origami-sage origami-indigo origami-rose',
  'appearance.codeSize': '10 20',
  'appearance.conversationWidth': 'standard wide',
  'appearance.effortStyle': 'morph vernier spectrum harmonic classic',
  'appearance.fonts': 'ui prose code uiCjk proseCjk codeCjk',
  'appearance.modelLine': 'model effort source nearest full',
  'appearance.projectSort': 'manual activity',
  'appearance.reduceMotion': 'system always',
  'appearance.sidebarArrangement': 'byHost flat',
  'appearance.sidebarHidden': 'overview artifacts routines marketplace usage remoteDesktop',
  'appearance.sidebarOrder': 'overview artifacts routines marketplace usage remoteDesktop',
  'appearance.sidebarStyle': 'classic activity',
  'appearance.textSize': '12 22',
  'appearance.theme': 'system light dark',
  'appearance.themeMix': 'backgrounds fileIcons sounds code',
  'appearance.thisComputerName': 'thisComputer systemName',
  'appearance.trayWidgets':
    'new-session:4x1/2x1/1x1 open-kettu:2x1/1x1 pages:4x1 remote:2x1/1x1 island:1x1/2x1 sound:1x1/2x1 prevent-sleep:2x1/1x1 theme:1x1/2x1 usage:4x2/2x2/4x1 limits:4x2/4x2-bars/4x1 routines:4x1/2x1',
  'appearance.zoom': '50 200',
  'bots.allowAgentHandoff': 'on off',
  'bots.archivedWorkRetentionDays': 'null 1 365',
  'bots.excludeArchivedWorkFromSearch': 'on off',
  'bots.maxConcurrent': 'null 1 50',
  'browser.defaultEngine': 'builtin autoconnect extension',
  'browser.idleDetach': 'immediate 60s 5m manual',
  'general.archiveInactiveDays': 'null 7 14 30 90',
  'general.defaultAgent': 'null',
  'general.defaultAgentUnset': 'last ask',
  'general.language': 'system en zh-CN',
  'general.lightModel': 'mode small mode session',
  'general.newSessionList': 'sessions artifacts off',
  'general.replyCards': 'auto ask off',
  'general.runningSend': 'queue steer',
  'general.sendKey': 'enter mod-enter',
  'general.sessionTitleConstraints': '500',
  'general.thinkingTranslationModel': 'mode follow',
  'git.autoFixMaxFailures': '1 20',
  'git.newSessionWorkspace': 'local worktree remember',
  'idleSessions.inView': '5 15 30 60',
  'idleSessions.limit': 'null 1 2 3 5',
  'idleSessions.outOfView': '1 5 15 30 60',
  'idleSessions.release': 'auto custom never',
  'notifications.soundTiming': 'background always',
  'notifications.sounds': 'approval turnEnded bot subtask error none glass pop tink chime basso',
  'notifications.toastDuration': '6s 15s 30s manual',
  'startedSessions.reports': 'null 1 100',
  'startedSessions.unarchived': 'null 1 100',
  'startedSessions.working': 'null 1 100',
  'terminal.fontSize': '9 24',
  'thread.autoExpandDepth': 'groups details full',
  'thread.autoExpandTools': 'none failed all',
  'thread.openLinksIn': 'browser session ask',
  'thread.questionLayout': 'steps all',
  'thread.thoughtExpand': 'collapsed expanded',
  'updates.automatic': 'download restart notify off',
  'updates.source': 'auto github',
  'usage.indicators': 'context quota reset',
  'usage.limits': 'used left',
  'usage.sidebar': 'today cost limit off',
  'usage.tokenUnit': 'locale kmb',
  'usage.turnDisplay': 'cost tokens both',
  'workflow.customModelTiers': 'fast balanced strong',
  'workflow.defaultStepAgent': 'mode auto mode session',
  'workflow.maxWorkingSteps': '1 2 3 4 5 6 7 8 9 10 11 12',
}

/** What the validator does not name when it refuses a value. */
const UNNAMED: Record<string, string> = {
  'appearance.themeMix': THEME_MIX_PARTS.join(' '),
  'appearance.fonts': USER_FONT_KEYS.join(' '),
  'appearance.trayWidgets': TRAY_WIDGET_CATALOG.map(
    ({ kind, sizes }) => `${kind}:${sizes.join('/')}`,
  ).join(' '),
  'workflow.customModelTiers': CUSTOM_MODEL_TIERS.join(' '),
  'notifications.sounds': [...NOTIFICATION_SOUND_SCENARIOS, ...NOTIFICATION_SOUND_PRESETS].join(
    ' ',
  ),
}

/** The values and limits the validator names when it refuses one. */
function namedValues(key: string): string {
  const [section, name] = key.split('.') as [string, string | undefined]
  const refused = { '?': 0 }
  try {
    validateSettingsPatch({ [section]: name === undefined ? refused : { [name]: refused } })
  } catch (error) {
    const message = (error as Error).message.replace(/"([^"]+)"/, (all, path: string) =>
      path.startsWith(key) ? '' : all,
    )
    return (message.match(/"[^"]+"|\bnull\b|\b\d+\b/g) ?? [])
      .map((value) => value.replaceAll('"', ''))
      .filter((value) => value !== '?' && !Object.hasOwn(SPLIT_SETTINGS, `${key}.${value}`))
      .filter((value) => withoutSplitParts(key, value) !== undefined)
      .join(' ')
  }
  throw new Error(`"${key}" takes anything`)
}

describe('synced settings and released versions (#9593)', () => {
  it('adds nothing to a released setting that released versions refuse', () => {
    const takes: Record<string, string> = {}
    for (const key of PORTABLE_SETTINGS_KEYS) {
      // Read leniently by every version, not through the settings validator.
      if (key === 'memory.providers' || Object.hasOwn(SPLIT_SETTINGS, key)) continue
      const fields = key.includes('.') ? [] : settingFields(key)
      for (const name of fields) {
        const path = `${key}.${name}`
        if (!Object.hasOwn(SPLIT_SETTINGS, path)) takes[path] = namedValues(path) || 'on off'
      }
      const values = UNNAMED[key] ?? (fields.length > 0 ? '' : namedValues(key))
      if (values) takes[key] = values
    }
    expect(takes, HOW_TO_FIX).toEqual(TAKES)
  })

  it('syncs every split part, and in the settings only', () => {
    for (const key of Object.keys(SPLIT_SETTINGS)) expect(PORTABLE_SETTINGS_KEYS).toContain(key)
    // 0.1.96 sends the client preferences back without a key it does not know, without end.
    expect(CLIENT_PREFS_KEYS).toHaveLength(16)
  })
})
