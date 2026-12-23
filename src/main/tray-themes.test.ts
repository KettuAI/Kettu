import { expect, it } from 'vitest'
import type { ThemeComponentSource } from '@shared/theme-components/files'
import { readPanelComponents } from './tray-themes'

const part = (id: ThemeComponentSource['id']): ThemeComponentSource => ({
  id,
  html: '<b/>',
  css: '',
})

it("gives the menu bar panel its own parts of a theme in use, and nothing of another's", async () => {
  const asked: string[] = []
  const themes = {
    readComponents: async (id: string) => {
      asked.push(id)
      return [part('tray.widget'), part('composer.foot'), part('usage.limits')]
    },
  }
  const allowed = new Set(['shown'])
  const ids = (parts: ThemeComponentSource[]) => parts.map(({ id }) => id)
  expect(ids(await readPanelComponents('shown', allowed, themes))).toEqual([
    'tray.widget',
    'usage.limits',
  ])
  expect(await readPanelComponents('other', allowed, themes)).toEqual([])
  // Safe mode allows none.
  expect(await readPanelComponents('shown', new Set(), themes)).toEqual([])
  expect(asked).toEqual(['shown'])
})
