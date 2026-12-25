// Regression tests for the real CanvasEditor component: Shift-constrained drag snapping and
// out-of-order deletion undo preserving saved frame order and navigation.

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyCanvasOps,
  parseCanvasDoc,
  stringifyCanvasDoc,
  type CanvasDoc,
  type CanvasOp,
  type CanvasPage,
} from '@shared/canvas-doc'
import { Toaster } from '@renderer/components/ui/toast'
import { CanvasControls } from '@renderer/features/artifacts/canvas-controls'
import { CanvasEditor } from '@renderer/features/artifacts/canvas-editor'
import { useCanvasDoc, type CanvasDocState } from '@renderer/features/artifacts/use-canvas-doc'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  clearArtifactViewerState,
  saveCamera,
  setViewerState,
  viewerStateOf,
} from '@renderer/stores/artifact-viewer'
import { receiveArtifactEvent } from '@renderer/stores/artifacts'
import { useConnectionStore } from '@renderer/stores/connection'

const { kettu } = window

function makePage(
  id: string,
  name: string,
  x: number,
  y: number,
  width = 240,
  height = 200,
): CanvasPage {
  return {
    id,
    canvas: 'c1',
    file: `${id}.html`,
    name,
    x,
    y,
    width,
    height,
    locked: false,
  }
}

function makeDoc(pages: CanvasPage[]): CanvasDoc {
  return {
    format: 1,
    canvases: [{ id: 'c1', name: 'Page 1' }],
    pages,
    notes: [],
  }
}

interface FakeCanvasHost {
  doc: CanvasDoc
  version: number
  seq: number
  submittedOps: CanvasOp[][]
  savedVersions: string[]
  save(): void
  applyRemoteOps(ops: CanvasOp[], remoteClient?: string): void
  pushAgentDoc(doc: CanvasDoc): void
  restore(): void
}

function createFakeCanvasHost(artifactId: string, initial: CanvasDoc): FakeCanvasHost {
  let doc = parseCanvasDoc(stringifyCanvasDoc(initial))
  let version = 1
  let seq = 1
  const submittedOps: CanvasOp[][] = []
  const savedVersions: string[] = [stringifyCanvasDoc(doc)]

  const request = (method: string, params: unknown) => {
    if (method === 'artifacts.canvas') {
      return Promise.resolve({ version, seq, doc, legacy: false, unsaved: null })
    }
    if (method === 'artifacts.canvasOps') {
      const { ops, client, clientSeq } = params as {
        id: string
        ops: CanvasOp[]
        client: string
        clientSeq: number
      }
      submittedOps.push(ops)
      doc = applyCanvasOps(doc, ops)
      seq += 1
      const currentSeq = seq
      queueMicrotask(() => {
        receiveArtifactEvent(
          { type: 'artifacts.canvas', id: artifactId, seq: currentSeq, ops, client, clientSeq },
          null,
        )
      })
      return Promise.resolve({ seq: currentSeq })
    }
    if (method === 'artifacts.canvasSave') {
      version += 1
      savedVersions.push(stringifyCanvasDoc(doc))
      return Promise.resolve({ saved: true, version, unsaved: null })
    }
    if (method === 'artifacts.edits') return Promise.resolve(undefined)
    return kettu.agents.request(method as never, params as never)
  }

  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })

  return {
    get doc() {
      return doc
    },
    get version() {
      return version
    },
    get seq() {
      return seq
    },
    submittedOps,
    savedVersions,
    save() {
      version += 1
      savedVersions.push(stringifyCanvasDoc(doc))
      receiveArtifactEvent(
        {
          type: 'artifacts.canvas',
          id: artifactId,
          seq,
          version,
          savedSeq: seq,
          savedVersion: version,
        },
        null,
      )
    },
    applyRemoteOps(ops: CanvasOp[], remoteClient = 'remote-window') {
      doc = applyCanvasOps(doc, ops)
      seq += 1
      receiveArtifactEvent(
        { type: 'artifacts.canvas', id: artifactId, seq, ops, client: remoteClient },
        null,
      )
    },
    pushAgentDoc(nextDoc: CanvasDoc) {
      doc = parseCanvasDoc(stringifyCanvasDoc(nextDoc))
      version += 1
      seq += 1
      savedVersions.push(stringifyCanvasDoc(doc))
      receiveArtifactEvent({ type: 'artifacts.canvas', id: artifactId, seq, version, doc }, null)
    },
    restore() {
      Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
    },
  }
}

