import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { Text } from '@codemirror/state'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, SessionView, ThreadEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { fileQuote, passageSelection } from '@renderer/features/files/file-quote'
import { FileRefsSnapshotContext } from '@renderer/features/files/file-refs'
import { SentText } from '@renderer/features/session/entries/sent-text'
import { Composer } from '@renderer/features/session/composer/composer'
import {
  addDraftQuote,
  decodeClipboardQuotes,
  draftQuotes,
  editFileQuote,
  encodeClipboardQuotes,
  importDraftQuotes,
  quoteToken,
  serializeComposerQuotes,
  setDraftQuotes,
} from '@renderer/features/session/composer/draft-quotes'
import {
  clearDraft,
  flushDraft,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  draftAttachments,
  setDraftAttachments,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

const AGENT = 'codex' as AgentId

// happy-dom tells of a selection change at once, in the middle of the editor's own update, where a
// browser waits for it to end; first on the document, this keeps the editor from hearing it.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())

// happy-dom rejects a promise nobody waits for when an animation is cancelled.
MotionGlobalConfig.skipAnimations = true

interface Call {
  method: string
  params: Record<string, unknown>
  answer: (value: unknown) => void
}

let calls: Call[] = []
const of = (method: string) => calls.filter((call) => call.method === method)

function request(method: string, params: unknown): Promise<unknown> {
  return new Promise((answer) => {
    calls.push({ method, params: params as Record<string, unknown>, answer })
  })
}

const FILE: DraftAttachment = {
  key: 'file',
  name: 'log.txt',
  kind: 'file',
  status: 'ready',
  attachment: {
    id: 'att-1',
    type: 'file',
    name: 'log.txt',
    uri: 'file:///tmp/log.txt',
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
}

const sent = (id: string, text: string): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})

function setSession(
  id: string,
  entries: ThreadEntry[],
  older: number | null = null,
  changes: Partial<SessionView> = {},
): void {
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [id]: {
        status: 'ready',
        older,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: entries.map((entry) => entry.id),
          byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
          session: {
            id,
            agentId: AGENT,
            projectPath: '/Users/me/code/app',
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: id,
            commands: [],
            config: [],
            queue: [],
            ...changes,
          },
        },
      },
    } as never,
  }))
}

function setStatus(id: string, status: SessionView['status']): void {
  act(() =>
    useThreadsStore.setState((s) => {
      const replica = s.replicas[id]!
      const state = replica.state!
      return {
        replicas: {
          ...s.replicas,
          [id]: { ...replica, state: { ...state, session: { ...state.session, status } } },
        },
      }
    }),
  )
}

function page(sessionId: string) {
  return (
    <TooltipProvider>
      <Composer
        key={sessionId}
        sessionId={sessionId}
        agentName="Codex"
        trayAgentId={AGENT}
        trayHostId={null}
      />
    </TooltipProvider>
  )
}

const view = (): EditorView =>
  EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
const text = (): string => view().state.doc.toString()
const caret = (): number => view().state.selection.main.head

// The editor joins edits made within half a second into one undo step, so each key comes later.
const now = Date.now.bind(Date)
let waited = 0
const pause = () => (waited += 1000)

function key(name: string, init: KeyboardEventInit = {}): void {
  pause()
  fireEvent.keyDown(view().contentDOM, { key: name, ...init })
}

// CodeMirror reads the platform's modifier from the page's own `navigator`.
const MOD = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
const undo = () => key('z', { ...MOD, keyCode: 90 })
const redo = () =>
  'metaKey' in MOD
    ? key('Z', { ...MOD, shiftKey: true, keyCode: 90 })
    : key('y', { ...MOD, keyCode: 89 })

/** Types at the caret. */
function type(typed: string): void {
  pause()
  act(() => {
    const at = caret()
    view().dispatch({
      changes: { from: at, insert: typed },
      selection: { anchor: at + typed.length },
      userEvent: 'input.type',
    })
  })
}

function moveCaret(pos: number): void {
  act(() => view().dispatch({ selection: { anchor: pos } }))
}

async function answerPage(entries: ThreadEntry[]): Promise<void> {
  await act(async () => of('sessions.page')[0]!.answer({ entries, older: null }))
  await settle()
}

let count = 0
let SESSION = ''
let OTHER = ''

