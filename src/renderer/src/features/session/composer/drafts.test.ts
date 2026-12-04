import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  botDraftId,
  clearDraft,
  draftIds,
  draftedSessions,
  flushDraft,
  isNewSessionDraft,
  NEW_SESSION_DRAFT,
  newSessionDraftId,
  parseDraft,
  readDraft,
  readDraftArtifacts,
  readDraftComments,
  readDraftDelegateTarget,
  readDraftQuotes,
  writeDraft,
  writeDraftArtifacts,
  writeDraftComments,
  writeDraftDelegateTarget,
  writeDraftQuotes,
  type AttachedArtifact,
  type DelegateTarget,
  type DraftComment,
  type DraftQuote,
} from './drafts'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
  key: (index: number) => [...store.keys()][index] ?? null,
  get length() {
    return store.size
  },
})

const comment = (id: string, entryId = 'e1'): DraftComment => ({
  id,
  entryId,
  passage: 'the passage',
  start: 4,
  end: 15,
  comment: `comment ${id}`,
})

beforeEach(() => {
  store.clear()
  for (const id of draftIds()) clearDraft(id)
})

describe('a draft with comments', () => {
  it('saves the comments with the text and loads them back', () => {
    writeDraft('s1', 'summary')
    writeDraftComments('s1', [comment('a'), comment('b', 'e2')])
    flushDraft('s1')
    const saved = JSON.parse(store.get('draft:s1')!) as Record<string, unknown>
    expect(saved.comments).toHaveLength(2)
    expect(readDraft('s1')).toBe('summary')
    expect(readDraftComments('s1')).toEqual([comment('a'), comment('b', 'e2')])
  })

  it('keeps a draft of comments alone, which counts as a draft', () => {
    writeDraftComments('s1', [comment('a')])
    flushDraft('s1')
    expect(store.has('draft:s1')).toBe(true)
    expect(draftedSessions()).toEqual(['s1'])
  })

  it('reads a draft saved before comments as one without them', () => {
    expect(parseDraft(JSON.stringify({ text: 'hi', attachments: [] })).comments).toEqual([])
    expect(parseDraft('plain text').comments).toEqual([])
  })

  it('drops a stored comment that is not one', () => {
    const raw = JSON.stringify({
      text: '',
      attachments: [],
      comments: [comment('a'), { id: 'b', entryId: 'e1', passage: 'p', start: '0' }, null],
    })
    expect(parseDraft(raw).comments).toEqual([comment('a')])
  })

  it('removes the stored draft once a send has taken the text and the comments', () => {
    writeDraft('s1', 'summary')
    writeDraftComments('s1', [comment('a')])
    flushDraft('s1')
    writeDraft('s1', '')
    writeDraftComments('s1', [])
    flushDraft('s1')
    expect(store.has('draft:s1')).toBe(false)
    expect(readDraftComments('s1')).toEqual([])
  })

  it('clears the comments with the draft', () => {
    writeDraftComments('s2', [comment('a')])
    flushDraft('s2')
    clearDraft('s2')
    expect(readDraftComments('s2')).toEqual([])
    expect(draftedSessions()).toEqual([])
  })
})

describe('a draft with attached artifacts', () => {
  const artifact: AttachedArtifact = {
    id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D1',
    title: 'Design Spec',
    kind: 'document',
  }

  it('saves attached artifacts with the draft and loads them back', () => {
    writeDraft('s1', 'Review this')
    writeDraftArtifacts('s1', [artifact])
    flushDraft('s1')
    expect(readDraft('s1')).toBe('Review this')
    expect(readDraftArtifacts('s1')).toEqual([artifact])
  })

  it('keeps an artifact-only draft and drops malformed or duplicate entries on parse', () => {
    writeDraftArtifacts('s1', [artifact])
    flushDraft('s1')
    expect(draftedSessions()).toEqual(['s1'])

    const raw = JSON.stringify({
      text: '',
      attachments: [],
      artifacts: [
        artifact,
        artifact,
        { id: '', title: 'bad', kind: 'document' },
        { id: 'x', title: 'bad', kind: 'unknown' },
      ],
    })
    expect(parseDraft(raw).artifacts).toEqual([artifact])
    expect(parseDraft(JSON.stringify({ text: 'old', attachments: [] })).artifacts).toEqual([])
  })
})

describe('a draft with a delegated agent recipient', () => {
  const target: DelegateTarget = { agentId: 'codex', name: 'Codex' }

  it('persists and reloads the delegated recipient across flushes and session switches', () => {
    writeDraft('s1', 'Audit auth middleware')
    writeDraftDelegateTarget('s1', target)
    flushDraft('s1')

    expect(readDraft('s1')).toBe('Audit auth middleware')
    expect(readDraftDelegateTarget('s1')).toEqual(target)
    expect(readDraftDelegateTarget('s2')).toBeNull()
  })

  it('keeps a recipient-only draft until cleared and drops malformed stored values', () => {
    writeDraftDelegateTarget('s1', target)
    flushDraft('s1')
    expect(store.has('draft:s1')).toBe(true)
    expect(readDraftDelegateTarget('s1')).toEqual(target)

    writeDraftDelegateTarget('s1', null)
    flushDraft('s1')
    expect(store.has('draft:s1')).toBe(false)
    expect(readDraftDelegateTarget('s1')).toBeNull()

    expect(parseDraft(JSON.stringify({ text: 'old', attachments: [] })).delegateTarget).toBeNull()
    expect(
      parseDraft(
        JSON.stringify({
          text: '',
          attachments: [],
          delegateTarget: { agentId: 'not-an-agent', name: 'Bad' },
        }),
      ).delegateTarget,
    ).toBeNull()
    expect(
      parseDraft(
        JSON.stringify({
          text: '',
          attachments: [],
          delegateTarget: { agentId: 'codex', name: '   ' },
        }),
      ).delegateTarget,
    ).toBeNull()
  })
})

