import { describe, expect, it } from 'vitest'
import { CATALOG, type CatalogContext, type SettingId } from './settings-catalog'
import { closedSetting, pluginAccess } from './settings-plugins'

const ROWS = Object.keys(CATALOG) as SettingId[]
const rows = (which: (id: SettingId) => boolean): SettingId[] => ROWS.filter(which)

/**
 * The rows that ask the user when an agent changes them and that a plugin may still change: what
 * they decide is where memories are kept and what an idle session costs, not who may do what.
 */
const OPEN_ON_PURPOSE: SettingId[] = [
  'advanced.scratch-session-subdirs',
  'agents.idle-compact',
  'memory.defaultBackend',
  'memory.layerOverrides.bot',
  'memory.layerOverrides.global',
  'memory.layerOverrides.project',
]

describe('what a plugin may do with the settings', () => {
  it('is said by every row that asks the user', () => {
    const asks = rows((id) => ['ask', 'raise'].includes(CATALOG[id].access ?? ''))
    expect(asks.length).toBeGreaterThan(OPEN_ON_PURPOSE.length)
    expect(asks.filter((id) => CATALOG[id].plugins === undefined)).toEqual([])
    expect(asks.filter((id) => CATALOG[id].plugins === 'open').sort()).toEqual(OPEN_ON_PURPOSE)
    // One that forgets to say is closed.
    expect(pluginAccess({ ...CATALOG['agents.idle-compact'], plugins: undefined })).toBe('closed')
  })

  it('is nothing for who reaches this computer, what Kettu asks, and what plugins may do', () => {
    const closed = rows((id) => closedSetting(CATALOG[id]) !== null)
    // Whatever Remote gets, a plugin does not change it.
    const remote = rows((id) => id.startsWith('remote.') && CATALOG[id].access !== undefined)
    expect(closed).toEqual(
      expect.arrayContaining([
        ...remote,
        'hosts.others',
        'general.strict-permissions',
        'general.agent-passwords',
        'browser.default-engine',
        'browser.isolate-tabs',
        'browser.confirm-links',
        'computer-use.enabled',
        'computer-use.pause-on-use',
        'agents.pi-permission-modes',
        'general.marketplace-catalog',
        'about.source',
      ]),
    )
    expect(remote).toEqual(
      expect.arrayContaining(['remote.remote', 'remote.direct', 'remote.relay']),
    )
    expect(rows((id) => closedSetting(CATALOG[id]) === 'plugins').sort()).toEqual([
      'plugins.choice',
      'plugins.path',
      'plugins.secret',
      'plugins.switch',
      'plugins.text',
    ])
    // A folder in a setting opens to its plugin, so only the user picks one, and no agent.
    expect(CATALOG['plugins.path'].access).toBeUndefined()
  })

  it('is a start mode no wider than Auto, one Kettu knows', () => {
    const ctx = {
      agents: [
        { id: 'claude-code', name: 'Claude Code', harnessId: 'claude-code' },
        { id: 'opencode', name: 'OpenCode', harnessId: 'opencode' },
      ],
    } as unknown as CatalogContext
    const limit = pluginAccess(CATALOG['agents.start-mode'])
    if (typeof limit !== 'object') throw new Error('The start mode has no limit')
    const may = (agent: string, mode: string | null) => limit.allows(mode, ctx, agent)
    expect(['plan', 'default', 'acceptEdits', 'auto'].every((m) => may('claude-code', m))).toBe(
      true,
    )
    expect(may('claude-code', 'bypassPermissions')).toBe(false)
    // The agent's own default, a mode Kettu cannot place and an agent it does not know.
    expect(may('claude-code', null)).toBe(false)
    expect(may('claude-code', 'yolo')).toBe(false)
    expect(may('opencode', 'build')).toBe(false)
    expect(may('gone', 'auto')).toBe(false)
  })
})
