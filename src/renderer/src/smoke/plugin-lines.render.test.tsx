// A plugin's line keeps asking its script after a failure, less and less often (#10102).
import { act, cleanup, render } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePluginLines } from '@renderer/features/slots/slot-items'
import { i18n } from '@renderer/lib/i18n'
import { receivePluginItems, usePluginItemsStore } from '@renderer/stores/plugin-items'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'

const plugin = {
  pluginId: 'p',
  name: 'p',
  title: 'Build watch',
  titles: {},
  icon: null,
  revision: '1',
  views: [],
  panes: [],
  actions: [],
  missing: [],
}

let asked = 0
let languages: unknown[] = []
let down = false
let seconds = 15
let hidden = false
let shown: string[] = []

function Lines() {
  const { lines, readers } = usePluginLines('statusbar.item', null, 's1')
  useEffect(() => {
    shown = lines.map(({ item }) => item?.text ?? 'error')
  })
  return readers
}

const pass = (time: number): Promise<unknown> => act(() => vi.advanceTimersByTimeAsync(time * 1000))

function show(visible: boolean): Promise<unknown> {
  hidden = !visible
  document.dispatchEvent(new Event('visibilitychange'))
  return pass(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  asked = 0
  languages = []
  down = false
  seconds = 15
  hidden = false
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = {
    request: async (method: string, { locale }: { locale?: string }) => {
      if (method !== 'plugins.slotItems') return new Promise(() => {})
      asked += 1
      languages.push(locale)
      if (down) throw new Error('Not connected')
      return { ok: true, items: [{ text: `value ${asked}` }], refreshSeconds: seconds }
    },
  }
  const decl = { slot: 'statusbar.item', id: 'build', title: { en: 'Build' } }
  const slots = { 'statusbar.item': [{ decl, plugin, offered: false }] }
  usePluginItemsStore.setState({ byPlace: {} })
  usePluginSurfacesStore.setState({
    byHost: {
      '': { plugins: [plugin], settings: [], installed: ['p'], names: {}, slots, loaded: true },
    },
  } as never)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('goes on after a failure and keeps what it showed', async () => {
  render(<Lines />)
  await pass(0)
  expect(shown).toEqual(['value 1'])
  down = true
  await pass(15)
  expect(asked).toBe(2)
  expect(shown).toEqual(['value 1'])
  down = false
  await pass(15)
  expect(shown).toEqual(['value 3'])
})

it('waits twice as long after each failure in a row, 10 minutes at most', async () => {
  render(<Lines />)
  await pass(0)
  down = true
  await pass(15)
  for (const wait of [15, 30, 60, 120, 240, 480, 600, 600]) {
    const before = asked
    await pass(wait - 1)
    expect(asked).toBe(before)
    await pass(1)
    expect(asked).toBe(before + 1)
  }
  down = false
  await pass(600)
  const before = asked
  await pass(15)
  expect(asked).toBe(before + 1)
})

it('never asks sooner than the entry wants after a failure', async () => {
  seconds = 3_600
  render(<Lines />)
  await pass(0)
  down = true
  await pass(3_600)
  await pass(3_599)
  expect(asked).toBe(2)
  await pass(1)
  expect(asked).toBe(3)
})

it('asks nothing while the page is hidden, and once when it is back', async () => {
  render(<Lines />)
  await pass(0)
  await show(false)
  await pass(300)
  expect(asked).toBe(1)
  await show(true)
  expect(asked).toBe(2)

  down = true
  await pass(15 + 15 + 30)
  expect(asked).toBe(5)
  await show(false)
  down = false
  await show(true)
  expect(shown).toEqual(['value 6'])
  await pass(15)
  expect(asked).toBe(7)
})

it('says so when it never had an answer', async () => {
  down = true
  render(<Lines />)
  await pass(0)
  expect(shown).toEqual(['error'])
})

it('asks in the language the window shows, and never shows what was said in another', async () => {
  const place = { hostId: null, pluginId: 'p', entryId: 'build', sessionId: 's1' }
  render(<Lines />)
  await pass(0)
  expect(languages).toEqual(['en'])
  try {
    await act(() => i18n.changeLanguage('zh-CN'))
    await pass(0)
    expect(languages).toEqual(['en', 'zh-CN'])
    expect(shown).toEqual(['value 2'])
    // An answer on its way since before, then one in the new language, then what the script set.
    act(() => receivePluginItems(place, { items: [{ text: 'late' }] }, { locale: 'en' }))
    expect(shown).toEqual(['value 2'])
    act(() => receivePluginItems(place, { items: [{ text: 'new' }] }, { locale: 'zh-CN' }))
    expect(shown).toEqual(['new'])
    act(() => receivePluginItems(place, { items: [{ text: 'set' }] }))
    expect(shown).toEqual(['set'])
  } finally {
    await act(() => i18n.changeLanguage('en'))
  }
})
