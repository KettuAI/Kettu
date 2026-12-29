// Render smoke test for the Computer Use floating overlay label action reliability on Windows.

import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerOverlayApi } from '@shared/computer-overlay'
import { applyOverlayLanguage } from '@renderer/components/control/overlay-i18n'
import { FloatingLabel } from '@renderer/features/computer-overlay/floating-label'
import { mountGuard, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  await applyOverlayLanguage('en')
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  guard.restore()
})

describe('ComputerUse FloatingLabel Windows click reliability (#13186)', () => {
  it('fires hand-back immediately on primary pointerDown without double-firing on follow-up click', async () => {
    const act = vi.fn()
    const api: ComputerOverlayApi = {
      platform: 'win32',
      client: 'desktop',
      systemLocale: 'en',
      part: 'label',
      settings: { get: vi.fn(), onChanged: () => () => {} },
      themes: { get: vi.fn(), onChanged: () => () => {} },
      onState: () => () => {},
      act,
      resize: vi.fn(),
      dragX: vi.fn(),
      resetPosition: vi.fn(),
    }
    const { getByRole } = render(
      <FloatingLabel
        api={api}
        state={{
          agentId: 'codex',
          agentName: 'Codex',
          app: 'Explorer',
          appIcon: null,
          control: 'you',
          act: null,
          frame: null,
        }}
      />,
      guard.rootOptions,
    )
    await settle()

    const handBackBtn = getByRole('button', { name: /hand back/i })
    fireEvent.pointerDown(handBackBtn, { button: 0 })
    fireEvent.click(handBackBtn)
    expect(act).toHaveBeenCalledTimes(1)
    expect(act).toHaveBeenCalledWith('hand-back')

    // Secondary mouse button must not trigger hand-back.
    fireEvent.pointerDown(handBackBtn, { button: 2 })
    expect(act).toHaveBeenCalledTimes(1)

    // Keyboard activation (click without prior pointerDown) still triggers hand-back.
    fireEvent.click(handBackBtn)
    expect(act).toHaveBeenCalledTimes(2)
    guard.expectNoCrash('FloatingLabel immediate hand-back')
  })
})
