// Regression tests for concurrent diagram edits, held-node conflicts, and Mermaid card sync:
// every write path must three-way merge its delta onto the latest diagram instead of replacing it.

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { diagramText, parseDiagram, type Diagram } from '@shared/diagram/format'
import { moveNodes, replacePage, updateNodeText } from '@shared/diagram/ops'
import { DiagramMermaidCard } from '@renderer/features/artifacts/diagram-mermaid-card'
import type { ReadDiagram } from '@renderer/features/artifacts/use-diagram'
import {
  useDiagramEditor,
  type DiagramEditorState,
} from '@renderer/features/artifacts/use-diagram-editor'
import { applyLanguage } from '@renderer/lib/i18n'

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
