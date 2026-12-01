import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerSetupStep } from '@shared/computer-use'
import enSession from '@shared/locales/en/session.json'
import type { ComputerSetupEntry as ComputerSetupThreadEntry } from '@shared/thread'
import { onHost } from '@renderer/lib/host-paths'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

interface CapturedApprovalCard {
  title: string
  approveLabel: string
  onApprove: () => void | Promise<void>
}

const state = vi.hoisted(() => ({
  entry: null as ComputerSetupThreadEntry | null,
  projectPath: '',
  lastCard: null as CapturedApprovalCard | null,
  hostRequest: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  localSettingsUpdate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: ({ icon }: { icon: unknown }) =>
    createElement('span', { 'data-icon': String(icon) }),
}))

vi.mock('@renderer/components/affect/approval-card', () => ({
  ApprovalCard: (props: {
    title: string
    approveLabel: string
    onApprove: () => void | Promise<void>
    preview?: ReactNode
  }) => {
    state.lastCard = {
      title: props.title,
      approveLabel: props.approveLabel,
      onApprove: props.onApprove,
    }
    return createElement(
      'div',
      { 'data-card-title': props.title },
      createElement('button', { type: 'button' }, props.approveLabel),
      props.preview ?? null,
    )
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
  isWindows: false,
  platform: 'darwin',
}))

vi.mock('@renderer/stores/hosts', () => ({
  useOtherHost: (hostId: string | null) =>
    hostId ? { id: hostId, name: 'Studio Mac', platform: 'darwin' } : null,
}))

vi.mock('@renderer/stores/web-host', () => ({
  useWebHostStore: (selector: (s: { host: null }) => unknown) => selector({ host: null }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (
    selector: (s: { byId: Record<string, { projectPath: string }> }) => unknown,
  ) => selector({ byId: { 's-remote': { projectPath: state.projectPath } } }),
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: {
    getState: () => ({
      update: state.localSettingsUpdate,
    }),
  },
}))

vi.mock('../use-thread', () => ({
  useEntry: () => state.entry,
  useEntryAnimation: () => '',
}))

describe('ComputerSetupEntry remote enablement', () => {
  const i18n = i18next.createInstance()

  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { session: enSession } },
      interpolation: { escapeValue: false },
    })
  })

  beforeEach(() => {
    state.lastCard = null
    state.hostRequest.mockReset().mockResolvedValue({})
    state.localSettingsUpdate.mockReset().mockResolvedValue({})
    state.projectPath = onHost(REMOTE_HOST_ID, '/Users/ada/app')
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        kettu: {
          hosts: { request: state.hostRequest },
          computer: { status: vi.fn(), requestPermission: vi.fn() },
        },
      },
    })
  })

  async function renderStep(steps: ComputerSetupStep[], done: ComputerSetupStep[] = []) {
    state.entry = {
      kind: 'computer_setup',
      id: 'e-setup-1',
      requestId: 1,
      steps,
      done,
      outcome: null,
      after: null,
    }
    const { ComputerSetupEntry } = await import('./computer-setup-entry')
    return renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(ComputerSetupEntry, {
          sessionId: 's-remote',
          entryId: 'e-setup-1',
          agentName: 'Claude Code',
        }),
      ),
    )
  }

  it('allows remote clients to enable computerUse.enabled directly on the target host', async () => {
    const html = await renderStep(['enable', 'accessibility'])
    expect(html).not.toContain('data-elsewhere')
    expect(state.lastCard).not.toBeNull()

    await state.lastCard!.onApprove()
    expect(state.hostRequest).toHaveBeenCalledWith(REMOTE_HOST_ID, 'settings.update', {
      patch: { computerUse: { enabled: true } },
    })
    expect(state.localSettingsUpdate).not.toHaveBeenCalled()
  })

  it('keeps macOS system permission steps marked elsewhere on remote clients', async () => {
    const html = await renderStep(['enable', 'accessibility'], ['enable'])
    expect(html).toContain('data-elsewhere')
    expect(state.lastCard?.title).toContain('Studio Mac')
  })
})
