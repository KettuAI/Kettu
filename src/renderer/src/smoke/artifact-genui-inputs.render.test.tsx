// Regression tests for numeric properties inputs in diagrams and canvases (#11795, #11799),
// GenUI number_input editing and submit flushing (#11800), and PageSheet contents list switching
// after in-page links in virtual sandbox mode (#11796).

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasPage } from '@shared/canvas-doc'
import type { DiagramNode } from '@shared/diagram/format'
import type { GenUiEntry } from '@shared/thread'
import { TweakCard } from '@renderer/features/artifacts/canvas-editor-panels'
import { DiagramPropsCard } from '@renderer/features/artifacts/diagram-props-card'
import { PageSheet } from '@renderer/features/artifacts/page-sheet'
import { NO_SHELL, ShellContext } from '@renderer/features/artifacts/viewer-shell-context'
import { setVirtualFrameHost } from '@renderer/features/artifacts/virtual-frame-host'
import { GenUiCardView } from '@renderer/features/session/genui/genui-card'
import { applyLanguage } from '@renderer/lib/i18n'
import type { VirtualFrameHost } from '@renderer/web/virtual-frames'

const originalResizeObserver = window.ResizeObserver

beforeEach(async () => {
  await applyLanguage('en')
  window.ResizeObserver = class {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
    }
    observe(target: Element) {
      this.cb(
        [{ target, contentRect: { width: 1200, height: 800 } } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      )
    }
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  setVirtualFrameHost(null)
  window.ResizeObserver = originalResizeObserver
})

describe('DiagramPropsCard numeric geometry fields', () => {
  it('restores original values on blank or invalid input and still commits 0, negative, and decimal values', () => {
    const node: DiagramNode = {
      id: 'n1',
      shape: 'step',
      text: 'Process',
      x: 320,
      y: 240,
      w: 160,
      h: 64,
    }
    const onUpdateNodeBox = vi.fn()
    const view = render(
      <DiagramPropsCard
        editMode
        selectedNodes={[node]}
        selectedEdge={null}
        heldAgent={null}
        canUndo={false}
        onUndo={() => {}}
        onChangeShape={() => {}}
        onRecolor={() => {}}
        onUpdateNodeText={() => {}}
        onUpdateNodeBox={onUpdateNodeBox}
        onAlign={() => {}}
        onDuplicate={() => {}}
        onDelete={() => {}}
        onUpdateEdge={() => {}}
        onReverseEdge={() => {}}
        onComment={() => {}}
        onAsk={() => {}}
        onOpenSession={() => {}}
      />,
    )

    const xInput = view.getByLabelText('X') as HTMLInputElement
    const yInput = view.getByLabelText('Y') as HTMLInputElement
    const wInput = view.getByLabelText('Width') as HTMLInputElement
    const hInput = view.getByLabelText('Height') as HTMLInputElement

    // Blank and whitespace-only edits restore the previous values without updating the node.
    for (const [input, expected] of [
      [xInput, '320'],
      [yInput, '240'],
      [wInput, '160'],
      [hInput, '64'],
    ] as const) {
      fireEvent.change(input, { target: { value: '' } })
      fireEvent.blur(input)
      expect(input.value).toBe(expected)

      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.blur(input)
      expect(input.value).toBe(expected)
    }
    expect(onUpdateNodeBox).not.toHaveBeenCalled()

    // Explicit 0, negative, and decimal values still commit normally.
    fireEvent.change(xInput, { target: { value: '0' } })
    fireEvent.blur(xInput)
    expect(onUpdateNodeBox).toHaveBeenLastCalledWith('n1', { x: 0 })

    fireEvent.change(yInput, { target: { value: '-40' } })
    fireEvent.blur(yInput)
    expect(onUpdateNodeBox).toHaveBeenLastCalledWith('n1', { y: -40 })

    fireEvent.change(wInput, { target: { value: '180.6' } })
    fireEvent.blur(wInput)
    expect(onUpdateNodeBox).toHaveBeenLastCalledWith('n1', { w: 181 })
  })
})

describe('Canvas FramePropertiesBody numeric geometry fields', () => {
  it('restores original values on blank or invalid input and still commits 0, negative, and decimal values', () => {
    const page: CanvasPage = {
      id: 'p1',
      canvas: 'c1',
      file: 'p1.html',
      name: 'Landing',
      x: 320,
      y: 240,
      width: 1280,
      height: 720,
      locked: false,
    }
    const onUpdateFrame = vi.fn()
    const view = render(
      <TweakCard
        artifactId="art_canvas_props"
        version={1}
        page={page}
        params={null}
        frameOf={() => null}
        readOnly={false}
        editMode
        onUpdateFrame={onUpdateFrame}
      />,
    )

    const xInput = view.getByLabelText('X') as HTMLInputElement
    const yInput = view.getByLabelText('Y') as HTMLInputElement
    const wInput = view.getByLabelText('Width') as HTMLInputElement
    const hInput = view.getByLabelText('Height') as HTMLInputElement

    for (const [input, expected] of [
      [xInput, '320'],
      [yInput, '240'],
      [wInput, '1280'],
      [hInput, '720'],
    ] as const) {
      fireEvent.change(input, { target: { value: '' } })
      fireEvent.blur(input)
      expect(input.value).toBe(expected)

      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.blur(input)
      expect(input.value).toBe(expected)
    }
    expect(onUpdateFrame).not.toHaveBeenCalled()

    // Explicit 0, negative, decimal, and out-of-range dimensions still commit as expected.
    fireEvent.change(xInput, { target: { value: '0' } })
    fireEvent.blur(xInput)
    expect(onUpdateFrame).toHaveBeenLastCalledWith(page, { x: 0 })

    fireEvent.change(yInput, { target: { value: '-50' } })
    fireEvent.blur(yInput)
    expect(onUpdateFrame).toHaveBeenLastCalledWith(page, { y: -50 })

    fireEvent.change(wInput, { target: { value: '800.6' } })
    fireEvent.blur(wInput)
    expect(onUpdateFrame).toHaveBeenLastCalledWith(page, { width: 801 })

    fireEvent.change(hInput, { target: { value: '0' } })
    fireEvent.blur(hInput)
    expect(onUpdateFrame).toHaveBeenLastCalledWith(page, { height: 64 })
  })
})

function makeNumberCardEntry(
  id: string,
  count: number,
  options: { min?: number; max?: number; step?: number } = {},
): GenUiEntry {
  return {
    id,
    kind: 'genui',
    format: 1,
    after: null,
    at: 1,
    title: 'Configure replicas',
    mode: 'spec',
    interaction: 'blocking',
    status: 'waiting',
    initialState: { count },
    state: { count },
    spec: {
      format: 1,
      body: [
        {
          type: 'number_input',
          bind: 'count',
          label: 'Replicas',
          ...(options.min !== undefined ? { min: options.min } : {}),
          ...(options.max !== undefined ? { max: options.max } : {}),
          ...(options.step !== undefined ? { step: options.step } : {}),
        },
      ],
      footer: {
        summaryTemplate: 'Count: {{count}}',
        actions: [{ type: 'button', actionId: 'apply', label: 'Apply', variant: 'primary' }],
      },
    },
  }
}

describe('GenUiCardView number_input editing', () => {
  it('allows clearing and intermediate values without mid-keystroke clamping, and clamps on blur or Enter', () => {
    const onSaveState = vi.fn()
    const entry = makeNumberCardEntry('genui-num-edit', 25, { min: 10, max: 100 })
    const view = render(
      <GenUiCardView entry={entry} stateKey="s1:genui-num-edit" callbacks={{ onSaveState }} />,
    )

    const input = view.getByLabelText('Replicas') as HTMLInputElement
    expect(input.value).toBe('25')

    // Clearing the field must leave it empty rather than snapping to 0 or min.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input.value).toBe('')

    // Typing an intermediate value below min must not snap to 10 before the second digit is typed.
    fireEvent.change(input, { target: { value: '5' } })
    expect(input.value).toBe('5')

    fireEvent.change(input, { target: { value: '50' } })
    expect(input.value).toBe('50')
    fireEvent.blur(input)
    expect(input.value).toBe('50')

    // Blurring an empty input restores the value from the start of this edit (50).
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input.value).toBe('')
    fireEvent.blur(input)
    expect(input.value).toBe('50')

    // Pressing Enter clamps an out-of-range value into [min, max].
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '5' } })
    expect(input.value).toBe('5')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input.value).toBe('10')

    // Blurring an above-max value clamps to max.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '250' } })
    expect(input.value).toBe('250')
    fireEvent.blur(input)
    expect(input.value).toBe('100')
  })

  it('submits the latest value typed in the input even when clicking Submit before blur', async () => {
    const onSubmit = vi.fn()
    const entry = makeNumberCardEntry('genui-num-submit', 25, { min: 10, max: 100 })
    const view = render(
      <GenUiCardView entry={entry} stateKey="s1:genui-num-submit" callbacks={{ onSubmit }} />,
    )

    const input = view.getByLabelText('Replicas') as HTMLInputElement
    const submitBtn = view.getByRole('button', { name: 'Apply' })

    // Type an out-of-range value ("5" < min 10) and click Submit directly without blurring.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '5' } })
    expect(input.value).toBe('5')

    fireEvent.click(submitBtn)
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'apply',
        summary: 'Count: 10',
        state: { count: 10 },
      }),
    )
  })

  it('tracks external state updates when the input is not being edited and resets active drafts on Reset', () => {
    const entry1 = makeNumberCardEntry('genui-num-sync', 25, { min: 10, max: 100 })
    const view = render(<GenUiCardView entry={entry1} stateKey="s1:genui-num-sync" />)

    const input = view.getByLabelText('Replicas') as HTMLInputElement
    expect(input.value).toBe('25')

    const entry2 = { ...entry1, state: { count: 72 } }
    view.rerender(<GenUiCardView entry={entry2} stateKey="s1:genui-num-sync" />)
    expect(input.value).toBe('72')

    // Editing a field to an in-range value makes Reset appear; clicking Reset discards an active
    // half-typed draft and restores initialState.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '50' } })
    expect(input.value).toBe('50')
    fireEvent.change(input, { target: { value: '5' } })
    expect(input.value).toBe('5')

    const resetBtn = view.getByRole('button', { name: 'Reset to defaults' })
    fireEvent.click(resetBtn)
    expect(input.value).toBe('25')

    // Stepping with buttons and arrow keys respects bounds and updates the input.
    fireEvent.click(view.getByRole('button', { name: 'Increase Replicas' }))
    expect(input.value).toBe('26')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.value).toBe('25')
  })

  it('supports unbounded negative and decimal values and restores fallback when submitted empty', async () => {
    const onSubmit = vi.fn()
    const entry = makeNumberCardEntry('genui-num-unbounded', 12, { step: 0.5 })
    const view = render(
      <GenUiCardView entry={entry} stateKey="s1:genui-num-unbounded" callbacks={{ onSubmit }} />,
    )

    const input = view.getByLabelText('Replicas') as HTMLInputElement
    const submitBtn = view.getByRole('button', { name: 'Apply' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '-' } })
    expect(input.value).toBe('-')
    fireEvent.change(input, { target: { value: '-15.5' } })
    expect(input.value).toBe('-15.5')
    fireEvent.blur(input)
    expect(input.value).toBe('-15.5')

    // Clear and click Submit directly without blurring: restores -15.5 instead of submitting 0.
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input.value).toBe('')
    fireEvent.click(submitBtn)
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'apply',
        state: { count: -15.5 },
      }),
    )
  })

  it('restores the value from edit start after backspacing character-by-character to empty (without min and with min)', () => {
    // Without min: 120 -> 12 -> 1 -> '' -> blur must restore 120 (not 1) and sync card state.
    const unboundedEntry = makeNumberCardEntry('genui-num-bs-unbounded', 120)
    const view1 = render(
      <GenUiCardView entry={unboundedEntry} stateKey="s1:genui-num-bs-unbounded" />,
    )
    const input1 = view1.getByLabelText('Replicas') as HTMLInputElement

    fireEvent.focus(input1)
    fireEvent.change(input1, { target: { value: '12' } })
    expect(view1.getByText('Count: 12')).toBeTruthy()
    fireEvent.change(input1, { target: { value: '1' } })
    expect(view1.getByText('Count: 1')).toBeTruthy()
    fireEvent.change(input1, { target: { value: '' } })
    expect(input1.value).toBe('')
    fireEvent.blur(input1)
    expect(input1.value).toBe('120')
    expect(view1.getByText('Count: 120')).toBeTruthy()
    view1.unmount()

    // With min: 10: 120 -> 12 -> 1 -> '' -> blur must restore 120 (not 12) and sync card state.
    const boundedEntry = makeNumberCardEntry('genui-num-bs-min', 120, { min: 10, max: 500 })
    const view2 = render(<GenUiCardView entry={boundedEntry} stateKey="s1:genui-num-bs-min" />)
    const input2 = view2.getByLabelText('Replicas') as HTMLInputElement

    fireEvent.focus(input2)
    fireEvent.change(input2, { target: { value: '12' } })
    expect(view2.getByText('Count: 12')).toBeTruthy()
    fireEvent.change(input2, { target: { value: '1' } })
    expect(input2.value).toBe('1')
    fireEvent.change(input2, { target: { value: '' } })
    expect(input2.value).toBe('')
    fireEvent.blur(input2)
    expect(input2.value).toBe('120')
    expect(view2.getByText('Count: 120')).toBeTruthy()
  })

  it('submits the value from edit start when clicking Submit after backspacing to empty', async () => {
    const onSubmit = vi.fn()
    const entry = makeNumberCardEntry('genui-num-bs-submit', 120, { min: 10, max: 500 })
    const view = render(
      <GenUiCardView entry={entry} stateKey="s1:genui-num-bs-submit" callbacks={{ onSubmit }} />,
    )
    const input = view.getByLabelText('Replicas') as HTMLInputElement
    const submitBtn = view.getByRole('button', { name: 'Apply' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'apply',
        summary: 'Count: 120',
        state: { count: 120 },
      }),
    )
  })

  it('restores the value from edit start when replaced with "-" or non-numeric text and blurred', () => {
    const entry = makeNumberCardEntry('genui-num-invalid-restore', 120)
    const view = render(<GenUiCardView entry={entry} stateKey="s1:genui-num-invalid-restore" />)
    const input = view.getByLabelText('Replicas') as HTMLInputElement

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '-' } })
    fireEvent.blur(input)
    expect(input.value).toBe('120')
    expect(view.getByText('Count: 120')).toBeTruthy()

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.blur(input)
    expect(input.value).toBe('120')
    expect(view.getByText('Count: 120')).toBeTruthy()
  })

  it('steps from the edit-start value when clicking + after clearing, and resets edit start after stepping or external updates', () => {
    const entry = makeNumberCardEntry('genui-num-clear-step', 120, { min: 10, max: 500 })
    const view = render(<GenUiCardView entry={entry} stateKey="s1:genui-num-clear-step" />)
    const input = view.getByLabelText('Replicas') as HTMLInputElement
    const incBtn = view.getByRole('button', { name: 'Increase Replicas' })

    // Backspace 120 -> 12 -> 1 -> '', then click + -> must step from 120 to 121 (not 13).
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(incBtn)
    expect(input.value).toBe('121')
    expect(view.getByText('Count: 121')).toBeTruthy()

    // Subsequent edit cleared and blurred restores 121 (not the earlier 120).
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input.value).toBe('121')

    // ArrowUp updates the baseline to 122 so clearing later restores 122.
    fireEvent.focus(input)
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.value).toBe('122')
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input.value).toBe('122')

    // External update when not editing updates the baseline to 200.
    view.rerender(
      <GenUiCardView
        entry={{ ...entry, state: { count: 200 } }}
        stateKey="s1:genui-num-clear-step"
      />,
    )
    expect(input.value).toBe('200')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '20' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input.value).toBe('200')

    // Resetting the card clears the baseline so clearing a subsequent edit restores initialState (120).
    fireEvent.click(view.getByRole('button', { name: 'Reset to defaults' }))
    expect(input.value).toBe('120')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input.value).toBe('120')
  })
})

