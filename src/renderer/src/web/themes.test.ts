// Boundary tests for web client theme export validation parity with desktop ThemeStore.

import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { webThemes, type AdminCall } from './themes'

function createWebThemesHarness() {
  const currentSettings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  const downloads: { name: string; text: string }[] = []

  const admin = vi.fn(async () => {
    throw new Error('unexpected admin call')
  }) as unknown as AdminCall

  const api = webThemes({
    admin,
    onHostChanged: () => () => {},
    onConnected: () => () => {},
    settings: {
      current: () => currentSettings,
      update: async () => currentSettings,
      onChanged: () => () => {},
    },
    storage: null,
    pickFile: async () => null,
    download: (blob, name) => {
      void blob.text().then((text) => {
        downloads.push({ name, text })
      })
    },
    copyPath: async () => {},
  })

  return { api, downloads }
}

describe('webThemes standalone JSON export boundary (#8069)', () => {
  it('downloads plain standalone JSON themes with built-in code schemes', async () => {
    const { api, downloads } = createWebThemesHarness()
    const json = `${JSON.stringify(
      {
        kettuTheme: 2,
        name: 'Web Plain Theme',
        light: { code: 'github-light', colors: { 'bg-app': '#ffffff' } },
        dark: { code: 'github-dark', colors: { 'bg-app': '#111111' } },
      },
      null,
      2,
    )}\n`

    await expect(api.export(json)).resolves.toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(downloads).toEqual([{ name: 'Web Plain Theme.json', text: json }])
  })

  it('rejects single-file JSON referencing external package assets without downloading', async () => {
    const { api, downloads } = createWebThemesHarness()
    const jsonWithCodeAsset = JSON.stringify({
      kettuTheme: 2,
      name: 'Paper Serif',
      light: { code: 'assets/code-paper-light.json', colors: { 'bg-app': '#faf4e8' } },
    })

    await expect(api.export(jsonWithCodeAsset)).rejects.toThrow('Not a theme file: missing-asset')
    await expect(api.export(123 as unknown as string)).rejects.toThrow('A theme file must be text')
    expect(downloads).toEqual([])
  })
})

describe('webThemes asset access (#8823)', () => {
  it('reads only the declared previews of a theme not in use, and nothing in safe mode', async () => {
    const theme = {
      format: 2 as const,
      name: 'Atelier',
      preview: 'assets/preview.png',
      previews: { dark: 'assets/dark.png' },
    }
    const payload = { mimeType: 'image/png', dataBase64: 'AA==' }
    const settings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
    const admin = vi.fn(async (method: string) =>
      method === 'themes.get'
        ? { installed: [{ id: 'atelier', theme, ignored: [] }], failed: [] }
        : payload,
    )
    const api = webThemes({
      admin: admin as unknown as AdminCall,
      onHostChanged: () => () => {},
      onConnected: () => () => {},
      settings: {
        current: () => settings,
        update: async () => settings,
        onChanged: () => () => {},
      },
      storage: null,
      pickFile: async () => null,
      download: () => {},
      copyPath: async () => {},
    })
    await api.get({ force: true })
    const read = (id: string, asset: string) => api.readAsset!(id, asset)

    await expect(read('atelier', 'assets/preview.png')).resolves.toEqual(payload)
    await expect(read('atelier', 'assets/dark.png')).resolves.toEqual(payload)
    await expect(read('atelier', 'assets/other.png')).resolves.toBeNull()
    await expect(read('atelier', 'assets/../assets/preview.png')).resolves.toBeNull()
    await expect(read('unknown', 'assets/preview.png')).resolves.toBeNull()
    await expect(api.readCss('atelier')).resolves.toBeNull()

    await api.enterSafeMode()
    await expect(read('atelier', 'assets/preview.png')).resolves.toBeNull()
    expect(admin.mock.calls.filter(([method]) => method === 'themes.asset')).toHaveLength(2)
  })
})
