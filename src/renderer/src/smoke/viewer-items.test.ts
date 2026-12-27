import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ThreadState, ToolEntry } from '@shared/thread'
import { fileKey, refKey, threadItems } from '../features/session/media/viewer-items'

function threadState(entries: ThreadEntry[]): ThreadState {
  return {
    session: {
      id: 's1',
      agentId: 'codex',
      projectPath: '/repo',
      title: 'Drawings',
      origin: 'user',
      status: 'ready',
      commands: [],
      config: [],
      turnStartedAt: null,
    },
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  } as unknown as ThreadState
}

function toolEntry(id: string, extra: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: 'pics: generate_image',
    toolKind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...extra,
  }
}

describe('threadItems skips follow-up drawingOf tool entries (#12985)', () => {
  const imgA = {
    type: 'ref' as const,
    ref: { kind: 'image' as const, mimeType: 'image/png', data: 'IMG_A' },
  }
  const imgB = {
    type: 'ref' as const,
    ref: { kind: 'image' as const, mimeType: 'image/png', data: 'IMG_B' },
  }

  it('lists a single-image follow-up result once instead of duplicating it in MediaViewer', () => {
    const state = threadState([
      toolEntry('draw-1', {
        drawing: { state: 'done', prompt: 'a fox' },
        content: [{ type: 'markdown', markdown: 'id img_11111' }, imgA],
      }),
      toolEntry('result-1', {
        title: 'pics: generation_result',
        drawingOf: 'draw-1',
        content: [imgA],
      }),
    ])

    expect(threadItems(state, '/repo')).toEqual([
      {
        key: refKey('draw-1', 1),
        source: { kind: 'bytes', media: 'image', mimeType: 'image/png', data: 'IMG_A' },
        name: null,
        alt: '',
      },
    ])
  })

  it('lists multi-image follow-up results once across inline refs and file locations', () => {
    const state = threadState([
      toolEntry('draw-inline', {
        drawing: { state: 'done', prompt: 'two foxes', count: 2 },
        content: [imgA, imgB],
      }),
      toolEntry('result-inline-a', {
        title: 'pics: generation_result',
        drawingOf: 'draw-inline',
        content: [imgA],
      }),
      toolEntry('result-inline-b', {
        title: 'pics: generation_result',
        drawingOf: 'draw-inline',
        content: [imgB],
      }),
      toolEntry('draw-file', {
        drawing: { state: 'done', prompt: 'a file fox' },
        locations: [{ path: '/repo/fox-1.png' }],
      }),
      toolEntry('result-file', {
        title: 'pics: generation_result',
        drawingOf: 'draw-file',
        locations: [{ path: '/repo/fox-1.png' }],
      }),
      toolEntry('other-tool', {
        title: 'other: read_image',
        locations: [{ path: '/repo/other.png' }],
      }),
    ])

    const items = threadItems(state, '/repo')
    expect(items.map((item) => item.key)).toEqual([
      refKey('draw-inline', 0),
      refKey('draw-inline', 1),
      fileKey('draw-file', '/repo/fox-1.png', '/repo'),
      fileKey('other-tool', '/repo/other.png', '/repo'),
    ])
  })
})