async function open(): Promise<ReturnType<typeof render>> {
  const rendered = render(page(SESSION))
  await settle()
  act(() => view().focus())
  return rendered
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => now() + waited)
  applyLanguage('en')
  calls = []
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const served = (value: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, name) => (name === 'request' ? value : noop),
    })
  api.agents = served(request)
  api.hosts = served((_host: string, method: string, params: unknown) => request(method, params))
  seedStores()
  // Sessions of their own, since what a window keeps of one outlives its composer.
  count += 1
  SESSION = `browsed-${count}`
  OTHER = `other-${count}`
  setSession(SESSION, [sent('m1', 'first message'), sent('m2', 'second message')])
  setSession(OTHER, [sent('o1', 'other message')])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  for (const id of [SESSION, OTHER]) {
    setDraftAttachments(id, [])
    setDraftQuotes(id, [])
    clearDraft(id)
  }
})

describe('file quote drafts', () => {
  const file = {
    projectPath: '/Users/me/code/app',
    path: 'src/app.ts',
    startLine: 4,
    endLine: 4,
    column: 2,
    comment: 'Keep this note',
  }

  it('pastes code and notes without a misleading link in another worktree', () => {
    const quote = addDraftQuote(SESSION, '', { file, text: '  run()' })!
    const token = quoteToken(quote.id)
    const clip = decodeClipboardQuotes(encodeClipboardQuotes(token, [quote])!)!
    const pasted = importDraftQuotes(OTHER, '', clip.raw, clip.quotes, '/other')
    expect(pasted.trim()).toBe('```ts\n  run()\n```\n\nKeep this note')
    expect(draftQuotes(OTHER)).toEqual([])
    const local = importDraftQuotes(SESSION, token, clip.raw, clip.quotes, file.projectPath)
    expect(local).not.toBe(token)
    editFileQuote(SESSION, quote.id, 'Edited')
    const quotes = draftQuotes(SESSION)
    expect(serializeComposerQuotes(token, quotes)).toBe(
      '`src/app.ts#L4`\n```ts startLine=4\n  run()\n```\n\nEdited',
    )
    expect(serializeComposerQuotes(local, quotes)).toContain('Keep this note')
  })

  it('rejects oversized file quotes, pastes and note edits without losing the saved draft', () => {
    const quote = addDraftQuote(SESSION, '', { file, text: 'run()' })!
    const token = quoteToken(quote.id)
    const current = 'x'.repeat(300_000) + token
    writeDraft(SESSION, current)
    const oversized = { ...quote, text: '"'.repeat(120_000) }
    expect(addDraftQuote(SESSION, current, oversized)).toBeNull()
    expect(importDraftQuotes(SESSION, current, token, [oversized], file.projectPath)).toBe('')
    expect(editFileQuote(SESSION, quote.id, oversized.text)).toBe(false)
    expect(draftQuotes(SESSION)).toEqual([quote])
    flushDraft(SESSION)
    expect(JSON.parse(localStorage.getItem(`draft:${SESSION}`)!).quotes).toEqual([quote])
    // Replacing selected text can make room for the same quote.
    expect(addDraftQuote(SESSION, current, oversized, { from: 0, to: 300_000 })).not.toBeNull()
  })

  it('accepts a file quote event only once the composer is enabled', async () => {
    await open()
    const insert = () =>
      act(() =>
        emitAppEvent({
          kind: 'quote-into-composer',
          draft: SESSION,
          paneId: null,
          quote: { file, text: 'run()' },
        }),
      )
    setStatus(SESSION, 'starting')
    insert()
    expect(draftQuotes(SESSION)).toHaveLength(0)
    expect(text()).toBe('')
    setStatus(SESSION, 'ready')
    insert()
    expect(draftQuotes(SESSION)).toHaveLength(1)
    expect(text()).toContain(quoteToken(draftQuotes(SESSION)[0]!.id))
  })

  it('reveals the line without selecting stale, ambiguous or clamped excerpts', () => {
    const doc = Text.of(['a + a', '  run()', '}'])
    expect(passageSelection(doc, 2, { text: 'run()' }).selection).toEqual({ anchor: 8, head: 13 })
    expect(passageSelection(doc, 2, { text: 'run()', column: 0 }).selection).toEqual({ anchor: 6 })
    expect(passageSelection(doc, 1, { text: 'a' }).selection).toEqual({ anchor: 0 })
    expect(passageSelection(doc, 1, { text: 'a', column: 4 }).selection).toEqual({
      anchor: 4,
      head: 5,
    })
    expect(passageSelection(doc, 8, { text: '}' })).toEqual({ line: 3, selection: { anchor: 14 } })
    expect(passageSelection(doc, 2, { text: '', column: 3 }).selection).toEqual({ anchor: 6 })
  })

  it('resolves sent file quotes literally even when a trimmed filename exists', () => {
    const paths = ['note.ts ', ' note.ts', '#notes.ts', 'a:b.ts', '100%20.ts', 'a`b.ts']
    const text = [...paths, 'missing.ts', '../note.ts', '/app/note.ts', 'sub/../note.ts']
      .map((path) => fileQuote(path, { lines: [2, 2], text: 'x' }))
      .join('\n\n')
    const root = '/app'
    const { container } = render(
      <FileRefsSnapshotContext
        value={{
          projectPath: root,
          roots: [root],
          grantedRoots: null,
          platformForRoot: () => 'linux',
          byProject: {
            [root]: {
              paths,
              known: new Set([...paths, 'note.ts']),
              knownFolders: new Set<string>(),
              folders: [],
              ignored: [],
              ignoredFolders: [],
              partialFolders: [],
              externalSymlinks: [],
              truncated: false,
              error: null,
            },
          },
          folderReads: {},
          linkChecks: {},
        }}
      >
        <SentText
          text={text}
          context={{ commands: [], resolve: () => null }}
          renderChip={() => null}
        />
      </FileRefsSnapshotContext>,
    )
    expect(
      Array.from(container.querySelectorAll<HTMLElement>('[data-file-ref]'), (el) => el.title),
    ).toEqual(paths.map((path) => path + ':2'))
  })

  it('removes only the clicked chip when two file quotes are adjacent', async () => {
    const a = addDraftQuote(SESSION, '', { file, text: 'one' })!
    const b = addDraftQuote(SESSION, quoteToken(a.id), { file, text: 'two' })!
    const both = quoteToken(a.id) + ' ' + quoteToken(b.id)
    writeDraft(SESSION, both)
    await open()
    const remove = view().dom.querySelector('[data-chip-remove]')!
    fireEvent.mouseDown(remove, { button: 0 })
    expect(text()).toBe(both)
    fireEvent.click(remove)
    expect(text()).toBe(quoteToken(b.id))
  })
})

