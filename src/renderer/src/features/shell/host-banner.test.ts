import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortConnectionState } from '@shared/port-rpc'
import enCommon from '@shared/locales/en/common.json'
import enShell from '@shared/locales/en/shell.json'
import zhCommon from '@shared/locales/zh-CN/common.json'
import zhShell from '@shared/locales/zh-CN/shell.json'

const connectionState = vi.hoisted<{ agentHost: PortConnectionState }>(() => ({
  agentHost: 'connected',
}))

vi.mock('@renderer/stores/connection', () => ({
  useConnectionStore: <T>(selector: (state: { agentHost: PortConnectionState }) => T): T =>
    selector(connectionState),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string) => key,
  },
}))

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children ?? null,
  motion: {
    div: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => {
      const { initial, animate, exit, ...rest } = props
      void initial
      void animate
      void exit
      return createElement('div', rest, children)
    },
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  hasBand: false,
  isWeb: false,
}))

vi.mock('@renderer/features/report/report-status', () => ({
  RecordingPill: () => null,
}))

vi.mock('@renderer/stores/report', () => ({
  openReport: vi.fn(),
}))

vi.mock('@renderer/web/refresh-cache-action', () => ({
  RefreshCacheButton: () => null,
}))

vi.mock('./host-notice', () => ({
  useHostAwaySaid: () => false,
}))

vi.mock('./glyph', () => ({
  Glyph: () => null,
}))

const { HostBanner } = await import('./host-banner')
const { errorMessage } = await import('@renderer/lib/host')

afterEach(() => {
  connectionState.agentHost = 'connected'
})

describe('HostBanner window revocation handling', () => {
  it('shows a reload-window notice instead of claiming the agent host stopped when window IPC is revoked', () => {
    connectionState.agentHost = 'revoked'
    const html = renderToStaticMarkup(createElement(HostBanner))
    expect(html).toContain('hostBanner.windowRevoked')
    expect(html).toContain('hostBanner.reloadWindow')
    expect(html).not.toContain('hostBanner.stopped')
    expect(html).not.toContain('hostBanner.restart')
    expect(html).not.toContain('hostBanner.reportProblem')
  })

  it('still shows the stopped-host banner and restart/report actions when the agent host truly failed', () => {
    connectionState.agentHost = 'failed'
    const html = renderToStaticMarkup(createElement(HostBanner))
    expect(html).toContain('hostBanner.stopped')
    expect(html).toContain('hostBanner.restart')
    expect(html).toContain('hostBanner.reportProblem')
    expect(html).not.toContain('hostBanner.windowRevoked')
  })

  it('maps window_revoked port errors and untrusted-sender IPC rejections to errors.windowRevoked', () => {
    expect(
      errorMessage({ name: 'PortRequestError', code: 'window_revoked', message: 'revoked' }),
    ).toBe('errors.windowRevoked')
    expect(errorMessage(new Error('Rejected "report:prepare" call from untrusted sender'))).toBe(
      'errors.windowRevoked',
    )
    expect(
      errorMessage(
        new Error(
          'Error invoking remote method \'agent-host:restart\': Error: Rejected "agent-host:restart" call from untrusted sender',
        ),
      ),
    ).toBe('errors.windowRevoked')
    expect(
      errorMessage({ name: 'PortRequestError', code: 'host_restarted', message: 'down' }),
    ).toBe('errors.hostRestarted')
  })

  it('keeps en and zh-CN locale keys aligned for shell hostBanner and common errors', () => {
    expect(Object.keys(enShell.hostBanner).sort()).toEqual(Object.keys(zhShell.hostBanner).sort())
    expect(Object.keys(enCommon.errors).sort()).toEqual(Object.keys(zhCommon.errors).sort())
    expect(enShell.hostBanner.windowRevoked).toBeTruthy()
    expect(zhShell.hostBanner.windowRevoked).toBeTruthy()
    expect(enShell.hostBanner.reloadWindow).toBeTruthy()
    expect(zhShell.hostBanner.reloadWindow).toBeTruthy()
    expect(enCommon.errors.windowRevoked).toBeTruthy()
    expect(zhCommon.errors.windowRevoked).toBeTruthy()
  })
})
