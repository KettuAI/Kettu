import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInterrupted } from '@shared/thread'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import enSidebar from '@shared/locales/en/sidebar.json'
import zhSidebar from '@shared/locales/zh-CN/sidebar.json'

interface RecordedButton {
  attrs: Record<string, unknown>
  onClick?: () => void
}

let mockLocale: 'en' | 'zh-CN' = 'en'
const recordedButtons: RecordedButton[] = []
const resumeMock = vi.fn<(_sessionId: string) => Promise<{ resumed: boolean }>>()
const dismissMock = vi.fn<(_sessionId: string) => Promise<void>>()

function lookup(catalog: Record<string, unknown>, key: string): string {
  const value = key.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  return typeof value === 'string' ? value : key
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: (ns?: string) => ({
    t: (key: string) => {
      const catalog =
        ns === 'sidebar'
          ? mockLocale === 'zh-CN'
            ? zhSidebar
            : enSidebar
          : mockLocale === 'zh-CN'
            ? zhSession
            : enSession
      return lookup(catalog as unknown as Record<string, unknown>, key)
    },
  }),
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => createElement('svg', { 'data-icon': 'hugeicon' }),
}))

vi.mock('./tray-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tray-state')>()),
  TrayButton: ({
    children,
    onClick,
    ...rest
  }: {
    children?: ReactNode
    onClick?: () => void
    [key: string]: unknown
  }) => {
    recordedButtons.push({ attrs: rest, onClick })
    return createElement('button', { type: 'button', ...rest }, children)
  },
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => String(error),
}))

vi.mock('@renderer/stores/sessions', () => ({
  resumeInterruptedSession: (sessionId: string) => resumeMock(sessionId),
  dismissInterruptedSession: (sessionId: string) => dismissMock(sessionId),
}))

import { SessionIndicator } from '@renderer/features/sidebar/session-indicator'
import type { RowStatus } from '@renderer/features/sidebar/row-status'
import { InterruptedRow } from './interrupted-row'

beforeEach(() => {
  mockLocale = 'en'
  recordedButtons.length = 0
  resumeMock.mockReset().mockResolvedValue({ resumed: true })
  dismissMock.mockReset().mockResolvedValue(undefined)
})

describe('InterruptedRow (#3452, #3703)', () => {
  it.each([
    ['update', enSession.view.interrupted.titleUpdate, zhSession.view.interrupted.titleUpdate],
    ['restart', enSession.view.interrupted.titleRestart, zhSession.view.interrupted.titleRestart],
    ['crash', enSession.view.interrupted.titleCrash, zhSession.view.interrupted.titleCrash],
  ] as const)(
    'renders localized title and note copy for %s interruptions',
    (reason, enTitle, zhTitle) => {
      const interrupted: SessionInterrupted = { at: 1_764_200_000_000, reason }
      const enHtml = renderToStaticMarkup(
        createElement(InterruptedRow, {
          sessionId: 's-1',
          interrupted,
          canResume: true,
        }),
      )
      expect(enHtml).toContain('data-interrupted-banner=""')
      expect(enHtml).toContain(`data-interrupted-reason="${reason}"`)
      expect(enHtml).toContain(enTitle)
      expect(enHtml).toContain(enSession.view.interrupted.note)
      expect(enHtml).toContain('data-interrupted-continue=""')
      expect(enHtml).toContain('data-interrupted-dismiss=""')
      expect(enHtml).not.toContain('animate-spin')

      mockLocale = 'zh-CN'
      const zhHtml = renderToStaticMarkup(
        createElement(InterruptedRow, {
          sessionId: 's-1',
          interrupted: { ...interrupted, waitingForUser: true },
          canResume: true,
        }),
      )
      expect(zhHtml).toContain(zhTitle)
      expect(zhHtml).toContain(zhSession.view.interrupted.noteWaiting)
      expect(zhHtml).toContain(zhSession.view.interrupted.continue)
      expect(zhHtml).toContain(zhSession.view.interrupted.dismiss)
    },
  )

  it('invokes resumeInterruptedSession and dismissInterruptedSession on explicit clicks', () => {
    renderToStaticMarkup(
      createElement(InterruptedRow, {
        sessionId: 's-click',
        interrupted: { at: 1_000, reason: 'restart' },
        canResume: true,
      }),
    )

    const continueBtn = recordedButtons.find((b) => 'data-interrupted-continue' in b.attrs)
    const dismissBtn = recordedButtons.find((b) => 'data-interrupted-dismiss' in b.attrs)
    expect(continueBtn).toBeDefined()
    expect(dismissBtn).toBeDefined()

    continueBtn!.onClick?.()
    expect(resumeMock).toHaveBeenCalledTimes(1)
    expect(resumeMock).toHaveBeenCalledWith('s-click')

    dismissBtn!.onClick?.()
    expect(dismissMock).toHaveBeenCalledTimes(1)
    expect(dismissMock).toHaveBeenCalledWith('s-click')
  })

  it('hides Continue while preserving Dismiss when the session cannot resume immediately', () => {
    const html = renderToStaticMarkup(
      createElement(InterruptedRow, {
        sessionId: 's-blocked',
        interrupted: { at: 1_000, reason: 'crash' },
        canResume: false,
      }),
    )

    expect(html).not.toContain('data-interrupted-continue=""')
    expect(html).toContain('data-interrupted-dismiss=""')
    expect(recordedButtons.some((b) => 'data-interrupted-continue' in b.attrs)).toBe(false)

    const dismissBtn = recordedButtons.find((b) => 'data-interrupted-dismiss' in b.attrs)
    dismissBtn!.onClick?.()
    expect(dismissMock).toHaveBeenCalledWith('s-blocked')
  })
})

describe('SessionIndicator interrupted state (#3452)', () => {
  const base: RowStatus = {
    waiting: 0,
    failed: false,
    running: false,
    interrupted: false,
    background: null,
    starting: false,
    unread: false,
  }

  it('renders warning indicator for interrupted sessions with priority below running/failed and above background', () => {
    const interruptedHtml = renderToStaticMarkup(
      createElement(SessionIndicator, {
        status: { ...base, interrupted: true, unread: true },
        expiring: null,
      }),
    )
    expect(interruptedHtml).toContain(`aria-label="${enSidebar.indicator.interrupted}"`)
    expect(interruptedHtml).toContain('text-warning')

    // Running TurnDots take precedence over interrupted.
    const runningHtml = renderToStaticMarkup(
      createElement(SessionIndicator, {
        status: { ...base, running: true, interrupted: true },
        expiring: null,
      }),
    )
    expect(runningHtml).toContain(`aria-label="${enSidebar.indicator.running}"`)
    expect(runningHtml).not.toContain(`aria-label="${enSidebar.indicator.interrupted}"`)

    // Error takes precedence over interrupted.
    const failedHtml = renderToStaticMarkup(
      createElement(SessionIndicator, {
        status: { ...base, failed: true, interrupted: true },
        expiring: null,
      }),
    )
    expect(failedHtml).toContain(`aria-label="${enSidebar.indicator.error}"`)
    expect(failedHtml).not.toContain(`aria-label="${enSidebar.indicator.interrupted}"`)
  })
})
