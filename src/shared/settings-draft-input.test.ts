// Regression tests for Escape cancellation and blur/Enter commits across settings draft inputs (#7075).

import { describe, expect, it, vi } from 'vitest'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import {
  createBlurCommitDraftController,
  parseAutoFixMaxFailures,
  parseBotMaxConcurrent,
  parseStartedLimit,
  resolveAutoFixMaxFailuresCommit,
  resolveBotMaxConcurrentCommit,
  resolveBrowserNameCommit,
  resolveDeviceNameCommit,
  resolveDirectPortCommit,
  resolveLocalHostNameCommit,
  resolveSessionTitleConstraintsCommit,
  resolveStartedLimitCommit,
  type DraftCommitOutcome,
} from './settings-draft-input'

/**
 * Simulates a React-controlled input where `setDraft` updates are queued until render while
 * `element.blur()` triggers `onBlur` synchronously inside `onKeyDown` (the exact race in #7075).
 */
function createDeferredInputHarness(options: {
  initialShown: string
  onCommit: (draft: string) => DraftCommitOutcome | void
}) {
  let shown = options.initialShown
  let renderedDraft: string | null = null
  let pendingDraft: string | null = null
  let focused = false
  let stopPropagationCount = 0
  let blurCallCount = 0

  const controller = createBlurCommitDraftController((next) => {
    pendingDraft = next
  })

  const flushRender = (): void => {
    renderedDraft = pendingDraft
  }

  const dispatchBlur = (): ReturnType<typeof controller.blur> => {
    focused = false
    return controller.blur(options.onCommit)
  }

  return {
    controller,
    get shown(): string {
      return shown
    },
    setShown(next: string): void {
      shown = next
    },
    get renderedValue(): string {
      return renderedDraft ?? shown
    },
    get renderedDraft(): string | null {
      return renderedDraft
    },
    get focused(): boolean {
      return focused
    },
    get stopPropagationCount(): number {
      return stopPropagationCount
    },
    get blurCallCount(): number {
      return blurCallCount
    },
    focus(): void {
      focused = true
      controller.focus(shown)
      flushRender()
    },
    type(next: string): void {
      controller.change(next)
      flushRender()
    },
    keyDown(key: string, extra?: { isComposing?: boolean; keyCode?: number }) {
      const result = controller.keyDown({
        key,
        isComposing: extra?.isComposing,
        keyCode: extra?.keyCode,
        stopPropagation: () => {
          stopPropagationCount += 1
        },
        blur: () => {
          blurCallCount += 1
          // Mirrors DOM focus semantics: blurring a focused element dispatches `blur`
          // synchronously before React commits queued state updates.
          if (focused) dispatchBlur()
        },
      })
      flushRender()
      return result
    },
    blur() {
      const result = dispatchBlur()
      flushRender()
      return result
    },
    clear(): void {
      controller.clear()
      flushRender()
    },
  }
}

