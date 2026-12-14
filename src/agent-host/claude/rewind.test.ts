import { describe, expect, it } from 'vitest'
import {
  chainForkedUuids,
  forkCut,
  forkedFromSessions,
  forkedUuids,
  hasDirectRef,
  rewindCut,
  RewindPointMissing,
  type TranscriptRecord,
} from './rewind'

const imageBlock = (data = 'iVBORw0KGgo=') => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data },
})
const prompt = (uuid: string, parentUuid: string | null, text: string): TranscriptRecord => ({
  type: 'user',
  uuid,
  parentUuid,
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const imagePrompt = (
  uuid: string,
  parentUuid: string | null,
  extraBlocks: unknown[] = [],
): TranscriptRecord => ({
  type: 'user',
  uuid,
  parentUuid,
  message: { role: 'user', content: [...extraBlocks, imageBlock()] },
})
const reply = (uuid: string, parentUuid: string): TranscriptRecord => ({
  type: 'assistant',
  uuid,
  parentUuid,
  message: { content: [{ type: 'text', text: 'Done.' }] },
})

const transcript: TranscriptRecord[] = [
  prompt('u1', null, 'Fix the test'),
  reply('a1', 'u1'),
  { type: 'system', subtype: 'local_command', uuid: 'c1', parentUuid: 'a1', content: '/usage' },
  prompt('c2', 'c1', '<local-command-stdout>42%</local-command-stdout>'),
  prompt('u2', 'c2', 'Now the docs'),
  reply('a2', 'u2'),
  prompt('u3', 'a2', 'Now the docs'),
]

describe('rewindCut', () => {
  it('cuts at the record before the prompt, past a local command run in between', () => {
    expect(rewindCut(transcript, { ref: 'u2', text: 'Now the docs', occurrence: 1 })).toBe('a1')
    expect(rewindCut(transcript, { ref: 'u3', text: 'Now the docs', occurrence: 2 })).toBe('a2')
  })

  it('finds a prompt sent before Kettu kept its id by its text and occurrence', () => {
    expect(rewindCut(transcript, { ref: null, text: 'Now the docs', occurrence: 2 })).toBe('a2')
    expect(rewindCut(transcript, { ref: 'gone', text: 'Fix the test', occurrence: 1 })).toBeNull()
  })

  it('finds a prompt a fork copied by the id it was copied from', () => {
    const fork = [{ ...prompt('f1', null, 'Fix'), forkedFrom: { messageUuid: 'u1' } }]
    fork.push({ ...reply('f2', 'f1'), forkedFrom: { messageUuid: 'a1' } })
    fork.push({ ...prompt('f3', 'f2', 'Again'), forkedFrom: { messageUuid: 'u9' } })
    expect(rewindCut(fork, { ref: 'u9', text: 'Again', occurrence: 1 })).toBe('f2')
  })

  it('finds an ancestor ref through resolvedRefs for multi-level legacy forks', () => {
    const fork: TranscriptRecord[] = [
      { ...prompt('g1', null, 'Fix'), forkedFrom: { sessionId: 'fork-1', messageUuid: 'f1' } },
      { ...reply('g2', 'g1'), forkedFrom: { sessionId: 'fork-1', messageUuid: 'f2' } },
      { ...imagePrompt('g3', 'g2'), forkedFrom: { sessionId: 'fork-1', messageUuid: 'f3' } },
    ]
    expect(rewindCut(fork, { ref: 'u3', text: '', occurrence: 2 }, { u3: 'g3' })).toBe('g2')
  })

  it('matches image-only prompts by 1-based ordinal when ref misses, skipping non-prompt user records', () => {
    const mixed: TranscriptRecord[] = [
      prompt('u1', null, '<kettu-guide>\nUse Kettu.\n</kettu-guide>\n\nFirst text'),
      reply('a1', 'u1'),
      {
        type: 'user',
        uuid: 'tr1',
        parentUuid: 'a1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
        },
      },
      prompt(
        'cs1',
        'tr1',
        'This session is being continued from a previous conversation that ran out of context.',
      ),
      prompt('meta1', 'cs1', '<task-notification>done</task-notification>'),
      prompt('int1', 'meta1', '[Request interrupted by user for tool use]'),
      { ...prompt('side1', 'int1', 'Subagent prompt'), isSidechain: true },
      imagePrompt('u2', 'int1'),
      reply('a2', 'u2'),
      imagePrompt('u3', 'a2', [
        { type: 'text', text: '<kettu-guide>\nUse Kettu.\n</kettu-guide>\n\n' },
      ]),
      reply('a3', 'u3'),
    ]
    expect(rewindCut(mixed, { ref: null, text: '', occurrence: 2 })).toBe('int1')
    expect(rewindCut(mixed, { ref: 'stale-fork-ref', text: '', occurrence: 3 })).toBe('a2')
    // 底层确实缺少第 4 条纯图片消息时，仍应抛出 RewindPointMissing。
    expect(() => rewindCut(mixed, { ref: 'missing-u4', text: '', occurrence: 4 })).toThrow(
      RewindPointMissing,
    )
  })

  it('matches text-plus-image prompts without being thrown off by Kettu ahead tags', () => {
    const mixed: TranscriptRecord[] = [
      prompt('u1', null, '<kettu-guide>\nCheck camera preview.\n</kettu-guide>\n\nHello'),
      reply('a1', 'u1'),
      imagePrompt('u2', 'a1', [{ type: 'text', text: 'Check camera preview' }]),
      reply('a2', 'u2'),
    ]
    // Kettu 前置 guide 里的词不应把第一条消息误算为 occurrence 1。
    expect(
      rewindCut(mixed, { ref: 'stale-ref', text: 'Check camera preview', occurrence: 1 }),
    ).toBe('a1')
    expect(() =>
      rewindCut(mixed, { ref: 'stale-ref', text: 'Check camera preview', occurrence: 2 }),
    ).toThrow(RewindPointMissing)
  })

  it('says when the prompt is not in the transcript', () => {
    expect(() => rewindCut(transcript, { ref: null, text: 'Other', occurrence: 1 })).toThrow(
      RewindPointMissing,
    )
  })
})

describe('forkedUuids', () => {
  it("maps the records a fork copied from their source's ids", () => {
    const fork: TranscriptRecord[] = [
      { ...prompt('f1', null, 'Fix'), forkedFrom: { sessionId: 's', messageUuid: 'u1' } },
      { ...reply('f2', 'f1'), forkedFrom: { sessionId: 's', messageUuid: 'a1' } },
      prompt('f3', 'f2', 'New'),
    ]
    expect(forkedUuids(fork)).toEqual({ u1: 'f1', a1: 'f2' })
    expect(hasDirectRef(fork, 'u1')).toBe(true)
    expect(hasDirectRef(fork, 'f3')).toBe(true)
    expect(hasDirectRef(fork, 'missing')).toBe(false)
    expect(forkedFromSessions(fork)).toEqual(['s'])
  })

  it('chains earlier forkedFrom ids through a second fork when given the source transcript', () => {
    const firstFork: TranscriptRecord[] = [
      { ...prompt('f1', null, 'Fix'), forkedFrom: { sessionId: 's', messageUuid: 'u1' } },
      { ...reply('f2', 'f1'), forkedFrom: { sessionId: 's', messageUuid: 'a1' } },
      prompt('f3', 'f2', 'Second'),
    ]
    const secondFork: TranscriptRecord[] = [
      { ...prompt('g1', null, 'Fix'), forkedFrom: { sessionId: 'fork-1', messageUuid: 'f1' } },
      { ...reply('g2', 'g1'), forkedFrom: { sessionId: 'fork-1', messageUuid: 'f2' } },
    ]
    expect(forkedUuids(secondFork, firstFork)).toEqual({
      f1: 'g1',
      f2: 'g2',
      u1: 'g1',
      a1: 'g2',
    })
    expect(chainForkedUuids({ f1: 'g1' }, firstFork)).toEqual({ f1: 'g1', u1: 'g1' })
  })

  it('aligns prompts including image-only and mixed messages when forkedFrom is absent', () => {
    const source: TranscriptRecord[] = [
      prompt('u1', null, 'One'),
      reply('a1', 'u1'),
      imagePrompt('u2', 'a1'),
      reply('a2', 'u2'),
      imagePrompt('u3', 'a2', [{ type: 'text', text: 'Look at this' }]),
      reply('a3', 'u3'),
    ]
    const forkWithoutMeta: TranscriptRecord[] = [
      prompt('f1', null, 'One'),
      reply('f2', 'f1'),
      imagePrompt('f3', 'f2'),
      reply('f4', 'f3'),
      imagePrompt('f5', 'f4', [{ type: 'text', text: 'Look at this' }]),
      reply('f6', 'f5'),
    ]
    expect(forkedUuids(forkWithoutMeta, source)).toEqual({
      u1: 'f1',
      u2: 'f3',
      u3: 'f5',
    })

    // 内容签名不匹配时不应误映射。
    const unrelated: TranscriptRecord[] = [prompt('x1', null, 'Different')]
    expect(forkedUuids(unrelated, source)).toEqual({})
  })
})

describe('forkCut', () => {
  const assistantMsg = (
    uuid: string,
    parentUuid: string,
    id: string,
    text: string,
    extra: Partial<TranscriptRecord> = {},
  ): TranscriptRecord => ({
    type: 'assistant',
    uuid,
    parentUuid,
    message: { id, content: [{ type: 'text', text }] },
    ...extra,
  })

  const compactBoundary = (uuid: string, logicalParentUuid?: string): TranscriptRecord => ({
    type: 'system',
    subtype: 'compact_boundary',
    uuid,
    parentUuid: null,
    ...(logicalParentUuid !== undefined ? { logicalParentUuid } : {}),
  })

  const compactSummary = (uuid: string, parentUuid: string | null): TranscriptRecord => ({
    type: 'user',
    uuid,
    parentUuid,
    isCompactSummary: true,
    message: {
      role: 'user',
      content:
        'This session is being continued from a previous conversation that ran out of context.',
    },
  })

  it('locates pre-compaction assistant messages across multiple logicalParentUuid compactions while skipping dead branches and sidechains', () => {
    const records: TranscriptRecord[] = [
      prompt('u1', null, 'Turn 1'),
      assistantMsg('a1-dead', 'u1', 'msg_dead', 'Done.'),
      {
        type: 'assistant',
        uuid: 'a1-think',
        parentUuid: 'u1',
        message: { id: 'msg_1', content: [{ type: 'thinking', thinking: 'plan' }] },
      },
      assistantMsg('a1-text', 'a1-think', 'msg_1', 'Done.'),
      {
        type: 'assistant',
        uuid: 'a1-side',
        parentUuid: 'a1-text',
        isSidechain: true,
        message: { id: 'msg_side', content: [{ type: 'text', text: 'Done.' }] },
      },
      compactBoundary('cb1', 'a1-text'),
      compactSummary('cs1', 'cb1'),
      prompt('u2', 'cs1', 'Turn 2'),
      assistantMsg('a2', 'u2', 'msg_2', 'Middle reply'),
      compactBoundary('cb2', 'a2'),
      compactSummary('cs2', 'cb2'),
      prompt('u3', 'cs2', 'Turn 3'),
      assistantMsg('a3', 'u3', 'msg_3', 'Done.'),
      { type: 'file-history-snapshot', content: {} },
    ]

    expect(forkCut(records, { messageId: 'msg_1', text: 'Done.', occurrence: 1 })).toBe('a1-text')
    expect(forkCut(records, { messageId: 'msg_2', text: 'Middle reply', occurrence: 1 })).toBe('a2')
    expect(forkCut(records, { messageId: 'msg_3', text: 'Done.', occurrence: 2 })).toBe('a3')
    // Legacy text+occurrence lookup skips the abandoned branch and sidechain.
    expect(forkCut(records, { messageId: 'acp-1', text: 'Done.', occurrence: 1 })).toBe('a1-text')
    expect(forkCut(records, { messageId: 'acp-2', text: 'Done.', occurrence: 2 })).toBe('a3')
    expect(forkCut(records, { messageId: 'acp-3', text: 'Done.', occurrence: 3 })).toBeNull()
  })

  it('bridges broken parent chains when multiple compaction summaries omit logicalParentUuid', () => {
    const records: TranscriptRecord[] = [
      prompt('u1', null, 'Turn 1'),
      assistantMsg('a1', 'u1', 'msg_1', 'First reply'),
      compactBoundary('cb1'),
      compactSummary('cs1', 'cb1'),
      prompt('u2', 'cs1', 'Turn 2'),
      assistantMsg('a2', 'u2', 'msg_2', 'Second reply'),
      // Compaction summary with parentUuid: null directly and no compact_boundary record.
      compactSummary('cs2', null),
      prompt('u3', 'cs2', 'Turn 3'),
      assistantMsg('a3', 'u3', 'msg_3', 'First reply'),
    ]

    expect(forkCut(records, { messageId: 'msg_1', text: 'First reply', occurrence: 1 })).toBe('a1')
    expect(forkCut(records, { messageId: 'msg_2', text: 'Second reply', occurrence: 1 })).toBe('a2')
    expect(forkCut(records, { messageId: 'acp-old', text: 'First reply', occurrence: 1 })).toBe(
      'a1',
    )
    expect(forkCut(records, { messageId: 'acp-new', text: 'First reply', occurrence: 2 })).toBe(
      'a3',
    )
  })

  it('resolves direct record uuids, forkedFrom refs, and multi-level ancestor refs across compactions', () => {
    const records: TranscriptRecord[] = [
      prompt('f1', null, 'Turn 1'),
      {
        type: 'assistant',
        uuid: 'f2',
        parentUuid: 'f1',
        forkedFrom: { sessionId: 's0', messageUuid: 'a1' },
        message: { content: 'First' },
      },
      compactBoundary('cb1', 'f2'),
      compactSummary('cs1', 'cb1'),
      prompt('f3', 'cs1', 'Turn 2'),
      {
        type: 'assistant',
        uuid: 'f4',
        parentUuid: 'f3',
        forkedFrom: { sessionId: 's0', messageUuid: 'a2' },
        message: { content: 'Second' },
      },
    ]

    expect(forkCut(records, { messageId: 'f2', text: 'First', occurrence: 1 })).toBe('f2')
    expect(forkCut(records, { messageId: 'a1', text: 'First', occurrence: 1 })).toBe('f2')
    expect(
      forkCut(records, { messageId: 'orig-a1', text: 'Other', occurrence: 1 }, { 'orig-a1': 'f2' }),
    ).toBe('f2')
    expect(forkCut(records, { messageId: 'missing', text: 'Absent', occurrence: 1 })).toBeNull()
  })
})
