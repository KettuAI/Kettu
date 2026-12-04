import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MemoryWriteEntry, ThreadEntry, ToolEntry } from '@shared/thread'

function tool(id: string, overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: 'Run command',
    toolKind: 'execute',
    status: 'in_progress',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

function thought(
  id: string,
  markdown: string,
  overrides: Partial<Extract<ThreadEntry, { kind: 'thought' }>> = {},
): Extract<ThreadEntry, { kind: 'thought' }> {
  return {
    kind: 'thought',
    id,
    markdown,
    streaming: true,
    ...overrides,
  }
}

describe('RunGroup snapshot stability during streaming', () => {
  let thoughtTitle: typeof import('./helpers').thoughtTitle
  let buildRunSnapshot: typeof import('./run-group-model').buildRunSnapshot
  let sameRunSnapshot: typeof import('./run-group-model').sameRunSnapshot

  beforeAll(async () => {
    vi.stubGlobal('window', {
      kettu: {
        platform: 'darwin',
        hostPlatform: () => 'darwin',
      },
    })
    ;({ thoughtTitle } = await import('./helpers'))
    ;({ buildRunSnapshot, sameRunSnapshot } = await import('./run-group-model'))
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('keeps snapshot equal when a running execute tool streams output deltas', () => {
    const t1 = tool('t1', {
      toolKind: 'read',
      status: 'completed',
      locations: [{ path: '/p/a.ts' }],
    })
    const t2a = tool('t2', {
      content: [{ type: 'markdown', markdown: '```\nline 1\n```' }],
    })
    const t2b = tool('t2', {
      content: [{ type: 'markdown', markdown: '```\nline 1\nline 2\nline 3\n```' }],
    })

    const snapA = buildRunSnapshot('s1', [t1, t2a], true)
    const snapB = buildRunSnapshot('s1', [t1, t2b], true)
    expect(sameRunSnapshot(snapA, snapB)).toBe(true)
    expect(snapA.diffs).toBe(snapB.diffs)
    expect(snapA.pictures).toBe(snapB.pictures)
  })

  it('keeps snapshot equal when streaming thought text changes after its heading has settled', () => {
    const h1 = thought('h1', '**Inspecting renderer**\nChecking files')
    const h2 = thought('h1', '**Inspecting renderer**\nChecking files and profiling frames...')
    const t1 = tool('t1', { status: 'completed' })

    const snapA = buildRunSnapshot('s1', [t1, h1], true)
    const snapB = buildRunSnapshot('s1', [t1, h2], true)
    expect(snapA.lastThoughtTitle).toBe('Inspecting renderer')
    expect(sameRunSnapshot(snapA, snapB)).toBe(true)
  })

  it('detects changes when the latest streaming thought heading itself changes', () => {
    const h1 = thought('h1', '**Inspect')
    const h2 = thought('h1', '**Inspecting**')
    const t1 = tool('t1', { status: 'completed' })

    const snapA = buildRunSnapshot('s1', [t1, h1], true)
    const snapB = buildRunSnapshot('s1', [t1, h2], true)
    expect(sameRunSnapshot(snapA, snapB)).toBe(false)
    expect(snapB.lastThoughtTitle).toBe('Inspecting')
  })

  it('ignores thought heading changes on non-latest settled runs and earlier thoughts', () => {
    const hEarlyA = thought('h1', 'First thought', { streaming: false, durationMs: 500 })
    const hEarlyB = thought('h1', 'Changed earlier thought', { streaming: false, durationMs: 500 })
    const hLast = thought('h2', '**Final heading**\nBody', { streaming: true })

    // Earlier thought markdown changes do not affect lastThoughtTitle.
    expect(
      sameRunSnapshot(
        buildRunSnapshot('s1', [hEarlyA, hLast], true),
        buildRunSnapshot('s1', [hEarlyB, hLast], true),
      ),
    ).toBe(true)

    // Non-running, non-latest run does not compute or depend on lastThoughtTitle.
    const doneA = thought('h3', 'Alpha', { streaming: false, durationMs: 100 })
    const doneB = thought('h3', 'Beta', { streaming: false, durationMs: 100 })
    const t1 = tool('t1', { status: 'completed' })
    const snapA = buildRunSnapshot('s1', [t1, doneA], false)
    const snapB = buildRunSnapshot('s1', [t1, doneB], false)
    expect(snapA.lastThoughtTitle).toBeNull()
    expect(sameRunSnapshot(snapA, snapB)).toBe(true)
  })

  it('invalidates snapshot when status, diffs, or images change', () => {
    const t1 = tool('t1', { status: 'in_progress' })
    const t2 = tool('t2', { status: 'in_progress' })
    const snapRunning = buildRunSnapshot('s1', [t1, t2], true)
    const snapDone = buildRunSnapshot('s1', [t1, { ...t2, status: 'completed' }], true)
    expect(sameRunSnapshot(snapRunning, snapDone)).toBe(false)

    const diff1 = { type: 'diff' as const, path: '/p/a.ts', oldText: 'a', newText: 'b' }
    const diff2 = { type: 'diff' as const, path: '/p/a.ts', oldText: 'a', newText: 'c' }
    const editA = tool('e1', { toolKind: 'edit', status: 'completed', content: [diff1] })
    const editB = tool('e1', { toolKind: 'edit', status: 'completed', content: [diff2] })
    expect(
      sameRunSnapshot(
        buildRunSnapshot('s1', [t1, editA], false),
        buildRunSnapshot('s1', [t1, editB], false),
      ),
    ).toBe(false)
  })

  it('skips group-level diffs and pictures for single-step runs', () => {
    const diff = { type: 'diff' as const, path: '/p/a.ts', oldText: 'a', newText: 'b' }
    const lone = tool('e1', { toolKind: 'edit', status: 'completed', content: [diff] })
    const snap = buildRunSnapshot('s1', [lone], true)
    expect(snap.items).toHaveLength(1)
    expect(snap.diffs).toHaveLength(0)
    expect(snap.pictures).toHaveLength(0)
    expect(snap.lastThoughtTitle).toBeNull()
  })

  it('extracts thoughtTitle from leading bold or first sentence on long inputs', () => {
    const longTail = '\n' + 'detail '.repeat(5_000)
    expect(thoughtTitle('\n  **Checking cache**' + longTail)).toBe('Checking cache')
    expect(thoughtTitle('First sentence. Second sentence.' + longTail)).toBe('First sentence.')
    expect(thoughtTitle('   \n   ')).toBeNull()
  })

  it('builds valid StepFacts and RunStep entries for direct Bot memory writes (#3163)', () => {
    const written: MemoryWriteEntry = {
      kind: 'memory',
      id: 'm1',
      layer: 'bot',
      action: 'remember',
      memoryId: 'pref-1',
      title: 'Remember Bot routing rule',
      status: 'written',
      undo: 'undo-1',
      draft: null,
      after: null,
    }
    const undone: MemoryWriteEntry = { ...written, status: 'undone', undo: null }
    const t1 = tool('t1', { status: 'completed' })

    const snapWritten = buildRunSnapshot('s1', [t1, written], false)
    const snapWrittenAgain = buildRunSnapshot('s1', [t1, { ...written }], false)
    const snapUndone = buildRunSnapshot('s1', [t1, undone], false)

    expect(snapWritten.items[1]?.facts).toMatchObject({ status: 'success', time: false })
    expect(snapWritten.items[1]?.step).toEqual({ kind: 'memory' })
    expect(sameRunSnapshot(snapWritten, snapWrittenAgain)).toBe(true)

    expect(snapUndone.items[1]?.facts).toMatchObject({ status: 'cancelled', time: false })
    expect(snapUndone.items[1]?.step).toEqual({ kind: 'memory' })
    expect(sameRunSnapshot(snapWritten, snapUndone)).toBe(false)
  })
})

describe('RunGroup icon tile layout', () => {
  it('separates adjacent tool group icon tiles without negative-margin overlap in session.css', () => {
    const css = readFileSync(
      fileURLToPath(new URL('../../../styles/session.css', import.meta.url)),
      'utf8',
    )
    const stackMatch = css.match(/\.ks-thread\s+\.ui-tcc-group__stack\s*\{([^}]*)\}/)
    expect(stackMatch).not.toBeNull()
    expect(stackMatch![1]).toMatch(/gap:\s*[1-9]\d*px;/)

    const adjacentMatch = css.match(
      /\.ks-thread\s+\.ui-tcc-group__stack\s+\.ui-tcc__icon\s*\+\s*\.ui-tcc__icon\s*\{([^}]*)\}/,
    )
    expect(adjacentMatch).not.toBeNull()
    expect(adjacentMatch![1]).toMatch(/margin-left:\s*0(?:px)?;/)
  })
})
