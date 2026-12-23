import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalBrowserSessionState, ExternalChromeTabChoice } from '@shared/browser'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ExternalBrowserPanel } from '@renderer/features/browser/external-browser-panel'
import { ExternalTabList } from '@renderer/features/browser/external-tab-picker'
import { applyLanguage } from '@renderer/lib/i18n'
import { settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const tab = (
  targetId: string,
  title: string,
  url: string,
  changes: Partial<ExternalChromeTabChoice> = {},
): ExternalChromeTabChoice => ({
  targetId,
  title,
  url,
  alreadyShared: false,
  ownedByKettu: false,
  ...changes,
})

const DOCS = tab('t-docs', 'Reference Guide', 'https://docs.example.com/start')
const MAIL = tab('t-mail', 'Inbox', 'https://mail.example.com/', { alreadyShared: true })
const SHOP = tab('t-shop', 'Orders', 'https://shop.example.com/Orders')

const state: ExternalBrowserSessionState = {
  sessionId: 's1',
  engine: 'extension',
  connected: true,
  browserName: 'Google Chrome',
  tabs: [],
  agentTab: null,
  control: { kind: 'idle' },
  privateTabCount: 3,
  error: null,
} as unknown as ExternalBrowserSessionState

const browser = {
  externalChromeTabs: vi.fn(async () => [DOCS, MAIL, SHOP]),
  externalShareTab: vi.fn(async () => state),
  externalRevokeTab: vi.fn(async () => state),
}

const field = (): HTMLInputElement => document.querySelector<HTMLInputElement>('[role="combobox"]')!
const titles = (): string[] =>
  [...document.querySelectorAll('[role="option"]')].map(
    (row) => row.querySelector('.truncate')?.textContent ?? '',
  )
/** The row the screen reader is on, which must be the highlighted one. */
function current(): string | undefined {
  const row = document.querySelector('[role="option"][data-highlighted]')
  expect(field().getAttribute('aria-activedescendant')).toBe(row?.id ?? null)
  return row?.querySelector('.truncate')?.textContent ?? undefined
}
async function type(value: string): Promise<void> {
  // Without a type the combobox takes the input for the browser's autofill.
  fireEvent.input(field(), { target: { value }, inputType: 'insertText' })
  await settle()
}
async function press(key: string, init: object = {}): Promise<void> {
  fireEvent.keyDown(field(), { key, ...init })
  await settle()
}

beforeEach(() => {
  applyLanguage('en')
  vi.clearAllMocks()
  Object.assign(window.kettu as unknown as Record<string, unknown>, { browser })
})
afterEach(cleanup)

describe('searching the Chrome tabs to share (#9967)', () => {
  async function open(): Promise<void> {
    const view = render(
      <TooltipProvider>
        <ExternalBrowserPanel
          sessionId="s1"
          agentName="Codex"
          state={state}
          onSwitchEngine={() => {}}
        />
      </TooltipProvider>,
    )
    fireEvent.click(view.getByText('Share tab'))
    await settle()
    await vi.waitFor(() => expect(titles()).toHaveLength(3))
  }

  it('focuses the search and filters by title and address in any case', async () => {
    await open()
    await vi.waitFor(() => expect(document.activeElement).toBe(field()))
    await type('rEFERENCE')
    expect(titles()).toEqual(['Reference Guide'])
    await type('SHOP.example')
    expect(titles()).toEqual(['Orders'])
    await type('')
    expect(titles()).toEqual(['Reference Guide', 'Inbox', 'Orders'])
  })

  it('moves with the arrows and shares the row Enter is on', async () => {
    await open()
    await type('example.com')
    expect(current()).toBe('Reference Guide')
    await press('ArrowDown')
    await press('ArrowDown')
    expect(current()).toBe('Orders')
    await press('Enter', { keyCode: 229, which: 229, isComposing: true })
    expect(browser.externalShareTab).not.toHaveBeenCalled()
    await press('Enter')
    expect(browser.externalShareTab).toHaveBeenCalledExactlyOnceWith('s1', 't-shop')
  })

  it('takes back a tab that is shared, which its row says', async () => {
    await open()
    await type('inbox')
    expect(document.querySelector('[role="option"]')?.getAttribute('aria-selected')).toBe('true')
    await press('Enter')
    expect(browser.externalRevokeTab).toHaveBeenCalledExactlyOnceWith('s1', 't-mail')
  })

  it('says that nothing matches and clears the search in one press', async () => {
    await open()
    await type('nowhere')
    expect(titles()).toEqual([])
    expect(document.querySelector('[role="status"]')?.textContent).toContain('nowhere')
    const clear = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Clear search',
    )!
    fireEvent.click(clear)
    await settle()
    expect(field().value).toBe('')
    expect(document.activeElement).toBe(field())
    expect(titles()).toHaveLength(3)
  })
})

describe('the tabs changing while the list shows (#9967)', () => {
  it('stays on its tab, and shares none with the first Enter after that tab closed', async () => {
    const choose = vi.fn()
    const list = (...tabs: ExternalChromeTabChoice[]) => (
      <ExternalTabList tabs={tabs} onChoose={choose} onClose={() => {}} />
    )
    const view = render(list(DOCS, SHOP))
    await settle()
    act(() => field().focus())
    await type('example.com')
    await press('ArrowDown')
    expect(current()).toBe('Orders')
    view.rerender(list(MAIL, DOCS, SHOP))
    await settle()
    expect(current()).toBe('Orders')
    view.rerender(list(MAIL, DOCS))
    await settle()
    expect(current()).toBe('Inbox')
    await press('Enter')
    expect(choose).not.toHaveBeenCalled()
    await press('Enter')
    expect(choose).toHaveBeenCalledExactlyOnceWith(MAIL)
  })
})
