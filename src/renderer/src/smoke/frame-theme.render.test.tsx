// A page in a frame shares no style with the window, so each change of theme has to reach it.

import { act } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import { readFrameTheme } from '@renderer/lib/frame-theme'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import { onColorsChange, receiveThemes } from '@renderer/stores/themes'

const dark = (id: string, color: string, hasCss = false): InstalledTheme => ({
  id,
  theme: { name: id, dark: { colors: { 'bg-app': color } } } as InstalledTheme['theme'],
  ignored: [],
  hasCss,
})

async function choose(chosen: string): Promise<void> {
  const installed = [
    dark('night', '#101010'),
    dark('dusk', '#202030'),
    dark('styled', '#303030', true),
  ]
  await act(async () => receiveThemes({ installed, chosen, failed: null }))
}

afterEach(async () => {
  Reflect.deleteProperty(window.kettu, 'themes')
  await choose(BUILTIN_THEME_ID)
  document.documentElement.removeAttribute('data-theme')
})

it('tells a frame of another theme of the same mode, with its colors in place', async () => {
  document.documentElement.setAttribute('data-theme', 'dark')
  await choose('night')
  const seen: (string | undefined)[] = []
  const changed = vi.fn(() => void seen.push(readFrameTheme(['--bg-app']).tokens['--bg-app']))
  const stop = watchFrameTheme(changed)
  await choose('dusk')
  expect(seen.at(-1)).toBe('#202030')
  stop()
  changed.mockClear()
  await choose('night')
  expect(changed).not.toHaveBeenCalled()
})

it("tells it again once the theme's own CSS is there or gone, and only then", async () => {
  document.documentElement.setAttribute('data-theme', 'dark')
  let arrive: (css: string) => void = () => {}
  const readCss = (id: string): Promise<string | null> =>
    id === 'styled' ? new Promise((resolve) => (arrive = resolve)) : Promise.resolve(null)
  Object.defineProperty(window.kettu, 'themes', { value: { readCss }, configurable: true })
  await choose('night')
  const seen: (string | undefined)[] = []
  const stop = onColorsChange(() => {
    seen.push(readFrameTheme(['--bg-app']).tokens['--bg-app'])
  })
  await choose('styled')
  expect(seen).toEqual(['#303030'])
  await act(async () => arrive("html:root[data-theme='dark'] { --bg-app: #404050; }"))
  await vi.waitFor(() => expect(seen).toEqual(['#303030', '#404050']))

  // The old CSS is still there when the next theme's colors come.
  seen.length = 0
  await choose('dusk')
  await vi.waitFor(() => expect(seen.at(-1)).toBe('#202030'))
  expect(seen).toHaveLength(2)

  seen.length = 0
  await choose('night')
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
  expect(seen).toEqual(['#101010'])
  stop()
})
