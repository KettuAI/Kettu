import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ExternalBrowserSessionState,
  ExternalChromeTabChoice,
  ExternalExtensionInstance,
} from '@shared/browser'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ExternalBrowserPanel } from '@renderer/features/browser/external-browser-panel'
import { ExternalTabList } from '@renderer/features/browser/external-tab-picker'
import { applyLanguage } from '@renderer/lib/i18n'
import { settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const NOTES: ExternalChromeTabChoice = {
  targetId: 't-notes',
  title: 'Example Notebook',
  url: 'https://notes.example.com/',
  alreadyShared: false,
  ownedByKettu: false,
}
const WORK = {
  instanceId: 'work-1',
  browserName: 'Google Chrome',
  browserId: 'chrome',
  profileName: 'Harbor',
  extensionVersion: '1.0.0',
  activeTabs: 1,
  isDefault: true,
} as unknown as ExternalExtensionInstance

const state = {
  sessionId: 's1',
  engine: 'extension',
  connected: true,
  browserName: 'Google Chrome',
  tabs: [],
  agentTab: null,
  control: { kind: 'idle' },
  privateTabCount: 0,
  error: null,
} as unknown as ExternalBrowserSessionState

const browser = { externalChromeTabs: vi.fn(), externalStatus: vi.fn() }

beforeEach(() => {
  applyLanguage('en')
  browser.externalChromeTabs.mockReset()
  browser.externalStatus.mockReset().mockResolvedValue({ extensionInstances: [WORK] })
  Object.assign(window.kettu as unknown as Record<string, unknown>, { browser })
})
afterEach(cleanup)

const panel = () =>
  render(
    <TooltipProvider>
      <ExternalBrowserPanel
        sessionId="s1"
        agentName="Codex"
        state={state}
        onSwitchEngine={() => {}}
      />
    </TooltipProvider>,
  )
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? null
const options = () => [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent)
const button = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
    (el) => el.textContent === text,
  )
const openPicker = async (view: ReturnType<typeof panel>) => {
  fireEvent.click(view.getByText('Share tab'))
  await settle()
}

describe('the tab picker when the tabs cannot be read (#10683)', () => {
  it('says so with the reason, and reads them again without closing', async () => {
    browser.externalChromeTabs
      .mockRejectedValueOnce(new Error('The profile went away'))
      .mockResolvedValueOnce([NOTES])
    await openPicker(panel())
    await vi.waitFor(() => expect(alertText()).toContain('The profile went away'))
    const failed = document.body.textContent
    fireEvent.click(button('Try again')!)
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    expect(alertText()).toBeNull()
    expect(browser.externalChromeTabs).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(document.querySelector('[role="combobox"]'))

    cleanup()
    browser.externalChromeTabs.mockResolvedValueOnce([])
    await openPicker(panel())
    expect(alertText()).toBeNull()
    expect(button('Try again')).toBeUndefined()
    expect(document.body.textContent).not.toBe(failed)
  })

  it('leaves the reason out when there is none', async () => {
    browser.externalChromeTabs.mockRejectedValue(new Error(''))
    await openPicker(panel())
    await vi.waitFor(() => expect(alertText()).not.toBeNull())
    expect(document.querySelectorAll('[role="alert"] p')).toHaveLength(1)
  })

  it.each([
    'ToolFailure: Extension request tabs.list timed out',
    'ToolFailure: External Chrome is not connected. Open Chrome 144+.',
    'ToolFailure: The profile went away',
  ])('says why without the names Kettu uses inside: %s', async (message) => {
    browser.externalChromeTabs.mockRejectedValue(new Error(message))
    await openPicker(panel())
    await vi.waitFor(() => expect(alertText()).not.toBeNull())
    expect(alertText()).not.toMatch(/ToolFailure|tabs\.list/)
    expect(document.querySelectorAll('[role="alert"] p')).toHaveLength(2)
  })

  it('forgets the failure when it is opened again', async () => {
    browser.externalChromeTabs
      .mockRejectedValueOnce(new Error('gone'))
      .mockReturnValue(new Promise(() => {}))
    const view = panel()
    await openPicker(view)
    await vi.waitFor(() => expect(alertText()).not.toBeNull())
    fireEvent.click(view.getByText('Share tab'))
    await settle()
    await openPicker(view)
    expect(browser.externalChromeTabs).toHaveBeenCalledTimes(2)
    expect(alertText()).toBeNull()
  })

  it('keeps the tabs already shown beside the failure', async () => {
    render(
      <ExternalTabList
        tabs={[NOTES]}
        failure={{ reason: 'gone' }}
        onRetry={() => {}}
        onChoose={() => {}}
        onClose={() => {}}
      />,
    )
    await settle()
    expect(options()).toHaveLength(1)
    expect(alertText()).toContain('gone')
  })
})

describe('the browser menu when the profiles cannot be read (#10683)', () => {
  const openMenu = async (view: ReturnType<typeof panel>) => {
    const trigger = view.getByLabelText('Session browser')
    act(() => trigger.focus())
    fireEvent.click(trigger)
    await settle()
  }

  it('says so and reads them again without closing', async () => {
    browser.externalStatus
      .mockRejectedValueOnce(new Error('The profile went away'))
      .mockResolvedValueOnce({ extensionInstances: [WORK] })
    await openMenu(panel())
    await vi.waitFor(() => expect(alertText()).toContain('The profile went away'))
    fireEvent.click(button('Try again')!)
    await vi.waitFor(() => expect(document.body.textContent).toContain('Harbor'))
    expect(alertText()).toBeNull()
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
  })

  it('keeps the profiles it showed before', async () => {
    const view = panel()
    await openMenu(view)
    await vi.waitFor(() => expect(document.body.textContent).toContain('Harbor'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    browser.externalStatus.mockRejectedValue(new Error('gone'))
    await openMenu(view)
    await vi.waitFor(() => expect(alertText()).toContain('gone'))
    expect(document.body.textContent).toContain('Harbor')
  })
})