function CanvasHarness({
  artifactId,
  controls,
  onCanvas,
}: {
  artifactId: string
  controls: CanvasControls
  onCanvas: (state: CanvasDocState) => void
}) {
  const canvas = useCanvasDoc(artifactId, true)
  onCanvas(canvas)
  return (
    <div className="avs">
      <CanvasEditor
        artifactId={artifactId}
        panel="test"
        url={`kettu-artifact://local/${artifactId}/`}
        version={canvas.version ?? 1}
        loadFrom={new Map()}
        title="Canvas"
        canvas={canvas}
        files={new Set()}
        readOnly={false}
        mode="edit"
        controls={controls}
        actions={null}
        agents={[]}
        following={null}
        sessionName={() => 'Agent'}
        reloads={0}
        changed={new Set()}
        marking={false}
        comments={new Map()}
        ask={null}
      />
      <Toaster />
    </div>
  )
}

function stubStageGeometry(stage: HTMLElement): void {
  Object.defineProperty(stage, 'clientWidth', { value: 1200, configurable: true })
  Object.defineProperty(stage, 'clientHeight', { value: 800, configurable: true })
  Object.defineProperty(stage, 'offsetParent', { value: document.body, configurable: true })
  stage.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
}

function pointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  coords: { x: number; y: number; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean },
): void {
  const init = {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    clientX: coords.x,
    clientY: coords.y,
    shiftKey: coords.shiftKey ?? false,
    ctrlKey: coords.ctrlKey ?? false,
    metaKey: coords.metaKey ?? false,
  }
  if (type === 'pointerdown') fireEvent.pointerDown(target, init)
  else if (type === 'pointermove') fireEvent.pointerMove(target, init)
  else fireEvent.pointerUp(target, init)
}

let activeHost: FakeCanvasHost | null = null
const originalSetPointerCapture = HTMLElement.prototype.setPointerCapture

beforeEach(async () => {
  await applyLanguage('en')
  useConnectionStore.setState({ agentHost: 'connected' })
  document.documentElement.dataset.reduceMotion = 'always'
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = vi.fn()
  }
})

afterEach(() => {
  cleanup()
  activeHost?.restore()
  activeHost = null
  clearArtifactViewerState()
  delete document.documentElement.dataset.reduceMotion
  HTMLElement.prototype.setPointerCapture = originalSetPointerCapture
})

async function mountCanvas(artifactId: string, pages: CanvasPage[]) {
  // Start with a fixed 100% camera at (0, 0) so canvas coordinates match screen coordinates 1:1.
  saveCamera(artifactId, 'c1', { x: 0, y: 0, z: 1, fitted: false, cards: null, width: 1200 })
  setViewerState(artifactId, { page: 'c1', selection: [], opened: null })

  const fakeHost = createFakeCanvasHost(artifactId, makeDoc(pages))
  activeHost = fakeHost
  const controls = new CanvasControls()
  let latest: CanvasDocState | null = null

  const view = render(
    <CanvasHarness artifactId={artifactId} controls={controls} onCanvas={(s) => (latest = s)} />,
  )

  await waitFor(() => {
    expect(latest?.doc?.pages.length).toBe(pages.length)
    expect(view.container.querySelectorAll('.k-ce-page').length).toBe(pages.length)
  })

  const stage = view.container.querySelector('.k-ce__stage') as HTMLElement
  const overlay = view.container.querySelector('.k-ce__overlay') as HTMLElement
  const guides = view.container.querySelector('.k-ce-guides') as HTMLElement
  stubStageGeometry(stage)

  return {
    view,
    stage,
    overlay,
    guides,
    host: fakeHost,
    controls,
    get canvas() {
      return latest!
    },
  }
}

