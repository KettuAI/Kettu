import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { ATTACHMENT_LIMIT, PASTED_TEXT_CHARS } from '@shared/attachments'
import type { AgentId } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { CommandMenu, type CommandGroup } from '@renderer/components/affect/command-menu'
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@renderer/components/ui/combobox'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import { clearDraft, readDraft } from '@renderer/features/session/composer/drafts'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  draftAttachments,
  setDraftAttachments,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { useFilesStore, type ProjectFiles } from '@renderer/stores/files'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

const AGENT = 'codex' as AgentId
const PROJECT = '/Users/me/code/app'
const SESSION = 'live-lists'

// As in the input history's test: a browser tells of a selection change after the editor's update.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const summary = (id: string, updatedAt: number, changes: Partial<SessionSummary> = {}) =>
  ({
    ...Object.values(useSessionsStore.getState().byId)[0]!,
    id,
    title: `Topic ${id}`,
    projectPath: PROJECT,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    origin: 'user',
    parentId: null,
    archivedAt: null,
    updatedAt,
    ...changes,
  }) as SessionSummary

const setSessions = (...items: SessionSummary[]) =>
  useSessionsStore.setState({ byId: Object.fromEntries(items.map((item) => [item.id, item])) })

const attached = (index: number): DraftAttachment => ({
  key: `full-${index}`,
  name: `log-${index}.txt`,
  kind: 'file',
  status: 'ready',
  attachment: {
    id: `att-${index}`,
    type: 'file',
    name: `log-${index}.txt`,
    uri: `file:///tmp/log-${index}.txt`,
    mimeType: 'text/plain',
    size: 4,
    sent: null,
    thumb: null,
    blob: null,
  },
  thumb: null,
  size: 4,
  pixels: null,
  scaled: null,
  error: null,
})
const attach = (count: number) =>
  setDraftAttachments(
    SESSION,
    Array.from({ length: count }, (_, index) => attached(index)),
  )

const view = (): EditorView =>
  EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
const text = (): string => view().state.doc.toString()
/** The editor as it reads, where a session's reference shows its title. */
const shown = (): string => view().contentDOM.textContent ?? ''
const key = (name: string) => fireEvent.keyDown(view().contentDOM, { key: name })

async function type(typed: string): Promise<void> {
  act(() => {
    const at = view().state.selection.main.head
    view().dispatch({
      changes: { from: at, insert: typed },
      selection: { anchor: at + typed.length },
      userEvent: 'input.type',
    })
  })
  await settle()
}

async function open(): Promise<void> {
  render(
    <TooltipProvider>
      <Composer sessionId={SESSION} agentName="Codex" trayAgentId={AGENT} trayHostId={null} />
    </TooltipProvider>,
  )
  await settle()
  act(() => view().focus())
}

const highlighted = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[role="option"][data-highlighted]')

/** The row the screen reader is on, which must be the highlighted one. */
function current(): string {
  const row = highlighted()
  const id = document
    .querySelector('[aria-activedescendant]')
    ?.getAttribute('aria-activedescendant')
  expect(id).toBe(row?.id)
  return row?.textContent ?? ''
}

beforeEach(() => {
  applyLanguage('en')
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const served = (request: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, name) => (name === 'request' ? request : noop),
    })
  api.agents = served(() => new Promise(() => {}))
  api.hosts = served(() => new Promise(() => {}))
  seedStores()
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: [],
          byId: {},
          session: {
            id: SESSION,
            agentId: AGENT,
            projectPath: PROJECT,
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: SESSION,
            commands: [],
            config: [],
            queue: [],
          },
        },
      },
    } as never,
  })
  const paths = ['src/topic.ts', 'src/other.ts']
  useFilesStore.setState({
    byProject: {
      [PROJECT]: {
        paths,
        folders: [],
        ignored: [],
        ignoredFolders: [],
        partialFolders: [],
        externalSymlinks: [],
        known: new Set(paths),
        knownFolders: new Set(['src']),
        truncated: false,
        error: null,
      } satisfies ProjectFiles,
    },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setDraftAttachments(SESSION, [])
  clearDraft(SESSION)
})

