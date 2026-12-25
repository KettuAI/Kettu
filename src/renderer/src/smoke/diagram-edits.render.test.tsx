// Regression tests for concurrent diagram edits, held-node conflicts, and Mermaid card sync:
// every write path must three-way merge its delta onto the latest diagram instead of replacing it.

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { diagramText, parseDiagram, type Diagram } from '@shared/diagram/format'
import { moveNodes, replacePage, updateNodeText } from '@shared/diagram/ops'
import { DiagramMermaidCard } from '@renderer/features/artifacts/diagram-mermaid-card'
import { DiagramSheet } from '@renderer/features/artifacts/diagram-sheet'
import { DiagramStage } from '@renderer/features/artifacts/diagram-stage'
import { drawingOf, type ReadDiagram } from '@renderer/features/artifacts/use-diagram'
import {
  useDiagramEditor,
  type DiagramEditorState,
} from '@renderer/features/artifacts/use-diagram-editor'
import { applyLanguage } from '@renderer/lib/i18n'
import type { DiagramCamera } from '@renderer/viewers/diagram/use-camera'

const { kettu } = window

function makeDiagram(): Diagram {
  return {
    pages: [
      {
        id: 'p1',
        name: 'Flow',
        direction: 'down',
        nodes: [
          { id: 'a', shape: 'start-end', text: 'Order', x: 0, y: 0, w: 124, h: 44 },
          { id: 'b', shape: 'step', text: 'Approve the refund', x: 0, y: 100, w: 148, h: 52 },
          { id: 'c', shape: 'step', text: 'Ship', x: 0, y: 200, w: 148, h: 52 },
          { id: 'd', shape: 'step', text: 'Sign', x: 0, y: 300, w: 148, h: 52 },
        ],
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'c' },
          { from: 'c', to: 'd' },
        ],
      },
    ],
  }
}

function patchHost(
  handler: (method: string, params: unknown) => Promise<unknown> | undefined,
): () => void {
  const request = (method: string, params: unknown) => {
    const handled = handler(method, params)
    return handled ?? kettu.agents.request(method as never, params as never)
  }
  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
  return () => {
    Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
  }
}

let restoreHost: (() => void) | null = null

beforeEach(async () => {
  await applyLanguage('en')
})

afterEach(() => {
  cleanup()
  restoreHost?.()
  restoreHost = null
})

function EditorHarness({
  id,
  read,
  enabled = true,
  onState,
}: {
  id: string
  read: ReadDiagram
  enabled?: boolean
  onState: (state: DiagramEditorState | null) => void
}) {
  const editor = useDiagramEditor(id, read, enabled)
  onState(editor)
  return null
}