describe('undo after browsing the input history (#9493)', () => {
  it('goes to the edits before the draft, never to a sent message', async () => {
    await open()
    type('one')
    type(' two')
    moveCaret(0)
    key('ArrowUp')
    expect(text()).toBe('second message')
    key('ArrowUp')
    expect(text()).toBe('first message')
    key('ArrowDown')
    key('ArrowDown')
    expect(text()).toBe('one two')
    undo()
    expect(text()).toBe('one')
    expect(readDraft(SESSION)).toBe('one')
    undo()
    expect(text()).toBe('')
    undo()
    expect(text()).toBe('')
    redo()
    redo()
    redo()
    expect(text()).toBe('one two')
  })

  it('keeps what could be redone before browsing', async () => {
    await open()
    type('one')
    type(' two')
    undo()
    moveCaret(0)
    key('ArrowUp')
    key('Escape')
    expect(text()).toBe('one')
    redo()
    expect(text()).toBe('one two')
  })

  it('puts the draft back while a sent message shows', async () => {
    await open()
    type('one')
    moveCaret(0)
    key('ArrowUp')
    undo()
    expect(text()).toBe('one')
    redo()
    expect(text()).toBe('one')
  })

  it('goes back to the draft from a sent message that was edited', async () => {
    await open()
    type('one')
    moveCaret(0)
    key('ArrowUp')
    type('!')
    expect(readDraft(SESSION)).toBe('second message!')
    key('ArrowDown')
    expect(text()).toBe('second message!')
    undo()
    expect(text()).toBe('second message')
    undo()
    expect(text()).toBe('one')
  })
})