describe('a Bot empty composer draft (#3221)', () => {
  it('persists under a bot-prefixed draft id while staying excluded from draftedSessions', () => {
    const botDraft = botDraftId('bot-1')
    writeDraft(botDraft, 'Inspect build failure')
    flushDraft(botDraft)
    writeDraft('s1', 'Regular session draft')
    flushDraft('s1')

    expect(readDraft(botDraft)).toBe('Inspect build failure')
    expect(draftIds()).toContain(botDraft)
    expect(draftedSessions()).toEqual(['s1'])

    clearDraft(botDraft)
    expect(readDraft(botDraft)).toBe('')
    expect(draftIds()).not.toContain(botDraft)
  })
})

describe('draft line-break normalization (#3887)', () => {
  it('normalizes CRLF and CR line breaks when reading stored drafts or writing new text', () => {
    store.set(
      'draft:s1',
      JSON.stringify({ text: 'first\r\nsecond\rthird\nfourth', attachments: [] }),
    )
    expect(readDraft('s1')).toBe('first\nsecond\nthird\nfourth')

    expect(parseDraft('legacy\r\nplain\rtext').text).toBe('legacy\nplain\ntext')

    writeDraft('s2', 'alpha\r\nbeta\r\n')
    expect(readDraft('s2')).toBe('alpha\nbeta\n')
    flushDraft('s2')
    const saved = JSON.parse(store.get('draft:s2')!) as { text: string }
    expect(saved.text).toBe('alpha\nbeta\n')
  })
})

describe('a draft with inline quotes (#3558)', () => {
  const quote = (id: string, text = 'Quoted passage'): DraftQuote => ({
    id,
    text,
    entryId: 'entry-2',
    start: 4,
    end: 18,
    turnNumber: 2,
  })

  it('persists referenced inline quotes with the draft text and prunes unreferenced ones on flush', () => {
    writeDraft('s1', '[[quote:q1]] please update this')
    writeDraftQuotes('s1', [quote('q1', 'Keep last hit rate'), quote('q2', 'Removed quote')])
    flushDraft('s1')

    const saved = JSON.parse(store.get('draft:s1')!) as { quotes: DraftQuote[] }
    expect(saved.quotes).toEqual([quote('q1', 'Keep last hit rate')])
    expect(readDraftQuotes('s1')).toEqual([quote('q1', 'Keep last hit rate')])
  })

  it('reads older drafts without quotes as empty and filters malformed or duplicate entries', () => {
    expect(parseDraft(JSON.stringify({ text: 'hi', attachments: [] })).quotes).toEqual([])
    expect(parseDraft('plain text').quotes).toEqual([])

    const raw = JSON.stringify({
      text: '[[quote:q1]]',
      attachments: [],
      quotes: [
        quote('q1', 'Valid'),
        quote('q1', 'Duplicate id'),
        { id: 'bad id!', text: 'Invalid id chars' },
        { id: 'q3', text: '   ' },
        { id: 'q4', text: 'Bad turn', turnNumber: 0 },
        null,
      ],
    })
    expect(parseDraft(raw).quotes).toEqual([quote('q1', 'Valid')])
  })

  it('removes the stored draft once text is emptied even if unreferenced quotes existed in memory', () => {
    writeDraft('s1', '[[quote:q1]] ')
    writeDraftQuotes('s1', [quote('q1')])
    writeDraft('s1', '')
    flushDraft('s1')

    expect(store.has('draft:s1')).toBe(false)
    expect(readDraftQuotes('s1')).toEqual([])
  })
})

describe('scoped New session drafts (#3962)', () => {
  it('isolates drafts per project, scratch host, and sub-session while excluding them from draftedSessions', () => {
    const projA = newSessionDraftId({ projectPath: '/work/project-a' })
    const projB = newSessionDraftId({ projectPath: '/work/project-b' })
    const scratchLocal = newSessionDraftId({ noProject: true, hostId: null })
    const scratchRemote = newSessionDraftId({ noProject: true, hostId: 'host-b' })
    const sub = newSessionDraftId({ projectPath: '/work/project-a', parentId: 'parent-1' })

    expect(new Set([projA, projB, scratchLocal, scratchRemote, sub]).size).toBe(5)
    expect(newSessionDraftId()).toBe(NEW_SESSION_DRAFT)
    expect(newSessionDraftId({ projectPath: null, noProject: false })).toBe(NEW_SESSION_DRAFT)

    for (const id of [NEW_SESSION_DRAFT, projA, projB, scratchLocal, scratchRemote, sub]) {
      expect(isNewSessionDraft(id)).toBe(true)
    }
    expect(isNewSessionDraft('s1')).toBe(false)
    expect(isNewSessionDraft(botDraftId('bot-1'))).toBe(false)

    writeDraft(projA, 'Project A prompt')
    writeDraft(projB, 'Project B draft')
    writeDraft('s1', 'Regular session draft')
    flushDraft(projA)
    flushDraft(projB)
    flushDraft('s1')

    expect(readDraft(projA)).toBe('Project A prompt')
    expect(readDraft(projB)).toBe('Project B draft')
    expect(draftedSessions()).toEqual(['s1'])

    clearDraft(projA)
    expect(readDraft(projA)).toBe('')
    expect(readDraft(projB)).toBe('Project B draft')
  })
})