describe('createBlurCommitDraftController', () => {
  it('reverts on Escape without committing even when blur fires synchronously before re-render', () => {
    const onCommit = vi.fn()
    const input = createDeferredInputHarness({ initialShown: '2', onCommit })

    input.focus()
    input.type('4')
    expect(input.renderedValue).toBe('4')

    expect(input.keyDown('Escape')).toBe('escape')
    expect(onCommit).not.toHaveBeenCalled()
    expect(input.stopPropagationCount).toBe(1)
    expect(input.blurCallCount).toBe(1)
    expect(input.focused).toBe(false)
    expect(input.renderedDraft).toBeNull()
    expect(input.renderedValue).toBe('2')
  })

  it('commits once on Enter and ignores duplicate synchronous blurs before re-render', () => {
    const commits: string[] = []
    const controller = createBlurCommitDraftController()
    controller.focus('2')
    controller.change('4')

    let blurs = 0
    controller.keyDown({
      key: 'Enter',
      stopPropagation: () => {},
      blur: () => {
        blurs += 1
        expect(
          controller.blur((draft) => {
            commits.push(draft)
            return 'clear'
          }),
        ).toBe('committed')
        // A second synchronous blur in the same tick must be a no-op.
        expect(
          controller.blur((draft) => {
            commits.push(draft)
            return 'clear'
          }),
        ).toBe('idle')
      },
    })

    expect(blurs).toBe(1)
    expect(commits).toEqual(['4'])
    expect(controller.getDraft()).toBeNull()
  })

  it('prevents synchronous re-entrant blur inside onCommit from double-committing', () => {
    const commits: string[] = []
    const controller = createBlurCommitDraftController()
    controller.focus('old')
    controller.change('new')

    expect(
      controller.blur((draft) => {
        commits.push(draft)
        expect(
          controller.blur(() => {
            commits.push('re-entrant')
          }),
        ).toBe('idle')
        return 'clear'
      }),
    ).toBe('committed')

    expect(commits).toEqual(['new'])
    expect(controller.getDraft()).toBeNull()
  })

  it('ignores Enter and Escape while IME composition is active', () => {
    const onCommit = vi.fn()
    const input = createDeferredInputHarness({ initialShown: 'old', onCommit })

    input.focus()
    input.type('zhongwen')

    expect(input.keyDown('Enter', { isComposing: true })).toBe('ignored')
    expect(input.keyDown('Escape', { isComposing: true })).toBe('ignored')
    expect(input.keyDown('Enter', { keyCode: 229 })).toBe('ignored')
    expect(input.keyDown('Escape', { keyCode: 229 })).toBe('ignored')
    expect(input.blurCallCount).toBe(0)
    expect(input.stopPropagationCount).toBe(0)
    expect(onCommit).not.toHaveBeenCalled()
    expect(input.renderedValue).toBe('zhongwen')
  })

  it('recovers cleanly when Escape fires without a blur and allows later edits to commit', () => {
    const commits: string[] = []
    const input = createDeferredInputHarness({
      initialShown: '2',
      onCommit: (draft) => {
        commits.push(draft)
        return 'clear'
      },
    })

    // Unfocused Escape: blur does not fire, so cancel flag stays pending until next interaction.
    input.type('9')
    expect(input.keyDown('Escape')).toBe('escape')
    expect(input.controller.isCancelled()).toBe(true)
    expect(commits).toEqual([])

    // Re-focusing resets the pending cancel flag and commits the next edit once.
    input.focus()
    expect(input.controller.isCancelled()).toBe(false)
    input.type('5')
    expect(input.keyDown('Enter')).toBe('enter')
    expect(commits).toEqual(['5'])

    // Typing directly without focus also clears a pending cancel flag.
    input.type('8')
    expect(input.keyDown('Escape')).toBe('escape')
    expect(input.controller.isCancelled()).toBe(true)
    input.type('6')
    expect(input.controller.isCancelled()).toBe(false)
    expect(input.blur()).toBe('committed')
    expect(commits).toEqual(['5', '6'])
  })

  it('preserves invalid drafts across blur/re-focus and clears them on Escape or clear()', () => {
    const commits: string[] = []
    const input = createDeferredInputHarness({
      initialShown: '2',
      onCommit: (draft) => {
        if (!/^\d+$/.test(draft)) return 'keep'
        commits.push(draft)
        return 'clear'
      },
    })

    input.focus()
    input.type('abc')
    expect(input.blur()).toBe('kept')
    expect(commits).toEqual([])
    expect(input.renderedDraft).toBe('abc')

    // Re-focusing retains the invalid draft so the user can fix or cancel it.
    input.focus()
    expect(input.renderedDraft).toBe('abc')
    expect(input.keyDown('Escape')).toBe('escape')
    expect(input.renderedDraft).toBeNull()
    expect(input.renderedValue).toBe('2')
    expect(commits).toEqual([])

    // Clearing externally (e.g. after dialog settlement) drops retained drafts.
    input.focus()
    input.type('xyz')
    expect(input.blur()).toBe('kept')
    input.clear()
    expect(input.renderedDraft).toBeNull()
    expect(input.renderedValue).toBe('2')
  })
})