describe('useDiagramEditor concurrent edits and held conflicts', () => {
  it('keeps an agent edit to another node across undo and redo', async () => {
    const d1 = makeDiagram()
    let version = 1
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.writeDiagram') {
        const { text } = params as { text: string }
        version += 1
        return Promise.resolve({ version, merged: false, text })
      }
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      return undefined
    })

    let latest: DiagramEditorState | null = null
    const view = render(
      <EditorHarness
        id="art_undo"
        read={{ version: 1, diagram: d1 }}
        onState={(s) => (latest = s)}
      />,
    )

    // User moves `d` by +160 and saves as v2.
    const movedPage = moveNodes(d1.pages[0]!, ['d'], 160, 0)
    const d2 = replacePage(d1, movedPage)
    act(() => {
      latest!.commit(d2, { pageId: 'p1' })
    })
    await act(async () => {
      await latest!.saveNow()
    })
    expect(latest!.version).toBe(2)

    // Agent writes v3 updating node `b`.
    const d3 = replacePage(d2, updateNodeText(d2.pages[0]!, 'b', 'Approve and log it').page)
    version = 3
    view.rerender(
      <EditorHarness
        id="art_undo"
        read={{ version: 3, diagram: d3 }}
        onState={(s) => (latest = s)}
      />,
    )

    // User presses Undo: `d` moves back to 0, while agent's `b` change MUST survive.
    act(() => {
      latest!.undo()
    })
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'd')?.x).toBe(0)
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe(
      'Approve and log it',
    )

    // User presses Redo: `d` returns to 160, and agent's `b` change STILL survives.
    act(() => {
      latest!.redo()
    })
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'd')?.x).toBe(160)
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe(
      'Approve and log it',
    )
  })

  it('saves what was just drawn when an earlier version shows, and never takes that one', async () => {
    const d1 = makeDiagram()
    const d2 = replacePage(d1, updateNodeText(d1.pages[0]!, 'b', 'Approve and log it').page)
    const writes: { baseVersion: number; text: string }[] = []
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.writeDiagram') {
        const { baseVersion, text } = params as { baseVersion: number; text: string }
        writes.push({ baseVersion, text })
        return Promise.resolve({ version: baseVersion + 1, merged: false, text })
      }
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      return undefined
    })

    let latest: DiagramEditorState | null = null
    const show = (version: number, diagram: Diagram, enabled: boolean) => (
      <EditorHarness
        id="art_before"
        read={{ version, diagram }}
        enabled={enabled}
        onState={(s) => (latest = s)}
      />
    )
    const view = render(show(2, d2, true))
    const d3 = replacePage(d2, moveNodes(d2.pages[0]!, ['d'], 160, 0))
    act(() => {
      latest!.commit(d3, { pageId: 'p1' })
    })

    // An earlier version shows before the save's second is over.
    await act(async () => {
      view.rerender(show(1, d1, false))
    })
    expect(latest!.diagram).toEqual(d1)
    expect(writes).toEqual([{ baseVersion: 2, text: diagramText(d3) }])

    // Back on the latest, whose read has not arrived yet: the earlier version is not taken for it.
    await act(async () => {
      view.rerender(show(1, d1, true))
    })
    expect(diagramText(latest!.diagram)).toBe(diagramText(d3))
    expect(latest!.version).toBe(3)
    await act(async () => {
      await latest!.saveNow()
    })
    expect(writes).toHaveLength(1)
  })

  it('merges a commit whose before snapshot predates an agent edit instead of overwriting it', async () => {
    const d1 = makeDiagram()
    restoreHost = patchHost((method) =>
      method === 'artifacts.edits' ? Promise.resolve(undefined) : undefined,
    )

    let latest: DiagramEditorState | null = null
    const view = render(
      <EditorHarness
        id="art_typed"
        read={{ version: 1, diagram: d1 }}
        onState={(s) => (latest = s)}
      />,
    )

    // Agent lands v2 changing `b` while the user's inline editor still holds `d1` as its start.
    const d2 = replacePage(d1, updateNodeText(d1.pages[0]!, 'b', 'Approve and log it').page)
    view.rerender(
      <EditorHarness
        id="art_typed"
        read={{ version: 2, diagram: d2 }}
        onState={(s) => (latest = s)}
      />,
    )

    // User commits typing on `d` based on `d1`.
    const userTypedOnD1 = replacePage(d1, updateNodeText(d1.pages[0]!, 'd', 'Customer signed').page)
    act(() => {
      latest!.commit(userTypedOnD1, { pageId: 'p1', before: d1 })
    })

    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'd')?.text).toBe('Customer signed')
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe(
      'Approve and log it',
    )
  })

  it('reverts only the held node on conflict, keeps and saves other unsaved edits, and aligns undo', async () => {
    const d1 = makeDiagram()
    let savedText: string | null = null
    let attempts = 0
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      if (method === 'artifacts.writeDiagram') {
        attempts += 1
        const { text } = params as { text: string }
        const parsed = parseDiagram(text)
        if (!('diagram' in parsed)) throw new Error('bad diagram')
        const nodeB = parsed.diagram.pages[0]!.nodes.find((n) => n.id === 'b')!
        if (nodeB.x !== 0) {
          const err = Object.assign(new Error('Held by agent'), {
            code: 'conflict',
            data: {
              version: 1,
              deleted: false,
              held: [{ sessionId: 's1', pieces: [{ kind: 'node', page: 'p1', id: 'b' }] }],
            },
          })
          return Promise.reject(err)
        }
        savedText = text
        return Promise.resolve({ version: 2, merged: false, text })
      }
      return undefined
    })

    let latest: DiagramEditorState | null = null
    render(
      <EditorHarness
        id="art_held"
        read={{ version: 1, diagram: d1 }}
        onState={(s) => (latest = s)}
      />,
    )

    // User moves `c` (+170) and then moves held node `b` (-150) before the save fires.
    const afterC = replacePage(d1, moveNodes(d1.pages[0]!, ['c'], 170, 0))
    const afterB = replacePage(afterC, moveNodes(afterC.pages[0]!, ['b'], -150, 0))
    act(() => {
      latest!.commit(afterC, { pageId: 'p1' })
      latest!.commit(afterB, { pageId: 'p1' })
    })

    await act(async () => {
      await latest!.saveNow()
    })

    await waitFor(() => {
      expect(savedText).not.toBeNull()
    })
    expect(attempts).toBeGreaterThanOrEqual(2)
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.x).toBe(0)
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'c')?.x).toBe(170)

    // Undo now cleanly reverts `c`'s move in one step without touching `b`.
    act(() => {
      latest!.undo()
    })
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'c')?.x).toBe(0)
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.x).toBe(0)
    expect(latest!.canUndo).toBe(false)
  })

  it('flushes an edit made during an in-flight save when unmounting', async () => {
    const d1 = makeDiagram()
    const writes: { id: string; baseVersion: number; text: string }[] = []
    let resolveFirst!: (res: { version: number; merged: boolean; text: string }) => void
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      if (method === 'artifacts.writeDiagram') {
        const call = params as { id: string; baseVersion: number; text: string }
        writes.push(call)
        if (writes.length === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({
          version: call.baseVersion + 1,
          merged: false,
          text: call.text,
        })
      }
      return undefined
    })

    let latest: DiagramEditorState | null = null
    const view = render(
      <EditorHarness
        id="art_close_inflight"
        read={{ version: 1, diagram: d1 }}
        onState={(s) => (latest = s)}
      />,
    )

    // Edit #1 starts saving and remains in flight.
    const d2 = replacePage(d1, moveNodes(d1.pages[0]!, ['d'], 120, 0))
    act(() => {
      latest!.commit(d2, { pageId: 'p1' })
    })
    const firstSave = latest!.saveNow()
    expect(writes).toHaveLength(1)

    // Edit #2 happens before save #1 resolves, then the viewer unmounts immediately.
    const d3 = replacePage(d2, updateNodeText(d2.pages[0]!, 'c', 'Express ship').page)
    act(() => {
      latest!.commit(d3, { pageId: 'p1' })
    })
    view.unmount()

    // Resolving save #1 must automatically flush edit #2 with baseVersion 2.
    await act(async () => {
      resolveFirst({ version: 2, merged: false, text: writes[0]!.text })
      await firstSave
    })

    await waitFor(() => {
      expect(writes).toHaveLength(2)
    })
    expect(writes[1]!.baseVersion).toBe(2)
    expect(writes[1]!.text).toContain('Express ship')
    expect(writes[1]!.text).toContain('"x": 120')
  })

  it('flushes an edit made during an in-flight save when switching to another artifact', async () => {
    const dA = makeDiagram()
    const dB = makeDiagram()
    const writes: { id: string; baseVersion: number; text: string }[] = []
    let resolveFirstA!: (res: { version: number; merged: boolean; text: string }) => void
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      if (method === 'artifacts.writeDiagram') {
        const call = params as { id: string; baseVersion: number; text: string }
        writes.push(call)
        if (call.id === 'art_switch_a' && call.baseVersion === 1) {
          return new Promise((resolve) => {
            resolveFirstA = resolve
          })
        }
        return Promise.resolve({
          version: call.baseVersion + 1,
          merged: false,
          text: call.text,
        })
      }
      return undefined
    })

    let latest: DiagramEditorState | null = null
    const view = render(
      <EditorHarness
        id="art_switch_a"
        read={{ version: 1, diagram: dA }}
        onState={(s) => (latest = s)}
      />,
    )

    // Edit #1 on artifact A starts saving and remains in flight.
    const dA2 = replacePage(dA, moveNodes(dA.pages[0]!, ['d'], 90, 0))
    act(() => {
      latest!.commit(dA2, { pageId: 'p1' })
    })
    void latest!.saveNow()
    expect(writes).toHaveLength(1)

    // Edit #2 on artifact A happens before save #1 resolves, then the session switches to B.
    const dA3 = replacePage(dA2, updateNodeText(dA2.pages[0]!, 'c', 'Saved before switch').page)
    act(() => {
      latest!.commit(dA3, { pageId: 'p1' })
    })
    view.rerender(
      <EditorHarness
        id="art_switch_b"
        read={{ version: 1, diagram: dB }}
        onState={(s) => (latest = s)}
      />,
    )

    // Editing and saving artifact B must work independently while A's detached save is still in flight.
    const dB2 = replacePage(dB, updateNodeText(dB.pages[0]!, 'b', 'Edited B').page)
    act(() => {
      latest!.commit(dB2, { pageId: 'p1' })
    })
    const saveB = latest!.saveNow()
    expect(writes.filter((w) => w.id === 'art_switch_b')).toHaveLength(1)
    await act(async () => {
      await saveB
    })

    // Resolving A's save #1 flushes A's edit #2 without touching B.
    await act(async () => {
      resolveFirstA({ version: 2, merged: false, text: writes[0]!.text })
    })
    await waitFor(() => {
      expect(writes.filter((w) => w.id === 'art_switch_a')).toHaveLength(2)
    })
    const secondA = writes.filter((w) => w.id === 'art_switch_a')[1]!
    expect(secondA.baseVersion).toBe(2)
    expect(secondA.text).toContain('Saved before switch')
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe('Edited B')
  })

  it('clears pending state when a non-merged save returns layout-normalized text', async () => {
    const d1 = makeDiagram()
    const writes: { baseVersion: number; text: string }[] = []
    restoreHost = patchHost((method, params) => {
      if (method === 'artifacts.edits') return Promise.resolve(undefined)
      if (method === 'artifacts.writeDiagram') {
        const call = params as { baseVersion: number; text: string }
        writes.push(call)
        const parsed = parseDiagram(call.text)
        if (!('diagram' in parsed)) throw new Error('invalid diagram')
        // Simulate server-side placeDiagram growing node `b` height on a non-merged save.
        const normalized: Diagram = {
          pages: parsed.diagram.pages.map((p) => ({
            ...p,
            nodes: p.nodes.map((n) => (n.id === 'b' ? { ...n, h: 88 } : n)),
          })),
        }
        return Promise.resolve({
          version: call.baseVersion + 1,
          merged: false,
          text: diagramText(normalized),
        })
      }
      return undefined
    })

    let latest: DiagramEditorState | null = null
    render(
      <EditorHarness
        id="art_norm"
        read={{ version: 1, diagram: d1 }}
        onState={(s) => (latest = s)}
      />,
    )

    const edited = replacePage(d1, updateNodeText(d1.pages[0]!, 'b', 'Updated label').page)
    act(() => {
      latest!.commit(edited, { pageId: 'p1' })
    })
    expect(latest!.saveState).toEqual({ state: 'pending' })

    await act(async () => {
      await latest!.saveNow()
    })

    expect(latest!.saveState).toEqual({ state: 'saved', version: 2, edits: 1 })
    expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'b')?.h).toBe(88)

    // Subsequent saveNow must be a no-op since local now matches the normalized server diagram.
    await act(async () => {
      await latest!.saveNow()
    })
    expect(writes).toHaveLength(1)
  })
})

