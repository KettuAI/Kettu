import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolContent, ToolEntry } from '@shared/thread'
import { ToolBody } from './tool-call-parts'
import { toolHasBody } from './tool-call-model'

const state: { entry: ToolEntry | undefined } = { entry: undefined }
const renderedBlocks: Array<{ index: number; content: ToolContent }> = []

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/app/events', () => ({
  emitAppEvent: vi.fn(),
}))

vi.mock('@renderer/components/affect/tool-call-card', () => ({
  ToolCallAction: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button' }, children),
  ToolCallSection: ({
    label,
    extra,
    children,
  }: {
    label: string
    extra?: ReactNode
    children?: ReactNode
  }) =>
    createElement(
      'section',
      { 'data-section': label },
      createElement('header', null, label, extra),
      children,
    ),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button' }, children),
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ContextMenuContent: () => null,
  ContextMenuItem: () => null,
  ContextMenuTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => null,
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: () => 'error',
}))

vi.mock('@renderer/stores/find', () => ({
  useFindRevealNonce: () => 0,
}))

vi.mock('@renderer/stores/hosts', () => ({
  useTerminalAllowed: () => false,
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(selector: (s: { byId: Record<string, { agentId: string }> }) => T) =>
    selector({ byId: { s1: { agentId: 'omp' } } }),
}))

vi.mock('@renderer/stores/threads', () => ({
  loadFullEntry: vi.fn(),
  useThreadsStore: { subscribe: vi.fn() },
}))

vi.mock('../clamp', () => ({
  Clamp: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('../media/named', () => ({
  toolMedia: () => [],
}))

vi.mock('../use-thread', () => ({
  useEntry: () => state.entry,
}))

vi.mock('./helpers', () => ({
  toolLabel: (entry: Pick<ToolEntry, 'toolKind' | 'title' | 'rawInput'>) =>
    entry.toolKind === 'execute'
      ? { verb: 'Ran', target: entry.rawInput ?? entry.title, kind: 'command' as const }
      : { verb: null, target: entry.title, kind: 'title' as const },
}))

vi.mock('./thought-translation', () => ({
  ThoughtSummaryView: () => null,
}))

vi.mock('./tool-parts', () => ({
  ContentBlock: ({ index, content }: { index: number; content: ToolContent }) => {
    renderedBlocks.push({ index, content })
    return createElement('div', { 'data-block-index': index, 'data-block-type': content.type })
  },
  ToolMedia: () => null,
}))

vi.mock('./use-diff-stats', () => ({
  useDiffStats: () => null,
}))

vi.mock('./use-opened', () => ({
  expandPrefsKey: () => 'default',
  shouldAutoExpandFull: () => false,
  useThreadExpandPrefs: () => ({ autoExpandTools: 'errors', autoExpandDepth: 'steps' }),
}))

function commandEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 't:1',
    title: 'bash',
    toolKind: 'execute',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('ToolBody command output rendering', () => {
  beforeEach(() => {
    state.entry = undefined
    renderedBlocks.length = 0
  })

  it('renders non-fenced ACP command output in ShellBlock pre without Markdown fallback or duplicate sections', () => {
    const command = "echo 'C:\\Users\\demo\\.local\\bin\\tool.exe'; echo ===; echo '2.1.0'; exit 1"
    const output = 'C:\\Users\\demo\\.local\\bin\\tool.exe\n===\n2.1.0\nhttps://example.com/tool'
    state.entry = commandEntry({
      status: 'failed',
      rawInput: command,
      content: [
        { type: 'markdown', markdown: `$ ${command}` },
        { type: 'markdown', markdown: output },
        { type: 'markdown', markdown: `${output}\n` },
      ],
    })

    const html = renderToStaticMarkup(
      createElement(ToolBody, { sessionId: 's1', entryId: 't:1', projectPath: '/repo' }),
    )

    expect(html).toContain('data-section="toolCall.section.command"')
    expect(html).toContain('data-section="toolCall.section.output"')
    expect(html).toContain('status.failed')
    expect(html).toContain(
      '<pre data-search-body="">C:\\Users\\demo\\.local\\bin\\tool.exe\n===\n2.1.0\nhttps://example.com/tool</pre>',
    )
    expect(html).not.toContain('toolCall.noOutput')
    expect(html).not.toContain('data-section="toolCall.section.result"')
    expect(html).not.toContain('<h1')
    expect(html).not.toContain('<a ')
    expect(renderedBlocks).toEqual([])
  })

  it('keeps non-text mixed content with original indices after extracting plain text output', () => {
    const diff: ToolContent = {
      type: 'diff',
      path: '/repo/a.ts',
      oldText: 'a\n',
      newText: 'b\n',
    }
    const image: ToolContent = {
      type: 'ref',
      ref: { kind: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
    }
    state.entry = commandEntry({
      rawInput: 'build-and-shot',
      content: [
        { type: 'markdown', markdown: '$ build-and-shot' },
        { type: 'markdown', markdown: 'ok\nall passed\n' },
        diff,
        image,
      ],
    })

    const html = renderToStaticMarkup(
      createElement(ToolBody, { sessionId: 's1', entryId: 't:1', projectPath: '/repo' }),
    )

    expect(html).toContain('<pre data-search-body="">ok\nall passed</pre>')
    expect(html).toContain('data-section="toolCall.section.changes"')
    expect(html).not.toContain('data-section="toolCall.section.result"')
    expect(renderedBlocks).toEqual([
      { index: 2, content: diff },
      { index: 3, content: image },
    ])
  })

  it('treats a short command with only a $ <command> echo as having no expandable body', () => {
    const echoOnly = commandEntry({
      rawInput: 'echo -n',
      content: [{ type: 'markdown', markdown: '$ echo -n' }],
    })
    expect(toolHasBody(echoOnly, '/repo')).toBe(false)

    const withOutput = commandEntry({
      rawInput: 'echo hi',
      content: [
        { type: 'markdown', markdown: '$ echo hi' },
        { type: 'markdown', markdown: 'hi' },
      ],
    })
    expect(toolHasBody(withOutput, '/repo')).toBe(true)
  })
})
