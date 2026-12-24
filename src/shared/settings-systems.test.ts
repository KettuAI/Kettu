import { describe, expect, it } from 'vitest'
import { CATALOG, presentRows, type CatalogContext, type SettingId } from './settings-catalog'
import { onSystem } from './settings-systems'

const SYSTEMS = ['darwin', 'win32', 'linux'] as const
const ctx = (platform: CatalogContext['platform']): CatalogContext => ({
  platform,
  desktop: true,
  cloud: true,
  agents: [{ id: 'codex', name: 'Codex', harnessId: 'codex' }],
  harnesses: [{ id: 'codex', name: 'Codex' }],
  modes: {},
  plugins: [],
})

describe('the systems a setting is for', () => {
  it('are named by `systems` alone, which Settings reads too, never asked for in `on`', () => {
    const asks = (Object.keys(CATALOG) as SettingId[]).filter((id) => {
      const { on } = CATALOG[id]
      return on && new Set(SYSTEMS.map((system) => on(ctx(system), null))).size > 1
    })
    expect(asks).toEqual([])
  })

  it('decide the rows of each computer', () => {
    for (const system of SYSTEMS) {
      const ids = presentRows(ctx(system)).map((row) => row.id)
      expect(ids.includes('appearance.mac-sync-app-bundle-icon')).toBe(system === 'darwin')
      expect(ids.includes('general.close-window')).toBe(system !== 'darwin')
      expect(ids.includes('notifications.badge')).toBe(system !== 'linux')
      // Every window can be kept on top.
      expect(ids).toContain('appearance.toolbar-pin')
    }
  })

  it('count another Unix as Linux', () => {
    expect(onSystem({ systems: ['linux'] }, 'freebsd')).toBe(true)
    expect(onSystem({ systems: ['darwin'] }, 'freebsd')).toBe(false)
    expect(onSystem({}, 'freebsd')).toBe(true)
  })
})