describe('CanvasEditor Shift-constrained frame dragging', () => {
  it('locks the constrained axis against snap offsets and hides locked-axis guides while snapping the free axis', async () => {
    // Frame A at (0, 0); B at (500, 5) is within the 7 px snap tolerance on Y;
    // C at (84, 400) is within the 7 px snap tolerance on X when A moves horizontally by +80.
    const { view, overlay, guides, host } = await mountCanvas('art_shift_horiz', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 500, 5),
      makePage('pc', 'C', 84, 400),
    ])

    const frameA = () =>
      view.container.querySelector('.k-ce-page[data-frame-id="pa"]') as HTMLElement

    act(() => {
      pointer(overlay, 'pointerdown', { x: 80, y: 80, shiftKey: true })
      pointer(overlay, 'pointermove', { x: 160, y: 80, shiftKey: true })
    })

    // Free axis (X) snaps +4 onto C at x=84; locked axis (Y) must stay 0 (not +5 onto B).
    expect(frameA().style.translate).toBe('84px 0px')
    const guideAxes = Array.from(guides.children).map((el) => (el as HTMLElement).dataset.axis)
    expect(guideAxes).toContain('x')
    expect(guideAxes).not.toContain('y')

    // Holding Ctrl disables snapping on the free axis too while Shift still constrains diagonal input.
    act(() => {
      pointer(overlay, 'pointermove', { x: 160, y: 98, shiftKey: true, ctrlKey: true })
    })
    expect(frameA().style.translate).toBe('80px 0px')
    expect(guides.children.length).toBe(0)

    // Releasing Ctrl with diagonal pointer motion snaps X (+4) while keeping Y locked at 0.
    act(() => {
      pointer(overlay, 'pointermove', { x: 160, y: 98, shiftKey: true })
    })
    expect(frameA().style.translate).toBe('84px 0px')
    expect(Array.from(guides.children).map((el) => (el as HTMLElement).dataset.axis)).toEqual(['x'])

    act(() => {
      pointer(overlay, 'pointerup', { x: 160, y: 98, shiftKey: true })
    })

    await waitFor(() => {
      expect(host.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 84, y: 0 })
    })
    // No Y op should have been submitted on the locked axis.
    const lastOps = host.submittedOps.at(-1)!
    expect(lastOps).toEqual([{ op: 'set', id: 'pa', key: 'x', value: 84 }])
  })

  it('locks the horizontal axis during vertical Shift-drags while still snapping vertically', async () => {
    // Frame A at (0, 0); B at (5, 400) is within snap tolerance on X;
    // C at (500, 84) is within snap tolerance on Y when A moves vertically by +80.
    const { view, overlay, guides, host } = await mountCanvas('art_shift_vert', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 5, 400),
      makePage('pc', 'C', 500, 84),
    ])

    const frameA = () =>
      view.container.querySelector('.k-ce-page[data-frame-id="pa"]') as HTMLElement

    act(() => {
      pointer(overlay, 'pointerdown', { x: 80, y: 80, shiftKey: true })
      pointer(overlay, 'pointermove', { x: 80, y: 160, shiftKey: true })
    })

    expect(frameA().style.translate).toBe('0px 84px')
    const guideAxes = Array.from(guides.children).map((el) => (el as HTMLElement).dataset.axis)
    expect(guideAxes).toContain('y')
    expect(guideAxes).not.toContain('x')

    act(() => {
      pointer(overlay, 'pointerup', { x: 80, y: 160, shiftKey: true })
    })

    await waitFor(() => {
      expect(host.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 0, y: 84 })
    })
    expect(host.submittedOps.at(-1)).toEqual([{ op: 'set', id: 'pa', key: 'y', value: 84 }])
  })

  it('keeps multi-selected group Shift-drag locked on the constrained axis and arrow nudges exact', async () => {
    const { view, stage, overlay, guides, host } = await mountCanvas('art_shift_multi', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 0, 260),
      makePage('pc', 'C', 500, 5),
    ])

    // Select both A and B, then Shift-drag the group horizontally by +80.
    act(() => {
      setViewerState('art_shift_multi', { selection: ['pa', 'pb'] })
    })
    act(() => {
      pointer(overlay, 'pointerdown', { x: 80, y: 80, shiftKey: true })
      pointer(overlay, 'pointermove', { x: 160, y: 80, shiftKey: true })
    })

    expect(
      (view.container.querySelector('.k-ce-page[data-frame-id="pa"]') as HTMLElement).style
        .translate,
    ).toBe('80px 0px')
    expect(
      (view.container.querySelector('.k-ce-page[data-frame-id="pb"]') as HTMLElement).style
        .translate,
    ).toBe('80px 0px')
    expect(guides.children.length).toBe(0)

    act(() => {
      pointer(overlay, 'pointerup', { x: 160, y: 80, shiftKey: true })
    })

    await waitFor(() => {
      expect(host.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 80, y: 0 })
      expect(host.doc.pages.find((p) => p.id === 'pb')).toMatchObject({ x: 80, y: 260 })
    })

    // Shift+ArrowRight nudges both selected frames by +80 on X only (no Y drift).
    act(() => {
      stage.focus()
      fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 160, y: 0 })
      expect(host.doc.pages.find((p) => p.id === 'pb')).toMatchObject({ x: 160, y: 260 })
    })
  })

  it('draws no locked-axis guide even when another frame already aligns on the locked axis', async () => {
    const { view, overlay, guides, host } = await mountCanvas('art_shift_aligned', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 500, 0),
    ])

    act(() => {
      pointer(overlay, 'pointerdown', { x: 80, y: 80, shiftKey: true })
      pointer(overlay, 'pointermove', { x: 160, y: 80, shiftKey: true })
    })

    expect(
      (view.container.querySelector('.k-ce-page[data-frame-id="pa"]') as HTMLElement).style
        .translate,
    ).toBe('80px 0px')
    expect(guides.children.length).toBe(0)

    act(() => {
      pointer(overlay, 'pointerup', { x: 160, y: 80, shiftKey: true })
    })

    await waitFor(() => {
      expect(host.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 80, y: 0 })
    })
  })
})

