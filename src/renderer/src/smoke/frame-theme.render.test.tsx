// A page in a frame shares no style with the window, so each change of theme has to reach it.

import { act } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import { readFrameTheme } from '@renderer/lib/frame-theme'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import { receiveThemes } from '@renderer/stores/themes'

const dark = (id: string, color: string): InstalledTheme => ({
  id,
  theme: { name: id, dark: { colors: { 'bg-app': color } } } as InstalledTheme['theme'],
  ignored: [],
})

async function choose(chosen: string): Promise<void> {
  const installed = [dark('night', '#101010'), dark('dusk', '#202030')]
  await act(async () => receiveThemes({ installed, chosen, failed: null }))
}

afterEach(async () => {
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
