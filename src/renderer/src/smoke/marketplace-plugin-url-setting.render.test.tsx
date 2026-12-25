import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { InstalledKettuPlugin, PluginSetting } from '@shared/plugins'
import { PluginSettingRow } from '@renderer/features/marketplace/plugin-settings'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'

const URL_SETTING: PluginSetting = {
  key: 'endpoint',
  type: 'url',
  title: 'Endpoint URL',
}

function makePlugin(url: string): InstalledKettuPlugin {
  return {
    id: 'plugin-url-test',
    enabled: true,
    source: { kind: 'folder', path: '/plugins/demo' },
    contents: {
      name: 'Demo',
      version: '1.0.0',
      permissions: [],
      settings: [URL_SETTING],
    },
    values: { endpoint: url },
  } as unknown as InstalledKettuPlugin
}

function makeHost(initialUrl: string) {
  const putPlugin = vi.fn()
  const request = vi.fn(async (method: string, params: { value: unknown }) => {
    if (method !== 'plugins.setSetting') return {}
    const value = String(params.value ?? '')
    if (!/^https?:\/\//.test(value)) {
      throw new Error('Must be an http:// or https:// URL')
    }
    return makePlugin(value)
  })
  const useMarketplace = create(() => ({ putPlugin }))
  const scope = {
    ...LOCAL_SCOPE,
    hostId: null,
    request,
    useMarketplaceStore: useMarketplace,
  } as unknown as HostScope
  return { scope, request, putPlugin, plugin: makePlugin(initialUrl) }
}

beforeEach(() => {
  applyLanguage('en')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('keeps the typed URL and shows the error when rejected, then saves after correction', async () => {
  const host = makeHost('https://saved.example')
  render(
    <HostScopeContext.Provider value={host.scope}>
      <PluginSettingRow plugin={host.plugin} setting={URL_SETTING} />
    </HostScopeContext.Provider>,
  )

  const input = screen.getByLabelText('Endpoint URL') as HTMLInputElement
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: 'example.com/api/v1/webhook' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.blur(input)

  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('http://'))
  expect(input.value).toBe('example.com/api/v1/webhook')

  // Re-focusing to fix the typo must keep the draft rather than reverting to the saved value.
  fireEvent.focus(input)
  expect(input.value).toBe('example.com/api/v1/webhook')

  fireEvent.change(input, { target: { value: 'https://example.com/api/v1/webhook' } })
  fireEvent.blur(input)

  await waitFor(() => expect(host.putPlugin).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reverts to the saved value on Escape without submitting the rejected draft again', async () => {
  const host = makeHost('https://saved.example')
  render(
    <HostScopeContext.Provider value={host.scope}>
      <PluginSettingRow plugin={host.plugin} setting={URL_SETTING} />
    </HostScopeContext.Provider>,
  )

  const input = screen.getByLabelText('Endpoint URL') as HTMLInputElement
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: 'missing-scheme.example' } })
  fireEvent.blur(input)

  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
  expect(host.request).toHaveBeenCalledTimes(1)
  expect(input.value).toBe('missing-scheme.example')

  await act(async () => {
    fireEvent.focus(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.blur(input)
  })
  expect(input.value).toBe('https://saved.example')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(host.request).toHaveBeenCalledTimes(1)
})
