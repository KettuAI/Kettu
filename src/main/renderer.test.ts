import { describe, expect, it, vi } from 'vitest'

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('./log', () => ({ createLogger: () => ({ error: vi.fn() }) }))

import { matchesRendererEntry, type RendererEntry } from './renderer'

describe('matchesRendererEntry over the app scheme', () => {
  const entry: RendererEntry = { kind: 'app', url: 'kettu-app://app/index.html' }

  it('takes the very page, whatever its fragment', () => {
    expect(matchesRendererEntry('kettu-app://app/index.html', entry)).toBe(true)
    expect(matchesRendererEntry('kettu-app://app/index.html#recovered', entry)).toBe(true)
  })

  it.each([
    'kettu-app://app/storage.html',
    'kettu-app://app/tray.html',
    'kettu-app://app/',
    'kettu-app://app/assets/../assets/index.html',
    'kettu-app://other/index.html',
    'kettu-app://app:80/index.html',
    'kettu-artifact://app/index.html',
    'https://app/index.html',
    'file:///app/index.html',
    undefined,
  ])('refuses %s', (url) => {
    expect(matchesRendererEntry(url, entry)).toBe(false)
  })
})
