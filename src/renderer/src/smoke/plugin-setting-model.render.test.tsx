// Smoke tests for #13487: plugin settings `type: "model"` picker filters out session-only harness
// models when scoped to `models.ask` and clearly flags unsupported saved values.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginSetting } from '@shared/plugin-settings'
import type { ModelProvider } from '@shared/providers'
import { ModelSetting } from '@renderer/features/marketplace/plugin-setting-model'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { seedStores, settle } from './fixtures'

const SETTING: PluginSetting = {
  key: 'summaryModel',
  type: 'model',
  title: 'Summary model',
}

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'openrouter',
    name: 'OpenRouter',
    icon: 'openrouter',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { chat: 'https://openrouter.example/v1' },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '4321' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'claude-haiku',
        name: 'Claude Haiku',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'text-embedding-3-small',
        name: 'Embedding',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 1, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function setProviders(providers: ModelProvider[]): void {
  useAgentProvidersStore.setState({
    byHost: {
      __local__: {
        providers,
        configs: {},
        loaded: true,
        loading: false,
        error: null,
      },
    },
  })
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  setProviders([])
})

afterEach(() => {
  cleanup()
})

async function openMenu(): Promise<void> {
  const trigger = screen.getByRole('button', { name: 'Summary model' })
  act(() => void fireEvent.click(trigger))
  await settle()
}

describe('Plugin ModelSetting models.ask filtering (#13487)', () => {
  it('hides session-only agents and warns on an unsupported saved agent model for models.ask plugins', async () => {
    const onCommit = vi.fn(async () => null)
    setProviders([
      makeProvider({ id: 'ready-prov', name: 'Ready API' }),
      makeProvider({ id: 'no-key-prov', name: 'Unkeyed API', key: { set: false, last4: null } }),
    ])

    render(
      <ModelSetting
        setting={SETTING}
        value={{ agent: 'antigravity', model: 'gemini-helium' }}
        onCommit={onCommit}
        pluginPermissions={['models.ask']}
      />,
    )
    await settle()

    // Inline error clearly flags the unsupported saved agent model.
    expect(screen.getByRole('alert').textContent).toMatch(/not supported/i)
    expect(screen.getByRole('button', { name: 'Summary model' }).getAttribute('aria-invalid')).toBe(
      'true',
    )

    await openMenu()

    // Ready provider is shown; unkeyed provider and session-only Agents section are omitted.
    expect(screen.getByText('Ready API')).toBeTruthy()
    expect(screen.queryByText('Unkeyed API')).toBeNull()
    expect(screen.queryByText('Agents')).toBeNull()

    // Choosing "Not set" commits null to clear the unsupported model.
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Not set' }))
    })
    await settle()
    expect(onCommit).toHaveBeenCalledWith(null)
  })

  it('shows a clear empty-provider note when no ready model provider exists for models.ask', async () => {
    render(
      <ModelSetting
        setting={SETTING}
        value={null}
        onCommit={async () => null}
        pluginPermissions={['models.ask']}
      />,
    )
    await settle()

    await openMenu()
    expect(screen.queryByText('Agents')).toBeNull()
    expect(screen.getByText(/No ready model providers/i)).toBeTruthy()
  })

  it('keeps the Agents section available for sessions.start plugins that do not use models.ask', async () => {
    render(
      <ModelSetting
        setting={SETTING}
        value={null}
        onCommit={async () => null}
        pluginPermissions={['sessions.start']}
      />,
    )
    await settle()

    await openMenu()
    expect(screen.getByText('Agents')).toBeTruthy()
  })
})
