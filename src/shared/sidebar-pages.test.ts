import { describe, expect, it } from 'vitest'
import { pluginSlotKey } from './plugin-slot-key'
import { PLUGIN_SLOT_ENTRY_ID } from './plugin-slots'
import { PLUGIN_ID } from './plugins'
import {
  disambiguateSidebarPluginEntries,
  fullSidebarOrder,
  isDefaultSidebar,
  isPluginSidebarPage,
  isSidebarOrder,
  isSidebarPageList,
  readSidebarOrder,
  SIDEBAR_PAGES,
} from './sidebar-pages'

const BOARD = pluginSlotKey('p0123456789ab', 'board')
const NOTES = pluginSlotKey('p0123456789ab', 'notes')

describe('the order of the sidebar’s pages', () => {
  it('names a plugin’s page by a plugin and an entry a manifest may have', () => {
    expect(isPluginSidebarPage(BOARD)).toBe(true)
    const [plugin, entry] = BOARD.split('/')
    expect(PLUGIN_ID.test(plugin!)).toBe(true)
    expect(PLUGIN_SLOT_ENTRY_ID.test(entry!)).toBe(true)
    for (const bad of ['board', 'p0123456789ab/', 'p0123456789ab/a/b', 'p0123456789ab/../x', 7]) {
      expect(isPluginSidebarPage(bad)).toBe(false)
    }
  })

  it('keeps an order made before plugins had pages as it was', () => {
    const order = ['usage', 'marketplace', 'overview', 'routines', 'artifacts', 'remoteDesktop']
    expect(readSidebarOrder(order)).toEqual(order)
    expect(isSidebarOrder(order)).toBe(true)
  })

  it('keeps a plugin’s page where the user put it, there or not, and loses none', () => {
    const order = ['usage', BOARD, 'overview', 'artifacts', 'routines', 'marketplace']
    expect(readSidebarOrder([...order, 'remoteDesktop'])).toEqual([...order, 'remoteDesktop'])
    // One of Kettu's own that is missing comes back at its place, and the plugin's stays.
    expect(readSidebarOrder(order)).toEqual(['usage', 'remoteDesktop', ...order.slice(1)])
  })

  it('puts a page the order does not name yet at its end', () => {
    const order = readSidebarOrder([BOARD, ...SIDEBAR_PAGES])
    expect(fullSidebarOrder(order, [...SIDEBAR_PAGES, NOTES, BOARD])).toEqual([...order, NOTES])
  })

  it('takes a change with plugins’ pages, and refuses one that drops or repeats a page', () => {
    expect(isSidebarOrder([BOARD, ...SIDEBAR_PAGES])).toBe(true)
    expect(isSidebarOrder([BOARD, ...SIDEBAR_PAGES.slice(1)])).toBe(false)
    expect(isSidebarOrder([BOARD, BOARD, ...SIDEBAR_PAGES])).toBe(false)
    expect(isSidebarOrder([...SIDEBAR_PAGES, 'later-page'])).toBe(false)
    expect(isSidebarPageList([BOARD, 'usage'])).toBe(true)
    expect(isSidebarPageList([BOARD, 'newSession'])).toBe(false)
  })

  it('knows the order it first comes in', () => {
    expect(isDefaultSidebar([...SIDEBAR_PAGES], [])).toBe(true)
    expect(isDefaultSidebar([BOARD, ...SIDEBAR_PAGES], [])).toBe(false)
    expect(isDefaultSidebar([...SIDEBAR_PAGES], [BOARD])).toBe(false)
  })

  it('appends host computer names whenever multiple sidebar entries share a display name (#12219)', () => {
    expect(
      disambiguateSidebarPluginEntries([
        { label: 'Desktop Customizer', hostNames: ['This Mac'] },
        { label: 'Desktop Customizer', hostNames: ['Windows PC'] },
        { label: 'Unique Tool', hostNames: ['This Mac'] },
      ]),
    ).toEqual([
      { hostLabel: 'This Mac', title: 'Desktop Customizer (This Mac)' },
      { hostLabel: 'Windows PC', title: 'Desktop Customizer (Windows PC)' },
      {},
    ])

    // Single entry spanning multiple hosts needs no suffix; adding a second source entry disambiguates both.
    expect(
      disambiguateSidebarPluginEntries([
        { label: 'Session Summary', hostNames: ['This Mac', 'Windows PC'] },
      ]),
    ).toEqual([{}])

    expect(
      disambiguateSidebarPluginEntries([
        { label: 'Session Summary', hostNames: ['This Mac', 'Windows PC', 'This Mac'] },
        { label: 'session summary', hostNames: ['Linux Box'] },
      ]),
    ).toEqual([
      { hostLabel: 'This Mac, Windows PC', title: 'Session Summary (This Mac, Windows PC)' },
      { hostLabel: 'Linux Box', title: 'session summary (Linux Box)' },
    ])

    // Matching a built-in sidebar page label also disambiguates the plugin entry.
    expect(
      disambiguateSidebarPluginEntries(
        [{ label: 'Usage', hostNames: ['Studio'] }],
        ['Overview', 'Usage'],
      ),
    ).toEqual([{ hostLabel: 'Studio', title: 'Usage (Studio)' }])
  })
})