describe('the @ menu while its sessions change (#9507)', () => {
  beforeEach(() => setSessions(summary('alpha', 300), summary('bravo', 200), summary('gamma', 100)))

  it('chooses the highlighted session after the list was sorted again', async () => {
    await open()
    await type('@topic')
    expect(current()).toContain('Topic alpha')
    act(() => setSessions(summary('alpha', 300), summary('bravo', 400), summary('gamma', 100)))
    expect(current()).toContain('Topic alpha')
    key('Enter')
    expect(shown()).toContain('Topic alpha')
  })

  it('keeps the row the arrows chose, and goes on from it', async () => {
    await open()
    await type('@topic')
    key('ArrowDown')
    expect(current()).toContain('Topic bravo')
    act(() => setSessions(summary('alpha', 300), summary('bravo', 200), summary('gamma', 400)))
    expect(current()).toContain('Topic bravo')
    key('ArrowUp')
    expect(current()).toContain('Topic alpha')
  })

  it('chooses nothing with the first Enter after the highlighted session left', async () => {
    await open()
    await type('@topic')
    key('ArrowDown')
    act(() => setSessions(summary('alpha', 300), summary('gamma', 100)))
    expect(current()).toContain('Topic alpha')
    key('Enter')
    expect(text()).toBe('@topic')
    key('Enter')
    expect(shown()).toContain('Topic alpha')
  })

  it('starts on the first row for another query', async () => {
    await open()
    await type('@topi')
    key('ArrowDown')
    key('ArrowDown')
    expect(current()).toContain('Topic gamma')
    await type('c')
    expect(current()).toContain('Topic alpha')
  })
})

describe('a composer full of attachments (#9505)', () => {
  const notice = 'Only 20 attachments fit in one message'

  beforeEach(() => {
    setSessions()
    attach(ATTACHMENT_LIMIT)
  })

  function expectUnchanged(typed: string): void {
    expect(text()).toBe(typed)
    expect(readDraft(SESSION)).toBe(typed)
    expect(draftAttachments(SESSION)).toHaveLength(ATTACHMENT_LIMIT)
    expect(document.body.textContent).toContain(notice)
  }

  it('keeps the text when a file is chosen, and says why', async () => {
    await open()
    await type('see @topic')
    expect(current()).toContain('topic.ts')
    key('Enter')
    expectUnchanged('see @topic')
  })

  it('takes the file once there is room for it', async () => {
    attach(ATTACHMENT_LIMIT - 1)
    await open()
    await type('see @topic')
    key('Enter')
    expect(text()).toBe('see @topic.ts ')
    expect(draftAttachments(SESSION).at(-1)?.name).toBe('topic.ts')
  })

  const paste = (files: File[], plain: string) =>
    fireEvent.paste(view().contentDOM, {
      clipboardData: { files, types: [], items: [], getData: () => plain },
    })

  it('keeps the text when a picture or a long text is pasted', async () => {
    const api = window.kettu as unknown as Record<string, unknown>
    api.attachments = { fromClipboard: () => null }
    await open()
    await type('see ')
    paste([new File(['x'], 'shot.png', { type: 'image/png' })], '')
    await settle()
    expectUnchanged('see ')
    paste([], 'x'.repeat(PASTED_TEXT_CHARS + 1))
    await settle()
    expectUnchanged('see ')
  })

  it('keeps the text when files are dropped', async () => {
    await open()
    await type('see ')
    act(() =>
      emitAppEvent({ kind: 'drop-attachments', draft: SESSION, files: [new File(['x'], 'a.txt')] }),
    )
    await settle()
    expectUnchanged('see ')
  })
})

const NAMES = ['alpha', 'bravo', 'gamma']

describe('other lists that change while they show (#9507)', () => {
  it('the command palette runs the highlighted command', () => {
    const run = vi.fn()
    const groups = (names: string[]): CommandGroup[] => [
      { id: 'sessions', label: 'Sessions', commands: names.map((id) => ({ id, label: id })) },
    ]
    const menu = (names: string[]) => (
      <CommandMenu groups={groups(names)} onRun={run} filter={false} ask={false} />
    )
    const rendered = render(menu(NAMES))
    const input = rendered.getByRole('combobox')
    rendered.rerender(menu(['bravo', 'alpha', 'gamma']))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(run).toHaveBeenLastCalledWith('alpha')
    run.mockClear()
    rendered.rerender(menu(['bravo', 'gamma']))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(run).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(run).toHaveBeenLastCalledWith('bravo')
  })

  it('a combobox chooses the highlighted item', async () => {
    const choose = vi.fn()
    const box = (names: string[]) => (
      <Combobox inline open autoHighlight items={names} value={null} onValueChange={choose}>
        <ComboboxInput showTrigger={false} />
        <ComboboxList>
          {(name: string) => (
            <ComboboxItem key={name} value={name}>
              {name}
            </ComboboxItem>
          )}
        </ComboboxList>
      </Combobox>
    )
    const rendered = render(box(NAMES))
    await settle()
    const input = rendered.getByRole('combobox')
    act(() => input.focus())
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await settle()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await settle()
    expect(highlighted()?.textContent).toContain('bravo')
    rendered.rerender(box(['bravo', 'alpha', 'gamma']))
    await settle()
    expect(current()).toContain('bravo')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(choose.mock.lastCall?.[0]).toBe('bravo')
    choose.mockClear()
    await settle()
    rendered.rerender(box(['alpha', 'gamma']))
    await settle()
    expect(current()).toContain('alpha')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(choose).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(choose.mock.lastCall?.[0]).toBe('alpha')
  })
})
