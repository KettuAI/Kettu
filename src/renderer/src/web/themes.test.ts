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
