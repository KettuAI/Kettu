import { expect, it } from 'vitest'
import { settingsOn } from './settings-search-system'

const WORDS = ['Full Disk Access', 'Finder', 'Spotlight', 'notch', 'taskbar button']

it.each([
  ['linux', 'darwin', { 'Full Disk Access': ['Full Disk Access'] }],
  ['darwin', 'linux', {}],
] as const)(
  'a browser on %s finds what the %s computer it is connected to has',
  async (browser, host, found) => {
    const settings = await settingsOn(browser, host)
    settings.seed()
    settings.connect()
    expect((await settings.search(WORDS)).limited).toEqual(found)
    expect((await settings.search(['Restart Kettu'])).all['Restart Kettu']).toEqual([])
  },
  60_000,
)