describe('input history that is still loading (#9494)', () => {
  const OLDER = [sent('m0', 'older message')]

  beforeEach(() => setSession(SESSION, [], 5))

  async function browse(): Promise<ReturnType<typeof render>> {
    const rendered = await open()
    key('ArrowUp')
    expect(of('sessions.page')).toHaveLength(1)
    expect(text()).toBe('')
    return rendered
  }

  it('shows once it is there', async () => {
    await browse()
    await answerPage(OLDER)
    expect(text()).toBe('older message')
  })

  it('is dropped after Escape', async () => {
    await browse()
    key('Escape')
    await answerPage(OLDER)
    expect(text()).toBe('')
  })

  it('is left to load when Escape is the input method’s', async () => {
    await browse()
    key('Escape', { keyCode: 229, isComposing: true })
    await answerPage(OLDER)
    expect(text()).toBe('older message')
  })

  it('is dropped once an input method starts composing', async () => {
    await browse()
    fireEvent.compositionStart(view().contentDOM)
    await answerPage(OLDER)
    expect(text()).toBe('')
  })

  it('is dropped after typing, also when the text is the same again', async () => {
    await browse()
    type('a')
    undo()
    expect(text()).toBe('')
    await answerPage(OLDER)
    expect(text()).toBe('')
  })

  it('is dropped when the box is written or cleared', async () => {
    await browse()
    act(() => emitAppEvent({ kind: 'draft-written', draft: SESSION }))
    await answerPage(OLDER)
    expect(text()).toBe('')
  })

  it('is dropped when the box is disabled meanwhile', async () => {
    await browse()
    setStatus(SESSION, 'starting')
    setStatus(SESSION, 'ready')
    await answerPage(OLDER)
    expect(text()).toBe('')
  })

  it('never lands in another session', async () => {
    const rendered = await browse()
    rendered.rerender(page(OTHER))
    await settle()
    act(() => view().focus())
    await answerPage(OLDER)
    expect(text()).toBe('')
    rendered.rerender(page(SESSION))
    await settle()
    expect(text()).toBe('')
  })
})

describe('the draft behind the input history (#9495)', () => {
  let draft = ''

  beforeEach(() => {
    const quote = addDraftQuote(SESSION, '', { text: 'A quoted line' })!
    draft = `/review the change ${quoteToken(quote.id)}`
    writeDraft(SESSION, draft)
    setDraftAttachments(SESSION, [FILE])
  })

  async function browse(): Promise<ReturnType<typeof render>> {
    const rendered = await open()
    moveCaret(0)
    key('ArrowUp')
    expect(text()).toBe('second message')
    return rendered
  }

  function expectDraft(): void {
    expect(text()).toBe(draft)
    expect(caret()).toBe(0)
    expect(readDraft(SESSION)).toBe(draft)
    expect(draftQuotes(SESSION)).toHaveLength(1)
    expect(draftAttachments(SESSION)).toHaveLength(1)
  }

  it('comes back with Down after the box was disabled', async () => {
    await browse()
    setStatus(SESSION, 'starting')
    expect(text()).toBe('second message')
    setStatus(SESSION, 'ready')
    key('ArrowDown')
    expectDraft()
  })

  it('comes back with Down after a visit to another session', async () => {
    const rendered = await browse()
    rendered.rerender(page(OTHER))
    await settle()
    expect(text()).toBe('')
    rendered.rerender(page(SESSION))
    await settle()
    expect(text()).toBe('second message')
    key('ArrowDown')
    expectDraft()
    undo()
    expect(text()).toBe(draft)
  })

  it('gives way to a draft written while the session was away', async () => {
    const rendered = await browse()
    rendered.rerender(page(OTHER))
    await settle()
    writeDraft(SESSION, 'Newer text')
    rendered.rerender(page(SESSION))
    await settle()
    expect(text()).toBe('Newer text')
  })

  it('comes back when the message left the loaded history', async () => {
    await browse()
    act(() => setSession(SESSION, [sent('m9', 'newest message')], 5))
    key('ArrowDown')
    expectDraft()
  })

  it('is what the window stores, not the sent message', async () => {
    const rendered = await browse()
    rendered.unmount()
    flushDraft(SESSION)
    const stored = localStorage.getItem(`draft:${SESSION}`) ?? ''
    expect(stored).toContain('/review the change')
    expect(stored).not.toContain('second message')
  })
})