describe('Settings fields Escape cancel and single-commit regressions (#7075)', () => {
  describe.each(['working', 'reports', 'unarchived'] as const)(
    'LimitField (%s) in started-rows.tsx',
    (limit) => {
      it('reverts on Esc after editing or clearing, commits once on Enter/blur, and works after Esc', () => {
        let stored: number | null = 2
        const writes: Array<Record<string, number | null>> = []
        const input = createDeferredInputHarness({
          initialShown: String(stored),
          onCommit: (draft) => {
            const resolved = resolveStartedLimitCommit(draft, stored)
            if (resolved.changed) {
              stored = resolved.value
              writes.push({ [limit]: resolved.value })
            }
            return resolved.outcome
          },
        })

        // Edit 2 -> 4 then Esc: 0 writes and value restored.
        input.focus()
        input.type('4')
        input.keyDown('Escape')
        expect(writes).toEqual([])
        expect(input.renderedValue).toBe('2')

        // Clear existing value then Esc: 0 writes (must never commit null).
        input.focus()
        input.type('')
        input.keyDown('Escape')
        expect(writes).toEqual([])
        expect(input.renderedValue).toBe('2')

        // Invalid value kept on blur, then discarded on Esc with 0 writes.
        input.focus()
        input.type('0')
        expect(parseStartedLimit('0')).toBeNull()
        expect(input.blur()).toBe('kept')
        expect(writes).toEqual([])
        expect(input.renderedValue).toBe('0')
        input.focus()
        input.keyDown('Escape')
        expect(writes).toEqual([])
        expect(input.renderedValue).toBe('2')

        // After Esc, edit 2 -> 4 and press Enter: exactly 1 write.
        input.focus()
        input.type('4')
        input.keyDown('Enter')
        input.setShown(stored === null ? '' : String(stored))
        expect(writes).toEqual([{ [limit]: 4 }])
        expect(input.renderedValue).toBe('4')

        // Normal blur commits once.
        input.focus()
        input.type('6')
        input.blur()
        input.setShown(stored === null ? '' : String(stored))
        expect(writes).toEqual([{ [limit]: 4 }, { [limit]: 6 }])

        // Clearing and pressing Enter explicitly clears to unlimited (null) once.
        input.focus()
        input.type('')
        input.keyDown('Enter')
        input.setShown(stored === null ? '' : String(stored))
        expect(writes).toEqual([{ [limit]: 4 }, { [limit]: 6 }, { [limit]: null }])
        expect(input.renderedValue).toBe('')
      })
    },
  )

  it('BotMaxConcurrentField in bot-settings-rows.tsx cancels on Esc and commits once on Enter/blur', () => {
    let stored: number | null = 4
    const writes: Array<number | null> = []
    const input = createDeferredInputHarness({
      initialShown: String(stored),
      onCommit: (draft) => {
        const resolved = resolveBotMaxConcurrentCommit(draft, stored)
        if (resolved.changed) {
          stored = resolved.value
          writes.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    // Modify then Esc -> 0 writes.
    input.focus()
    input.type('8')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('4')

    // Clear then Esc -> 0 writes (never commits null).
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('4')

    // Out-of-range value (> 50) kept on blur, cleared on Esc.
    input.focus()
    input.type('99')
    expect(parseBotMaxConcurrent('99')).toBeNull()
    expect(input.blur()).toBe('kept')
    expect(writes).toEqual([])
    input.focus()
    input.keyDown('Escape')
    expect(input.renderedValue).toBe('4')

    // After Esc, Enter commits once.
    input.focus()
    input.type('12')
    input.keyDown('Enter')
    input.setShown(stored === null ? '' : String(stored))
    expect(writes).toEqual([12])

    // Normal blur commits once.
    input.focus()
    input.type('16')
    input.blur()
    input.setShown(stored === null ? '' : String(stored))
    expect(writes).toEqual([12, 16])

    // Clear + Enter commits null once.
    input.focus()
    input.type('')
    input.keyDown('Enter')
    expect(writes).toEqual([12, 16, null])
  })

  it('AutoFixMaxFailures in sections.tsx cancels on Esc and commits once on Enter/blur', () => {
    let stored = 3
    const writes: number[] = []
    const input = createDeferredInputHarness({
      initialShown: String(stored),
      onCommit: (draft) => {
        const resolved = resolveAutoFixMaxFailuresCommit(draft, stored)
        if (resolved.changed) {
          stored = resolved.value
          writes.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    // Modify then Esc -> 0 writes.
    input.focus()
    input.type('5')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('3')

    // Clear then Esc -> 0 writes.
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('3')

    // Invalid draft kept on blur, discarded on Esc.
    input.focus()
    input.type('0')
    expect(parseAutoFixMaxFailures('0')).toBeNull()
    expect(input.blur()).toBe('kept')
    expect(writes).toEqual([])
    input.focus()
    input.keyDown('Escape')
    expect(input.renderedValue).toBe('3')

    // After Esc, Enter commits once.
    input.focus()
    input.type('5')
    input.keyDown('Enter')
    input.setShown(String(stored))
    expect(writes).toEqual([5])

    // Normal blur commits once.
    input.focus()
    input.type('7')
    input.blur()
    input.setShown(String(stored))
    expect(writes).toEqual([5, 7])

    // Empty blur reverts without writing.
    input.focus()
    input.type('')
    input.blur()
    expect(writes).toEqual([5, 7])
    expect(input.renderedValue).toBe('7')
  })

  it('SessionTitleConstraintsField reference in sections.tsx keeps 0-write Esc and 1-write Enter/blur', () => {
    let stored = 'Keep concise'
    const writes: string[] = []
    const input = createDeferredInputHarness({
      initialShown: stored,
      onCommit: (draft) => {
        const resolved = resolveSessionTitleConstraintsCommit(draft, stored)
        if (resolved.changed) {
          stored = resolved.value
          writes.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    input.focus()
    input.type('Use English only')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('Keep concise')

    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('Keep concise')

    input.focus()
    input.type('  Use English   only  ')
    input.keyDown('Enter')
    input.setShown(stored)
    expect(writes).toEqual(['Use English only'])

    input.focus()
    input.type('Short titles')
    input.blur()
    expect(writes).toEqual(['Use English only', 'Short titles'])
  })

  it('HostNameField in remote-section.tsx cancels on Esc (including clear) and commits once on Enter/blur', () => {
    let customName: string | null = 'Office Mac'
    const systemName = 'MacBook-Pro'
    const writes: Array<string | null> = []
    const input = createDeferredInputHarness({
      initialShown: customName ?? systemName,
      onCommit: (draft) => {
        const resolved = resolveLocalHostNameCommit(customName, systemName, draft)
        if (resolved.changed) {
          customName = resolved.value
          writes.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    // Modify then Esc -> 0 writes.
    input.focus()
    input.type('Studio Mac')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('Office Mac')

    // Clear then Esc -> 0 writes (must never reset customName to null).
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(writes).toEqual([])
    expect(input.renderedValue).toBe('Office Mac')

    // After Esc, Enter commits once.
    input.focus()
    input.type('Studio Mac')
    input.keyDown('Enter')
    input.setShown(customName ?? systemName)
    expect(writes).toEqual(['Studio Mac'])

    // Normal blur commits once.
    input.focus()
    input.type('Home Mac')
    input.blur()
    input.setShown(customName ?? systemName)
    expect(writes).toEqual(['Studio Mac', 'Home Mac'])

    // Clear + Enter resets custom name back to systemName (null) once.
    input.focus()
    input.type('')
    input.keyDown('Enter')
    input.setShown(customName ?? systemName)
    expect(writes).toEqual(['Studio Mac', 'Home Mac', null])
    expect(input.renderedValue).toBe('MacBook-Pro')
  })

  it('BrowserNameField in web-host-section.tsx cancels on Esc and renames once on Enter/blur', () => {
    let current = 'Chrome on macOS'
    const renames: string[] = []
    const input = createDeferredInputHarness({
      initialShown: current,
      onCommit: (draft) => {
        const resolved = resolveBrowserNameCommit(draft, current)
        if (resolved.changed) {
          current = resolved.value
          renames.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    // Modify then Esc -> 0 rename requests.
    input.focus()
    input.type('Work Chrome')
    input.keyDown('Escape')
    expect(renames).toEqual([])
    expect(input.renderedValue).toBe('Chrome on macOS')

    // Clear then Esc -> 0 rename requests.
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(renames).toEqual([])
    expect(input.renderedValue).toBe('Chrome on macOS')

    // After Esc, Enter renames once.
    input.focus()
    input.type('  Work Chrome  ')
    input.keyDown('Enter')
    input.setShown(current)
    expect(renames).toEqual(['Work Chrome'])

    // Normal blur renames once.
    input.focus()
    input.type('Personal Chrome')
    input.blur()
    expect(renames).toEqual(['Work Chrome', 'Personal Chrome'])
  })

  it('DeviceNameField in host-page.tsx cancels on Esc and renames once on Enter/blur', () => {
    let deviceName = 'Studio Mac'
    const renames: string[] = []
    const input = createDeferredInputHarness({
      initialShown: deviceName,
      onCommit: (draft) => {
        const resolved = resolveDeviceNameCommit(draft, deviceName)
        if (resolved.changed) {
          deviceName = resolved.value
          renames.push(resolved.value)
        }
        return resolved.outcome
      },
    })

    // Modify then Esc -> 0 rename requests.
    input.focus()
    input.type('Desk Mac')
    input.keyDown('Escape')
    expect(renames).toEqual([])
    expect(input.renderedValue).toBe('Studio Mac')

    // Clear then Esc -> 0 rename requests.
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(renames).toEqual([])
    expect(input.renderedValue).toBe('Studio Mac')

    // Over-length name is rejected without writing.
    input.focus()
    input.type('a'.repeat(DEVICE_NAME_CHARS + 1))
    input.blur()
    expect(renames).toEqual([])
    expect(input.renderedValue).toBe('Studio Mac')

    // After Esc, Enter renames once.
    input.focus()
    input.type('  Desk Mac  ')
    input.keyDown('Enter')
    input.setShown(deviceName)
    expect(renames).toEqual(['Desk Mac'])

    // Normal blur renames once.
    input.focus()
    input.type('Lab Mac')
    input.blur()
    expect(renames).toEqual(['Desk Mac', 'Lab Mac'])
  })

  it('DirectPortField in remote-direct.tsx cancels on Esc without opening confirm dialog', () => {
    let port: number | null = 8443
    const promptedPorts: number[] = []
    const input = createDeferredInputHarness({
      initialShown: String(port),
      onCommit: (draft) => {
        const resolved = resolveDirectPortCommit(draft, port)
        if (resolved.askPort !== null) promptedPorts.push(resolved.askPort)
        return resolved.outcome
      },
    })

    // Modify valid port then Esc -> 0 confirmation prompts, reverts cleanly.
    input.focus()
    input.type('18888')
    input.keyDown('Escape')
    expect(promptedPorts).toEqual([])
    expect(input.renderedValue).toBe('8443')

    // Clear then Esc -> 0 prompts.
    input.focus()
    input.type('')
    input.keyDown('Escape')
    expect(promptedPorts).toEqual([])
    expect(input.renderedValue).toBe('8443')

    // Invalid port kept on blur, cleared on Esc.
    input.focus()
    input.type('99999')
    expect(input.blur()).toBe('kept')
    expect(promptedPorts).toEqual([])
    input.focus()
    input.keyDown('Escape')
    expect(input.renderedValue).toBe('8443')

    // After Esc, Enter prompts once and keeps draft until settled via clear().
    input.focus()
    input.type('18888')
    input.keyDown('Enter')
    expect(promptedPorts).toEqual([18888])
    expect(input.renderedValue).toBe('18888')
    port = 18888
    input.setShown(String(port))
    input.clear()
    expect(input.renderedDraft).toBeNull()
    expect(input.renderedValue).toBe('18888')

    // Normal blur prompts once for a new port.
    input.focus()
    input.type('19999')
    input.blur()
    expect(promptedPorts).toEqual([18888, 19999])
  })
})