describe('PageSheet virtual sandbox contents list after in-page link', () => {
  it('loads a page picked from the contents list even when it was previously reached via an in-page link', async () => {
    const preparedUrls: string[] = []
    const fakeHost: VirtualFrameHost = {
      prepare: vi.fn(async (src: string) => {
        preparedUrls.push(src)
        const channel = new MessageChannel()
        return {
          sandboxPath: '/sandbox.html',
          search: '',
          html: '<html></html>',
          strict: true,
          vfsPort: channel.port1,
          dispose: () => {
            channel.port1.close()
            channel.port2.close()
          },
        }
      }),
      onStrictUpgrade: () => () => {},
      allowCapability: () => false,
    }
    setVirtualFrameHost(fakeHost)

    const leftSlot = document.createElement('div')
    document.body.appendChild(leftSlot)
    const shellValue = {
      ...NO_SHELL,
      targets: { ...NO_SHELL.targets, left: leftSlot },
    }

    const rows = [
      { id: 'index.html', name: 'index.html', changed: false, mark: null, comments: 0 },
      { id: 'about.html', name: 'about.html', changed: false, mark: null, comments: 0 },
    ]
    const paths = new Set(['index.html', 'about.html'])

    function Harness({ version = 1, reloads = 0 }: { version?: number; reloads?: number }) {
      const [file, setFile] = useState<string | null>(null)
      return (
        <ShellContext.Provider value={shellValue}>
          <PageSheet
            id="art_virtual_nav"
            panel="main"
            url="https://app.test/frame/tok/"
            shown={{
              version,
              title: 'Docs',
              files: paths.size,
              canvas: null,
              doc: null,
              paths,
              sums: null,
              loadFrom: new Map(),
            }}
            title="Docs"
            reloads={reloads}
            since={1}
            before={null}
            stopped={false}
            onRestart={() => {}}
            onReload={() => {}}
            compare={null}
            agent={null}
            ask={null}
            writer={null}
            rows={rows}
            file={file}
            onFile={setFile}
          />
        </ShellContext.Provider>
      )
    }

    const view = render(<Harness />)
    try {
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(1)
      })
      expect(preparedUrls[0]).toContain('/_kettu/v/1/')

      const sendInPageNav = (path: string) => {
        const frame = view.container.querySelector('iframe') as HTMLIFrameElement
        const nonce = frame.getAttribute('src')!.split('#')[1]!
        const fakeWin = { postMessage: vi.fn() } as unknown as Window
        Object.defineProperty(frame, 'contentWindow', { value: fakeWin, configurable: true })
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: fakeWin,
              data: { kettuSandbox: 'navigate', nonce, path, search: '' },
            }),
          )
        })
      }

      // Grab the nonce from the sandbox shell iframe src and simulate an in-page navigation to about.html.
      await waitFor(() => {
        const iframe = view.container.querySelector('iframe')
        expect(iframe?.getAttribute('src')).toContain('#')
      })
      sendInPageNav('about.html')

      await waitFor(() => {
        expect(preparedUrls).toHaveLength(2)
      })
      expect(preparedUrls[1]).toContain('/_kettu/v/1/about.html')

      // Switch to index.html via the contents list.
      const items = Array.from(leftSlot.querySelectorAll<HTMLElement>('[role="treeitem"]'))
      const indexRow = items
        .find((el) => el.dataset.id === 'index.html')!
        .querySelector<HTMLElement>('.ui-tvc__row')!
      const aboutRow = items
        .find((el) => el.dataset.id === 'about.html')!
        .querySelector<HTMLElement>('.ui-tvc__row')!

      fireEvent.click(indexRow)
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(3)
      })
      expect(preparedUrls[2]).toContain('/_kettu/v/1/index.html')

      // Clicking about.html again in the contents list must load about.html instead of sticking on index.html.
      fireEvent.click(aboutRow)
      await waitFor(
        () => {
          expect(preparedUrls).toHaveLength(4)
        },
        { timeout: 1500 },
      )
      expect(preparedUrls[3]).toContain('/_kettu/v/1/about.html')

      // Navigating via an in-page link again and then bumping version keeps the navigated file.
      await waitFor(() => {
        const nextIframe = view.container.querySelector('iframe')
        expect(nextIframe?.getAttribute('src')).toContain('#')
      })
      sendInPageNav('index.html')
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(5)
      })
      expect(preparedUrls[4]).toContain('/_kettu/v/1/index.html')

      view.rerender(<Harness version={2} reloads={0} />)
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(6)
      })
      expect(preparedUrls[5]).toContain('/_kettu/v/2/index.html')

      // Manual reload after an in-page link to about.html reloads about.html.
      await waitFor(() => {
        const v2Iframe = view.container.querySelector('iframe')
        expect(v2Iframe?.getAttribute('src')).toContain('#')
      })
      sendInPageNav('about.html')
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(7)
      })
      expect(preparedUrls[6]).toContain('/_kettu/v/2/about.html')

      view.rerender(<Harness version={2} reloads={1} />)
      await waitFor(() => {
        expect(preparedUrls).toHaveLength(8)
      })
      expect(preparedUrls[7]).toContain('/_kettu/v/2/about.html')
    } finally {
      leftSlot.remove()
    }
  })
})