describe('DiagramMermaidCard flush and diff merge', () => {
  it('applies pending edits immediately when the card closes before debounce finishes', () => {
    const d1 = makeDiagram()
    const applied: Diagram[] = []
    const view = render(
      <DiagramMermaidCard
        diagram={d1}
        page={d1.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    const textarea = view.container.querySelector('textarea')!
    fireEvent.change(textarea, {
      target: { value: textarea.value.replace('Ship', 'Dispatch order') },
    })

    // Unmount immediately (closing the card right after typing).
    view.unmount()

    expect(applied.length).toBe(1)
    expect(applied[0]!.pages[0]!.nodes.find((n) => n.id === 'c')?.text).toBe('Dispatch order')
  })

  it('applies pending edits immediately when switching from Edit to View mode', () => {
    const d1 = makeDiagram()
    const applied: Diagram[] = []
    const view = render(
      <DiagramMermaidCard
        diagram={d1}
        page={d1.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    const textarea = view.container.querySelector('textarea')!
    fireEvent.change(textarea, {
      target: { value: textarea.value.replace('Sign', 'Customer sign') },
    })

    // Switch to View mode immediately before the debounce timer fires.
    view.rerender(
      <DiagramMermaidCard
        diagram={d1}
        page={d1.pages[0]!}
        pageIndex={0}
        editMode={false}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    expect(applied.length).toBe(1)
    expect(applied[0]!.pages[0]!.nodes.find((n) => n.id === 'd')?.text).toBe('Customer sign')
  })

  it('preserves a stage edit made while Mermaid has a bad line once that line is fixed', async () => {
    const d1 = makeDiagram()
    const applied: Diagram[] = []
    const view = render(
      <DiagramMermaidCard
        diagram={d1}
        page={d1.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    const textarea = view.container.querySelector('textarea')!
    const good = textarea.value

    // Introduce a syntax error and wait for parse.
    fireEvent.change(textarea, { target: { value: `${good}\n  ???` } })
    await waitFor(() => {
      expect(view.container.querySelector('[role="alert"]')).not.toBeNull()
    })

    // Meanwhile, user or agent edits node `b` on the diagram.
    const d2 = replacePage(d1, updateNodeText(d1.pages[0]!, 'b', 'Approve and log it').page)
    view.rerender(
      <DiagramMermaidCard
        diagram={d2}
        page={d2.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    // User fixes the bad line into a valid edge `a --> d`.
    fireEvent.change(textarea, {
      target: { value: textarea.value.replace('\n  ???', '\n  a --> d') },
    })
    await waitFor(() => {
      expect(applied.length).toBe(1)
    })

    const resultPage = applied[0]!.pages[0]!
    expect(resultPage.nodes.find((n) => n.id === 'b')?.text).toBe('Approve and log it')
    expect(resultPage.edges.some((e) => e.from === 'a' && e.to === 'd')).toBe(true)
  })

  it('does not clobber typed Mermaid draft when the diagram changes during the debounce window', async () => {
    const d1 = makeDiagram()
    const applied: Diagram[] = []
    const view = render(
      <DiagramMermaidCard
        diagram={d1}
        page={d1.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    const textarea = view.container.querySelector('textarea')!
    const edited = textarea.value.replace('Ship', 'Fast ship')
    fireEvent.change(textarea, { target: { value: edited } })

    // Before the debounce finishes, an agent updates node `b` on the diagram.
    const d2 = replacePage(d1, updateNodeText(d1.pages[0]!, 'b', 'Approve and log it').page)
    view.rerender(
      <DiagramMermaidCard
        diagram={d2}
        page={d2.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={(next) => applied.push(next)}
        onHeldBlocked={() => {}}
      />,
    )

    // Typed text must not be overwritten during the debounce window.
    expect(textarea.value).toContain('Fast ship')

    await waitFor(() => {
      expect(applied.length).toBe(1)
    })
    const resultPage = applied[0]!.pages[0]!
    expect(resultPage.nodes.find((n) => n.id === 'c')?.text).toBe('Fast ship')
    expect(resultPage.nodes.find((n) => n.id === 'b')?.text).toBe('Approve and log it')
    expect(diagramText(applied[0]!)).toContain('Fast ship')
  })

  it('localizes Mermaid errors in zh-CN and excludes notes from step count', async () => {
    await applyLanguage('zh-CN')
    const base = makeDiagram()
    const withNote: Diagram = {
      pages: [
        {
          ...base.pages[0]!,
          nodes: [
            ...base.pages[0]!.nodes,
            { id: 'z', shape: 'note', text: '记得对账', x: 320, y: 0, w: 168, h: 76 },
          ],
        },
      ],
    }
    const view = render(
      <DiagramMermaidCard
        diagram={withNote}
        page={withNote.pages[0]!}
        pageIndex={0}
        editMode={true}
        heldNodeIds={new Set()}
        canUndo={false}
        onUndo={() => {}}
        onApplyDiagram={() => {}}
        onHeldBlocked={() => {}}
      />,
    )

    // 4 flow steps + 1 note -> must report 4 steps (not 5) and 1 note kept.
    expect(view.container.textContent).toContain('4 个步骤')
    expect(view.container.textContent).toContain('保留 1 个便签')
    expect(view.container.textContent).toContain('改这里，图跟着变')

    const textarea = view.container.querySelector('textarea')!
    fireEvent.change(textarea, { target: { value: `${textarea.value}\n  ???` } })
    await waitFor(() => {
      const alert = view.container.querySelector('[role="alert"]')
      expect(alert).not.toBeNull()
      expect(alert!.textContent).toContain('第 ')
      expect(alert!.textContent).toContain('步骤')
      expect(alert!.textContent).not.toContain('Expected a node')
    })
  })
})

function stubCamera(): DiagramCamera {
  return {
    camera: { x: 0, y: 0, z: 1 },
    size: { width: 1200, height: 800 },
    fit: () => {},
    zoomStep: () => {},
    zoomTo: () => {},
    show: () => {},
    slide: () => {},
    pan: () => {},
    zoomBy: () => {},
  }
}

function SheetHarness({
  id,
  read,
  onState,
}: {
  id: string
  read: ReadDiagram
  onState: (state: DiagramEditorState | null) => void
}) {
  const editor = useDiagramEditor(id, read, true)
  onState(editor)
  return (
    <DiagramSheet
      id={id}
      read={read}
      editor={editor}
      pageId={read.diagram.pages[0]!.id}
      latest={true}
      mode="edit"
      right={null}
      onMode={() => {}}
      onAddPage={null}
      onOpenSession={() => {}}
      walk={null}
      comments={{
        threads: [],
        shown: false,
        draft: () => null,
        thread: () => null,
      }}
      ask={null}
      onAsk={() => {}}
      asked={null}
      onAsked={() => {}}
      focusThread={null}
    />
  )
}

function stubStageRect(el: HTMLElement): void {
  Object.defineProperty(el, 'clientWidth', { value: 1200, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: 800, configurable: true })
  el.getBoundingClientRect = () =>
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

describe('DiagramSheet inline editor Escape handling', () => {
  const originalResizeObserver = window.ResizeObserver

  beforeEach(() => {
    window.ResizeObserver = class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(target: Element) {
        stubStageRect(target as HTMLElement)
        this.cb(
          [
            {
              target,
              contentRect: { width: 1200, height: 800 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        )
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    window.ResizeObserver = originalResizeObserver
  })

  it('cancels node, lane, and cleared free-text edits on Escape, and ignores Escape during IME composition', async () => {
    const diagram: Diagram = {
      pages: [
        {
          id: 'p1',
          name: 'Flow',
          direction: 'right',
          nodes: [
            { id: 'lane1', shape: 'lane', text: 'Operations', x: 0, y: 0, w: 600, h: 240 },
            {
              id: 's1',
              shape: 'step',
              text: 'Original step',
              lane: 'lane1',
              x: 60,
              y: 60,
              w: 148,
              h: 52,
            },
            { id: 't1', shape: 'text', text: 'Loose label', x: 260, y: 60, w: 120, h: 28 },
          ],
          edges: [],
        },
      ],
    }

    restoreHost = patchHost((method) =>
      method === 'artifacts.edits' ? Promise.resolve(undefined) : undefined,
    )

    let latest: DiagramEditorState | null = null
    const outerEscapes: KeyboardEvent[] = []
    const onOuterKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') outerEscapes.push(event)
    }
    window.addEventListener('keydown', onOuterKeyDown)

    try {
      const view = render(
        <SheetHarness
          id="art_inline_esc"
          read={{ version: 1, diagram }}
          onState={(s) => (latest = s)}
        />,
      )

      await waitFor(() => {
        expect(view.container.querySelector('.kdg-node[data-node="s1"]')).not.toBeNull()
      })

      // 1. Node: type replacement text and press Escape -> cancels and keeps original text.
      fireEvent.doubleClick(view.container.querySelector('.kdg-node[data-node="s1"]')!)
      const stepArea = await waitFor(() => {
        const el = view.container.querySelector<HTMLTextAreaElement>('.k-dgm-inline__area')
        expect(el).not.toBeNull()
        return el!
      })
      fireEvent.change(stepArea, { target: { value: 'Unsaved draft text' } })
      // IME composition Escape must only cancel composition and keep the editor open.
      fireEvent.compositionStart(stepArea)
      fireEvent.keyDown(stepArea, { key: 'Escape' })
      expect(view.container.querySelector('.k-dgm-inline__area')).not.toBeNull()
      expect(outerEscapes).toHaveLength(0)
      fireEvent.compositionEnd(stepArea)

      // Real Escape cancels the inline edit without committing.
      fireEvent.keyDown(stepArea, { key: 'Escape' })
      expect(view.container.querySelector('.k-dgm-inline__area')).toBeNull()
      expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 's1')?.text).toBe('Original step')
      expect(latest!.canUndo).toBe(false)
      expect(latest!.saveState).toBeNull()

      // 2. Lane header: edit and press Escape -> keeps original lane title.
      fireEvent.doubleClick(view.container.querySelector('.kdg-lane__head')!)
      const laneInput = await waitFor(() => {
        const el = view.container.querySelector<HTMLInputElement>('.k-dgm-inline__edge-input')
        expect(el).not.toBeNull()
        return el!
      })
      fireEvent.change(laneInput, { target: { value: 'Renamed lane' } })
      fireEvent.keyDown(laneInput, { key: 'Escape' })
      expect(latest!.diagram.pages[0]!.nodes.find((n) => n.id === 'lane1')?.text).toBe('Operations')
      expect(latest!.canUndo).toBe(false)

      // 3. Free-text node: clear all text and press Escape -> node is NOT deleted and text stays.
      fireEvent.doubleClick(view.container.querySelector('.kdg-node[data-node="t1"]')!)
      const textArea = await waitFor(() => {
        const el = view.container.querySelector<HTMLTextAreaElement>('.k-dgm-inline__area')
        expect(el).not.toBeNull()
        return el!
      })
      fireEvent.change(textArea, { target: { value: '' } })
      fireEvent.keyDown(textArea, { key: 'Escape' })
      const keptTextNode = latest!.diagram.pages[0]!.nodes.find((n) => n.id === 't1')
      expect(keptTextNode).toBeDefined()
      expect(keptTextNode?.text).toBe('Loose label')
      expect(latest!.canUndo).toBe(false)
    } finally {
      window.removeEventListener('keydown', onOuterKeyDown)
    }
  })
})

describe('DiagramStage drag DOM restoration and Shift axis snapping', () => {
  const originalSetPointerCapture = HTMLElement.prototype.setPointerCapture
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame
  let rafQueue: Map<number, FrameRequestCallback>
  let nextRafId: number

  function flushRaf(): void {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(performance.now())
  }

  beforeEach(() => {
    rafQueue = new Map()
    nextRafId = 1
    if (!HTMLElement.prototype.setPointerCapture) {
      HTMLElement.prototype.setPointerCapture = vi.fn()
    }
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id)
    }
  })

  afterEach(() => {
    HTMLElement.prototype.setPointerCapture = originalSetPointerCapture
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
  })

  function renderStage(
    page: Diagram['pages'][number],
    onMoveNodes: (ids: string[], dx: number, dy: number, duplicate: boolean) => void,
  ) {
    const drawing = drawingOf(page)
    const view = render(
      <DiagramStage
        stageRef={() => {}}
        drawing={drawing}
        page={page}
        view={stubCamera()}
        label="Test diagram"
        mode="edit"
        latest={true}
        tool="select"
        spacePan={false}
        selectedIds={new Set()}
        selectedEdge={null}
        heldNodeIds={new Set()}
        hiddenTextId={null}
        hiddenEdgeLabel={null}
        pinnedPreview={null}
        onViewNode={() => {}}
        onSelectNodes={() => {}}
        onSelectEdge={() => {}}
        onClearSelection={() => {}}
        onEnterEdit={() => {}}
        onStartInlineNode={() => {}}
        onStartInlineEdge={() => {}}
        onAddNodeAt={() => {}}
        onMoveNodes={onMoveNodes}
        onResizeNode={() => {}}
        onClickPort={() => {}}
        onConnectNodes={() => {}}
        onDropPortEmpty={() => {}}
        onRewireEdge={() => {}}
        onHeldBlocked={() => {}}
        onContextMenu={() => {}}
        onBusyChange={() => {}}
      />,
    )
    const stage = view.container.querySelector('.kdg-stage') as HTMLElement
    stubStageRect(stage)
    return { view, stage, drawing }
  }

  it('restores original edge SVG paths after Alt+Drag duplicate, zero-delta drop, and crossed static edges', () => {
    const page: Diagram['pages'][number] = {
      id: 'p1',
      name: 'Flow',
      direction: 'right',
      nodes: [
        { id: 'a', shape: 'step', text: 'A', x: 0, y: 0, w: 120, h: 52 },
        { id: 'b', shape: 'step', text: 'B', x: 260, y: 0, w: 120, h: 52 },
        // Static edge c -> d routes around obstacle `obs` sitting directly between them.
        { id: 'c', shape: 'step', text: 'C', x: 0, y: 240, w: 120, h: 52 },
        { id: 'obs', shape: 'step', text: 'Obstacle', x: 200, y: 240, w: 120, h: 52 },
        { id: 'd', shape: 'step', text: 'D', x: 400, y: 240, w: 120, h: 52 },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'c', to: 'd' },
      ],
    }

    const moves: { ids: string[]; dx: number; dy: number; duplicate: boolean }[] = []
    const { view, stage, drawing } = renderStage(page, (ids, dx, dy, duplicate) => {
      moves.push({ ids, dx, dy, duplicate })
    })

    const edgeABKey = drawing.edges.find((e) => e.edge.from === 'a' && e.edge.to === 'b')!.key
    const edgeCDKey = drawing.edges.find((e) => e.edge.from === 'c' && e.edge.to === 'd')!.key
    const readEdgeDom = (key: string) => {
      const group = view.container.querySelector(`.kdg-edge[data-edge="${CSS.escape(key)}"]`)!
      return {
        line: group.querySelector('.kdg-edge__line')!.getAttribute('d'),
        hit: group.querySelector('.kdg-edge__hit')!.getAttribute('d'),
        head: group.querySelector('.kdg-edge__head')?.getAttribute('d') ?? null,
      }
    }

    const origAB = readEdgeDom(edgeABKey)
    const origCD = readEdgeDom(edgeCDKey)
    const nodeA = view.container.querySelector('.kdg-node[data-node="a"]')!

    // 1. Alt+Drag duplicate: mutates a->b during drag, must restore original paths on release.
    fireEvent.pointerDown(nodeA, {
      button: 0,
      pointerId: 1,
      clientX: 60,
      clientY: 26,
      altKey: true,
    })
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 1,
      clientX: 160,
      clientY: 110,
      altKey: true,
    })
    flushRaf()
    expect(readEdgeDom(edgeABKey).line).not.toBe(origAB.line)
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 1,
      clientX: 160,
      clientY: 110,
      altKey: true,
    })
    expect(moves).toHaveLength(1)
    expect(moves[0]!.duplicate).toBe(true)
    expect(readEdgeDom(edgeABKey)).toEqual(origAB)

    // 2. Zero-delta drop: drag past slop so DOM mutates, return to origin, release.
    fireEvent.pointerDown(nodeA, { button: 0, pointerId: 2, clientX: 60, clientY: 26 })
    fireEvent.pointerMove(stage, { button: 0, pointerId: 2, clientX: 140, clientY: 90 })
    flushRaf()
    expect(readEdgeDom(edgeABKey).line).not.toBe(origAB.line)
    fireEvent.pointerMove(stage, { button: 0, pointerId: 2, clientX: 60, clientY: 26 })
    fireEvent.pointerUp(stage, { button: 0, pointerId: 2, clientX: 60, clientY: 26 })
    expect(moves).toHaveLength(1)
    expect(readEdgeDom(edgeABKey)).toEqual(origAB)

    // 3. Crossed static edge: drag `a` over static edge `c->d` so `c->d` is temporarily fast-drawn,
    // then move away before pointerUp so `c->d` keeps its original routed geometry.
    const cdPoint = drawing.edges.find((e) => e.key === edgeCDKey)!.points[1]!
    fireEvent.pointerDown(nodeA, { button: 0, pointerId: 3, clientX: 60, clientY: 26 })
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 3,
      clientX: cdPoint.x,
      clientY: cdPoint.y,
    })
    flushRaf()
    expect(readEdgeDom(edgeCDKey).line).not.toBe(origCD.line)
    // Release directly while `c->d` is still in touchedEdges (or after final pending move).
    fireEvent.pointerMove(stage, { button: 0, pointerId: 3, clientX: 60, clientY: 80 })
    fireEvent.pointerUp(stage, { button: 0, pointerId: 3, clientX: 60, clientY: 80 })
    expect(readEdgeDom(edgeCDKey)).toEqual(origCD)
  })

  it('locks Shift-constrained drag snapping and guides to the free axis only', () => {
    // `a` at (0, 0). `b` at (420, 4) sits within 7px on Y (the locked axis on horizontal drags).
    // `c` at (84, 300) aligns on X when `a` drags horizontally by +80.
    // `d` at (4, 420) sits within 7px on X (the locked axis on vertical drags).
    // `e` at (300, 84) aligns on Y when `a` drags vertically by +80.
    const page: Diagram['pages'][number] = {
      id: 'p1',
      name: 'Snap',
      direction: 'right',
      nodes: [
        { id: 'a', shape: 'step', text: 'A', x: 0, y: 0, w: 120, h: 52 },
        { id: 'b', shape: 'step', text: 'B', x: 420, y: 4, w: 120, h: 52 },
        { id: 'c', shape: 'step', text: 'C', x: 84, y: 300, w: 120, h: 52 },
        { id: 'd', shape: 'step', text: 'D', x: 4, y: 420, w: 120, h: 52 },
        { id: 'e', shape: 'step', text: 'E', x: 300, y: 84, w: 120, h: 52 },
      ],
      edges: [],
    }

    const moves: { ids: string[]; dx: number; dy: number }[] = []
    const { view, stage } = renderStage(page, (ids, dx, dy) => {
      moves.push({ ids, dx, dy })
    })

    const nodeA = view.container.querySelector('.kdg-node[data-node="a"]')!
    const guides = view.container.querySelector('.k-ce-guides')!

    // Horizontal Shift-drag: snap X to `c` (+84), keep locked Y at 0, no horizontal (Y) guide.
    fireEvent.pointerDown(nodeA, { button: 0, pointerId: 1, clientX: 60, clientY: 26 })
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 1,
      clientX: 140,
      clientY: 32,
      shiftKey: true,
    })
    flushRaf()
    expect(nodeA.getAttribute('transform')).toBe('translate(84 0)')
    expect(guides.querySelectorAll('[data-axis="x"]').length).toBeGreaterThan(0)
    expect(guides.querySelectorAll('[data-axis="y"]').length).toBe(0)

    // Unflushed move before pointerUp exercises handlePointerUp's final Shift-snap flush too.
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 1,
      clientX: 141,
      clientY: 32,
      shiftKey: true,
    })
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 1,
      clientX: 141,
      clientY: 32,
      shiftKey: true,
    })
    expect(moves[0]).toEqual({ ids: ['a'], dx: 84, dy: 0 })

    // Vertical Shift-drag: snap Y to `e` (+84), keep locked X at 0, no vertical (X) guide.
    fireEvent.pointerDown(nodeA, { button: 0, pointerId: 2, clientX: 60, clientY: 26 })
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 2,
      clientX: 66,
      clientY: 106,
      shiftKey: true,
    })
    flushRaf()
    expect(nodeA.getAttribute('transform')).toBe('translate(0 84)')
    expect(guides.querySelectorAll('[data-axis="y"]').length).toBeGreaterThan(0)
    expect(guides.querySelectorAll('[data-axis="x"]').length).toBe(0)

    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 2,
      clientX: 66,
      clientY: 107,
      shiftKey: true,
    })
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 2,
      clientX: 66,
      clientY: 107,
      shiftKey: true,
    })
    expect(moves[1]).toEqual({ ids: ['a'], dx: 0, dy: 84 })
  })
})
