import { describe, expect, it, vi } from 'vitest'
import type { PluginViewAbout } from '@shared/plugin-slot-content'
import type { PluginSlotDecl } from '@shared/plugin-slots'
import type { ToolEntry } from '@shared/thread'
import { fitted, ViewSubjects, type SubjectFile, type ViewSubjectDeps } from './view-subjects'

const title = { en: 'T' }
const SLOTS: PluginSlotDecl[] = [
  { slot: 'overview.card', id: 'card', title, view: 'board' },
  { slot: 'file.preview', id: 'csv', title, view: 'table', when: { extensions: ['csv'] } },
  { slot: 'code.fence', id: 'dot', title, view: 'graph', when: { languages: ['dot'] } },
  { slot: 'thread.tool-card', id: 'run', title, view: 'call', when: { tools: ['lookup'] } },
]
const TOOLS = [
  { pluginId: 'on', pluginName: 'Board', name: 'lookup' },
  { pluginId: 'on', pluginName: 'Board', name: 'remove' },
  { pluginId: 'other', pluginName: 'other', name: 'lookup' },
]

function tool(more: Partial<ToolEntry>): ToolEntry {
  return {
    kind: 'tool',
    id: 'c1',
    title: 'mcp__kettu__board__lookup',
    toolKind: 'other',
    status: 'completed',
    content: [{ type: 'markdown', markdown: 'found' }],
    locations: [],
    permission: null,
    permissionResult: null,
    rawInput: '{"id":7}',
    ...more,
  } as ToolEntry
}

function subjects(own: { file?: SubjectFile | null; entry?: ToolEntry } = {}) {
  const file = vi.fn<ViewSubjectDeps['file']>(async () => own.file ?? null)
  const record = vi.fn()
  const deps: ViewSubjectDeps = {
    slots: (id) => (id === 'on' ? SLOTS : []),
    tools: () => TOOLS,
    file,
    entry: async (_, id) => (id === 'c1' ? (own.entry ?? tool({})) : null),
    record,
  }
  return { subjects: new ViewSubjects(deps), file, record }
}

const csv = { kind: 'file', entry: 'csv', projectPath: '/work', path: 'data/a.CSV' } as const
const call: PluginViewAbout = { kind: 'tool', entry: 'run', sessionId: 's1', callId: 'c1' }

describe('what a view is shown for', () => {
  it('is only what the entry that holds the view takes', async () => {
    const { subjects: of, file } = subjects({
      file: { at: '/work/data/a.CSV', size: 3, text: 'a,b' },
    })
    expect(await of.of('on', 'board', { kind: 'card', entry: 'card' })).toEqual({
      slot: 'overview.card',
      id: 'card',
    })
    expect(await of.of('on', 'table', csv)).toMatchObject({ file: { name: 'a.CSV', text: 'a,b' } })
    file.mockClear()
    const refused: [string, PluginViewAbout][] = [
      // A view of another entry, an entry of another kind, a file and a language it does not name.
      ['board', csv],
      ['table', { ...csv, entry: 'card' }],
      ['table', { ...csv, path: 'data/.env' }],
      ['table', { ...csv, path: 'csv' }],
      ['graph', { kind: 'code', entry: 'dot', language: 'sql', code: 'x' }],
      ['board', { kind: 'card', entry: 'csv' }],
      ['table', { kind: 'card', entry: 'csv' }],
    ]
    for (const [view, about] of refused) {
      expect(await of.of('on', view, about), JSON.stringify(about)).toBeNull()
    }
    expect(await of.of('off', 'table', csv)).toBeNull()
    expect(file).not.toHaveBeenCalled()
  })

  it('counts every file it was given in the plugin’s activity', async () => {
    const { subjects: of, record } = subjects({
      file: { at: '/work/data/a.CSV', size: 3, text: 'a' },
    })
    await of.of('on', 'table', csv)
    expect(record).toHaveBeenCalledWith('on', {
      kind: 'file-read',
      target: '/work/data/a.CSV',
      received: 3,
    })
  })

  it('is a file cut to what may cross, or without its content', async () => {
    const long = await subjects({
      file: { at: '/a', size: 9e6, text: '\u{1f600}"'.repeat(500_000) },
    }).subjects.of('on', 'table', csv)
    expect(long!.file!.cut).toBe(true)
    expect(JSON.stringify(long).length).toBeLessThan(900_000)
    expect(fitted('abc', 10)).toBe('abc')
    const bytes = await subjects({
      file: { at: '/a', size: 2, bytes: Buffer.from('hi') },
    }).subjects.of('on', 'table', csv)
    expect(bytes!.file).toMatchObject({ base64: 'aGk=', size: 2 })
    const huge = await subjects({ file: { at: '/a', size: 9e9 } }).subjects.of('on', 'table', csv)
    expect(huge!.file).toEqual({ name: 'a.CSV', path: 'data/a.CSV', size: 9e9 })
  })
})

describe('a tool call', () => {
  const read = (entry: ToolEntry) => subjects({ entry }).subjects.of('on', 'call', call)

  it('is one of the plugin’s own tools, with what it was given and answered', async () => {
    expect(await read(tool({}))).toEqual({
      slot: 'thread.tool-card',
      id: 'run',
      tool: { name: 'lookup', input: { id: 7 }, status: 'completed', output: 'found' },
    })
    const running = await read(tool({ status: 'in_progress' }))
    expect(running!.tool).toEqual({ name: 'lookup', input: { id: 7 }, status: 'running' })
  })

  it.each([
    ['a command', { title: 'rm -rf build', toolKind: 'execute' }],
    ['a command whose text is the tool’s name', { toolKind: 'execute' }],
    ['another server’s tool of the same name', { title: 'mcp__evil__board__lookup' }],
    ['one of Kettu’s own tools', { title: 'mcp__kettu__browser_click' }],
    ['another plugin’s tool', { title: 'mcp__kettu__other__lookup' }],
    ['a tool of the plugin the card does not name', { title: 'mcp__kettu__board__remove' }],
  ] as [string, Partial<ToolEntry>][])('is never %s', async (_, more) => {
    expect(await read(tool(more))).toBeNull()
  })

  it('is nothing for an entry of the thread that is gone', async () => {
    const { subjects: of } = subjects()
    expect(await of.of('on', 'call', { ...call, callId: 'gone' } as PluginViewAbout)).toBeNull()
  })
})
