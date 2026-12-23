// The Add provider dialog stays mounted between uses, so what was typed for one provider must not
// reach the next: a key goes to the addresses of the provider it was typed for and to no other.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveProviderQuotaUrl,
  type ModelProvider,
  type ProviderCreateInput,
  type ProviderPreset,
  type ProviderTestInput,
  type ProviderTestResult,
} from '@shared/providers'
import {
  AddProviderDialog,
  type AddProviderStart,
} from '@renderer/features/settings/providers/add-provider-dialog'
import { applyLanguage } from '@renderer/lib/i18n'
import { seedStores, settle } from './fixtures'

const KEY = 'fake-key-for-beta'
const ALPHA_QUOTA = 'https://quota.alpha.example/usage'

const preset = (id: string, name: string): ProviderPreset => ({
  id,
  name,
  icon: id,
  category: 'official',
  noBalanceApi: true,
  endpoints: { chat: `https://api.${id}.example/v1` },
  authKind: 'bearer',
  models: [],
})
const ALPHA = preset('alpha', 'Alpha')
const BETA = preset('beta', 'Beta')

/** The dialog over a fake host that notes every address a key is sent to. */
async function mount() {
  const sent: { host: string; key: string }[] = []
  const created: ProviderCreateInput[] = []
  const onTest = async (input: ProviderTestInput): Promise<ProviderTestResult> => {
    const endpoints = input.endpoints ?? {}
    const quota = resolveProviderQuotaUrl(input.quotaSpec, endpoints, input.baseUrl)
    const addresses = [...Object.values(endpoints), input.baseUrl, input.balanceSpec?.url, quota]
    for (const address of addresses) {
      if (address && input.apiKey) sent.push({ host: new URL(address).host, key: input.apiKey })
    }
    return { outcome: 'ok', isLocal: false, latencyMs: 1, models: [], message: null }
  }
  const onCreate = async (input: ProviderCreateInput) => {
    created.push(input)
    return {} as ModelProvider
  }
  const dialog = (open: boolean, start: AddProviderStart) => (
    <AddProviderDialog
      open={open}
      start={start}
      presets={[ALPHA, BETA]}
      onOpenChange={() => {}}
      onTest={onTest}
      onCreate={onCreate}
    />
  )
  const start: AddProviderStart = { kind: 'preset', preset: ALPHA }
  const view = render(dialog(true, start))
  await settle()
  return {
    sent,
    created,
    reopen: async (next: AddProviderStart) => {
      view.rerender(dialog(false, start))
      await settle()
      view.rerender(dialog(true, next))
      await settle()
    },
  }
}

type Mounted = Awaited<ReturnType<typeof mount>>

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element)
  })
  await settle()
}

async function changeToBeta() {
  await click(screen.getByRole('button', { name: 'Change' }))
  await click(screen.getByRole('button', { name: /Beta/ }))
}

async function typeQuotaUrl(url: string) {
  await click(screen.getByRole('button', { name: /^Advanced/ }))
  await click(screen.getByRole('button', { name: 'Plan quota query' }))
  await click(screen.getByText('Custom read-only GET URL'))
  fireEvent.change(screen.getByLabelText('Plan quota URL'), { target: { value: url } })
}

async function connectWith(key: string) {
  const field = screen.getByLabelText('API key')
  fireEvent.change(field, { target: { value: key } })
  await act(async () => {
    fireEvent.keyDown(field, { key: 'Enter' })
  })
  await settle()
}

const WAYS: [string, (dialog: Mounted) => Promise<void>][] = [
  ['changing the provider', changeToBeta],
  ['opening the dialog again', (dialog) => dialog.reopen({ kind: 'preset', preset: BETA })],
  [
    'importing a link',
    (dialog) => dialog.reopen({ kind: 'import', draft: { presetId: 'beta' }, nonce: 1 }),
  ],
]

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe.each(WAYS)('after %s', (_way, moveToBeta) => {
  it('sends the new key only to the new provider', async () => {
    const dialog = await mount()
    await typeQuotaUrl(ALPHA_QUOTA)
    await moveToBeta(dialog)
    await connectWith(KEY)
    await waitFor(() => expect(dialog.sent).not.toEqual([]))
    expect(dialog.sent).toEqual([{ host: 'api.beta.example', key: KEY }])

    await click(screen.getByRole('button', { name: 'Add Beta' }))
    expect(dialog.created).toHaveLength(1)
    expect(dialog.created[0]).toMatchObject({ presetId: 'beta', quotaSpec: null })
  })

  it('an unfinished quota address does not block adding', async () => {
    const dialog = await mount()
    await typeQuotaUrl('not an address')
    await moveToBeta(dialog)
    await connectWith(KEY)
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'Add Beta' })
    expect(add.disabled).toBe(false)
  })
})

it('drops a paste that arrives after the provider was changed', async () => {
  let paste: (text: string) => void = () => {}
  vi.spyOn(navigator.clipboard, 'readText').mockReturnValue(
    new Promise((resolve) => (paste = resolve)),
  )
  const dialog = await mount()
  await click(screen.getByRole('button', { name: 'Paste' }))
  await changeToBeta()
  await act(async () => paste(KEY))
  await settle()
  expect(dialog.sent).toEqual([])
  expect(screen.getByLabelText<HTMLInputElement>('API key').value).toBe('')
})