describe('CanvasEditor out-of-order delete undo preserves frame order', () => {
  it('restores A, B, C order and Right-arrow navigation when undoing the older delete toast first', async () => {
    const { view, stage, overlay, host } = await mountCanvas('art_undo_order', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 400, 0),
      makePage('pc', 'C', 800, 0),
    ])

    // Select A and press Delete.
    act(() => {
      pointer(overlay, 'pointerdown', { x: 80, y: 80 })
      pointer(overlay, 'pointerup', { x: 80, y: 80 })
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'Delete' })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pb', 'pc'])
    })

    // Select B and press Delete.
    act(() => {
      pointer(overlay, 'pointerdown', { x: 480, y: 80 })
      pointer(overlay, 'pointerup', { x: 480, y: 80 })
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'Delete' })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pc'])
    })

    // Click Undo on the older "Removed A" toast.
    await waitFor(() => {
      const toasts = Array.from(document.querySelectorAll('[data-toast-id]'))
      expect(toasts.some((el) => el.textContent?.includes('A'))).toBe(true)
    })
    const removedAToast = Array.from(document.querySelectorAll('[data-toast-id]')).find((el) =>
      el.querySelector('.ui-ts__title')?.textContent?.includes('A'),
    )!
    const undoAButton = removedAToast.querySelector('button.ui-ts__action') as HTMLButtonElement
    act(() => {
      fireEvent.click(undoAButton)
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pc'])
    })

    // Click empty canvas to clear selection and focus the stage, then Ctrl+Z to undo B.
    act(() => {
      pointer(overlay, 'pointerdown', { x: 20, y: 500 })
      pointer(overlay, 'pointerup', { x: 20, y: 500 })
    })
    act(() => {
      stage.focus()
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })

    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pc'])
    })

    // Verify saved canvas.json preserves A, B, C order and DOM order matches.
    act(() => {
      host.save()
    })
    const savedDoc = parseCanvasDoc(host.savedVersions.at(-1)!)
    expect(savedDoc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pc'])
    const domOrder = Array.from(view.container.querySelectorAll('.k-ce-page')).map(
      (el) => (el as HTMLElement).dataset.frameId,
    )
    expect(domOrder).toEqual(['pa', 'pb', 'pc'])

    // Clear selection and press ArrowRight: must select A (first frame), not B.
    act(() => {
      setViewerState('art_undo_order', { selection: [] })
    })
    act(() => {
      stage.focus()
      fireEvent.keyDown(stage, { key: 'ArrowRight' })
    })
    expect(viewerStateOf('art_undo_order').selection).toEqual(['pa'])
  })

  it('restores original order for 4 frames across out-of-order undo, redo, and undo again', async () => {
    const { stage, overlay, host } = await mountCanvas('art_undo_four', [
      makePage('pa', 'A', 0, 0),
      makePage('pb', 'B', 300, 0),
      makePage('pc', 'C', 600, 0),
      makePage('pd', 'D', 900, 0),
    ])

    // Delete A, then B, then C individually.
    for (const [x, remaining] of [
      [80, ['pb', 'pc', 'pd']],
      [380, ['pc', 'pd']],
      [680, ['pd']],
    ] as const) {
      act(() => {
        pointer(overlay, 'pointerdown', { x, y: 80 })
        pointer(overlay, 'pointerup', { x, y: 80 })
      })
      act(() => {
        fireEvent.keyDown(window, { key: 'Delete' })
      })
      await waitFor(() => {
        expect(host.doc.pages.map((p) => p.id)).toEqual([...remaining])
      })
    }

    // Undo the oldest toast ("Removed A") first.
    await waitFor(() => {
      expect(
        Array.from(document.querySelectorAll('[data-toast-id]')).some((el) =>
          el.querySelector('.ui-ts__title')?.textContent?.includes('A'),
        ),
      ).toBe(true)
    })
    const toastA = Array.from(document.querySelectorAll('[data-toast-id]')).find((el) =>
      el.querySelector('.ui-ts__title')?.textContent?.includes('A'),
    )!
    act(() => {
      fireEvent.click(toastA.querySelector('button.ui-ts__action')!)
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pd'])
    })

    // Undo C (top), then undo B (top) via Ctrl+Z -> [pa, pb, pc, pd].
    act(() => {
      stage.focus()
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pc', 'pd'])
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pc', 'pd'])
    })

    // Redo B and C via Ctrl+Shift+Z, then undo both again via Ctrl+Z -> [pa, pb, pc, pd].
    act(() => {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pc', 'pd'])
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pd'])
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pc', 'pd'])
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pc', 'pd'])
    })
  })

  it('keeps frame order accurate when another window or agent edits concurrently before undo', async () => {
    const pageA = makePage('pa', 'A', 0, 0)
    const { stage, overlay, host } = await mountCanvas('art_undo_collab', [
      pageA,
      makePage('pb', 'B', 400, 0),
      makePage('pc', 'C', 800, 0),
    ])

    // Another window deletes A; local user then deletes B.
    act(() => {
      host.applyRemoteOps([{ op: 'remove', id: 'pa' }])
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pb', 'pc'])
    })

    act(() => {
      pointer(overlay, 'pointerdown', { x: 480, y: 80 })
      pointer(overlay, 'pointerup', { x: 480, y: 80 })
    })
    act(() => {
      fireEvent.keyDown(window, { key: 'Delete' })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pc'])
    })

    // Another window restores A and an agent prepends X before A and C.
    act(() => {
      host.applyRemoteOps([
        { op: 'add', object: { type: 'page', ...pageA } },
        { op: 'order', id: 'pa', index: 0 },
      ])
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['pa', 'pc'])
    })

    act(() => {
      host.pushAgentDoc({
        ...host.doc,
        pages: [makePage('px', 'X', -400, 0), ...host.doc.pages],
      })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['px', 'pa', 'pc'])
    })

    // Local user presses Ctrl+Z to undo deleting B: B must return between A and C.
    act(() => {
      stage.focus()
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    })
    await waitFor(() => {
      expect(host.doc.pages.map((p) => p.id)).toEqual(['px', 'pa', 'pb', 'pc'])
    })
  })
})
