import { describe, expect, it } from 'vitest'
import type { ConfigOption, SideChatEntry, SideChatImage, SideChatQueuedItem } from '@shared/thread'
import type { PromptBlock, PromptImageBlock } from './connection'
import type { HiddenRuntime } from './reports'
import {
  SIDE_QUEUE_MAX,
  SideChatQueue,
  SideChatQueueFullError,
  answerFork,
  answerHidden,
  entryQuestionText,
  sideHistory,
  sidePromptBlocks,
  sideTurnText,
} from './side-chat'
import { parseSideChat, sideChatBlobs } from './threads/side-chat'

function queuedItem(id: string, question: string, quote: string | null = null): SideChatQueuedItem {
  return { id, question, quote, queuedAt: 1_000 }
}

function answeredEntry(
  overrides: Partial<SideChatEntry> & Pick<SideChatEntry, 'id' | 'question' | 'answer'>,
): SideChatEntry {
  return {
    quote: null,
    agentId: 'codex',
    route: 'codex',
    status: 'answered',
    steps: [],
    saw: null,
    error: null,
    askedAt: 1_000,
    answeredAt: 2_000,
    ...overrides,
  }
}

describe('SideChatQueue', () => {
  it('enqueues and shifts items in FIFO order per session', () => {
    const queue = new SideChatQueue()
    expect(queue.has('s1')).toBe(false)
    expect(queue.list('s1')).toEqual([])

    queue.enqueue('s1', queuedItem('q1', 'First'))
    queue.enqueue('s1', queuedItem('q2', 'Second'))
    queue.enqueue('s2', queuedItem('q3', 'Other session'))

    expect(queue.has('s1')).toBe(true)
    expect(queue.list('s1').map((item) => item.id)).toEqual(['q1', 'q2'])
    expect(queue.find('s1', 'q2')?.question).toBe('Second')

    const first = queue.shift('s1')
    expect(first.next?.id).toBe('q1')
    expect(first.queue.map((item) => item.id)).toEqual(['q2'])

    const second = queue.shift('s1')
    expect(second.next?.id).toBe('q2')
    expect(second.queue).toEqual([])
    expect(queue.has('s1')).toBe(false)
    expect(queue.has('s2')).toBe(true)
  })

  it('removes individual items, moves items to front, and clears cleanly', () => {
    const queue = new SideChatQueue()
    queue.enqueue('s1', queuedItem('q1', 'First'))
    queue.enqueue('s1', queuedItem('q2', 'Second'))
    queue.enqueue('s1', queuedItem('q3', 'Third'))

    expect(queue.moveToFront('s1', 'q3')?.map((item) => item.id)).toEqual(['q3', 'q1', 'q2'])
    expect(queue.moveToFront('s1', 'missing')).toBeNull()

    const removed = queue.remove('s1', 'q1')
    expect(removed.removed?.id).toBe('q1')
    expect(removed.queue.map((item) => item.id)).toEqual(['q3', 'q2'])
    expect(queue.remove('s1', 'missing').removed).toBeNull()

    const cleared = queue.clear('s1')
    expect(cleared.map((item) => item.id)).toEqual(['q3', 'q2'])
    expect(queue.has('s1')).toBe(false)
    expect(queue.list('s1')).toEqual([])
  })

  it('rejects new items once the queue reaches its limit', () => {
    const queue = new SideChatQueue(2)
    queue.enqueue('s1', queuedItem('q1', 'One'))
    queue.enqueue('s1', queuedItem('q2', 'Two'))
    expect(() => queue.enqueue('s1', queuedItem('q3', 'Three'))).toThrow(SideChatQueueFullError)
    expect(SIDE_QUEUE_MAX).toBeGreaterThan(2)
  })
})

describe('sideHistory with steered guidance', () => {
  it('folds steered follow-ups into the entry question text carried by later side questions', () => {
    const entry = answeredEntry({
      id: 'e1',
      question: 'Why does auth fail?',
      quote: 'checkToken()',
      steers: [
        { id: 'st1', question: 'Look at src/new-auth.ts instead', quote: null, at: 1_500 },
        { id: 'st2', question: 'Check the expiry branch too', quote: 'exp < now', at: 1_700 },
      ],
      answer: 'The expiry check compares seconds against milliseconds.',
    })

    expect(entryQuestionText(entry)).toBe(
      '> checkToken()\n\nWhy does auth fail?\n\nLook at src/new-auth.ts instead\n\n> exp < now\n\nCheck the expiry branch too',
    )
    expect(sideHistory([entry])).toEqual([
      {
        question: entryQuestionText(entry),
        answer: 'The expiry check compares seconds against milliseconds.',
      },
    ])
  })

  it('preserves valid steers and drops malformed ones when parsing stored side chat', () => {
    const parsed = parseSideChat({
      answerAgent: null,
      entries: [
        {
          id: 'e1',
          question: 'Why?',
          quote: null,
          agentId: 'codex',
          route: 'codex',
          status: 'answered',
          answer: 'Because.',
          steps: [],
          steers: [
            { id: 's1', question: 'Check foo.ts', quote: null, at: 1_200 },
            { id: 'bad', question: 123, quote: null, at: 1_300 },
          ],
          saw: null,
          error: null,
          askedAt: 1_000,
          answeredAt: 2_000,
        },
      ],
    })
    expect(parsed?.entries[0]?.steers).toEqual([
      { id: 's1', question: 'Check foo.ts', quote: null, at: 1_200 },
    ])
  })
})

describe('side-chat image blocks, routing and storage', () => {
  const sampleImageBlock: PromptImageBlock = {
    type: 'image',
    mimeType: 'image/png',
    data: 'iVBORw0KGgo=',
  }

  const sampleStoredImage: SideChatImage = {
    id: 'img-1',
    name: 'error.png',
    mimeType: 'image/png',
    size: 128,
    thumb: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
    blob: 'a'.repeat(64),
  }

  it('builds multimodal PromptBlock arrays and handles image-only side questions', () => {
    expect(sidePromptBlocks('Explain this')).toEqual([{ type: 'text', text: 'Explain this' }])
    expect(sidePromptBlocks('Explain this', [sampleImageBlock])).toEqual([
      { type: 'text', text: 'Explain this' },
      sampleImageBlock,
    ])
    expect(sidePromptBlocks('', [sampleImageBlock])).toEqual([sampleImageBlock])
    expect(sideTurnText({ question: '', history: [], images: [sampleImageBlock] })).toContain(
      'Side question:\n(See the attached image(s).)',
    )
  })

  it('annotates attached images in sideHistory for follow-up turns', () => {
    const entry = answeredEntry({
      id: 'e1',
      question: '',
      images: [sampleStoredImage],
      steers: [
        {
          id: 'st1',
          question: 'Compare with this one',
          quote: null,
          images: [{ ...sampleStoredImage, id: 'img-2', name: 'after.png', blob: 'b'.repeat(64) }],
          at: 1_500,
        },
      ],
      answer: 'The button alignment shifted by 4px.',
    })

    expect(entryQuestionText(entry)).toBe(
      '[Attached image: error.png]\n\nCompare with this one\n[Attached image: after.png]',
    )
    expect(sideHistory([entry])).toEqual([
      {
        question: entryQuestionText(entry),
        answer: 'The button alignment shifted by 4px.',
      },
    ])
  })

  it('forwards image PromptBlocks through answerFork and answerHidden (collect & answerQuestion)', async () => {
    const collectedPrompts: (string | readonly PromptBlock[])[] = []
    const runtimeCollect = {
      connection: {
        hiddenSessions: true,
        newSession: async () => ({ sessionId: 'hidden-1', config: [] }),
        collect: async (_id: string, prompt: string | readonly PromptBlock[]) => {
          collectedPrompts.push(prompt)
          return ['Looks like a null check issue.']
        },
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async () => [],
      },
    } as unknown as HiddenRuntime

    const forkText = await answerFork(runtimeCollect, {
      open: async () => ({ sessionId: 'fork-1', config: [] }),
      prompt: 'Check the screenshot',
      images: [sampleImageBlock],
      model: null,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(forkText).toBe('Looks like a null check issue.')
    expect(collectedPrompts[0]).toEqual([
      { type: 'text', text: 'Check the screenshot' },
      sampleImageBlock,
    ])

    const hiddenCollectText = await answerHidden(runtimeCollect, {
      dir: '/tmp/reports',
      prompt: 'Check hidden screenshot',
      images: [sampleImageBlock],
      model: null,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(hiddenCollectText).toBe('Looks like a null check issue.')
    expect(collectedPrompts[1]).toEqual([
      { type: 'text', text: 'Check hidden screenshot' },
      sampleImageBlock,
    ])

    const answeredBlocks: (readonly PromptBlock[])[] = []
    const runtimeAnswerQuestion = {
      connection: {
        hiddenSessions: true,
        answerQuestion: async (
          _dir: string,
          blocks: readonly PromptBlock[],
          onText: (delta: string) => void,
        ) => {
          answeredBlocks.push(blocks)
          onText('Streamed image answer.')
          return 'Streamed image answer.'
        },
      },
    } as unknown as HiddenRuntime

    const streamed = await answerHidden(runtimeAnswerQuestion, {
      dir: '/tmp/reports',
      prompt: 'Check streamed screenshot',
      images: [sampleImageBlock],
      model: null,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(streamed).toBe('Streamed image answer.')
    expect(answeredBlocks[0]).toEqual([
      { type: 'text', text: 'Check streamed screenshot' },
      sampleImageBlock,
    ])
  })

  it('parses stored side-chat images safely and collects their blob hashes', () => {
    const parsed = parseSideChat({
      answerAgent: null,
      entries: [
        {
          id: 'e1',
          question: 'See attached',
          quote: null,
          images: [
            sampleStoredImage,
            {
              id: 'bad-mime',
              name: 'x.svg',
              mimeType: 'image/svg+xml',
              size: 10,
              thumb: null,
              blob: 'c'.repeat(64),
            },
            {
              id: 'bad-blob',
              name: 'y.png',
              mimeType: 'image/png',
              size: 10,
              thumb: null,
              blob: 'short',
            },
          ],
          agentId: 'codex',
          route: 'codex',
          status: 'answered',
          answer: 'Got it.',
          steps: [],
          steers: [
            {
              id: 's1',
              question: '',
              quote: null,
              images: [
                { ...sampleStoredImage, id: 'img-2', blob: 'd'.repeat(64), thumb: 'https://bad' },
              ],
              at: 1_200,
            },
          ],
          saw: null,
          error: null,
          askedAt: 1_000,
          answeredAt: 2_000,
        },
        {
          id: 'e2',
          question: 'Legacy entry without images field',
          quote: null,
          agentId: 'codex',
          route: 'codex',
          status: 'answered',
          answer: 'Still loads.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 2_000,
          answeredAt: 3_000,
        },
      ],
    })
    expect(parsed?.entries).toHaveLength(2)
    expect(parsed?.entries[0]?.images).toEqual([sampleStoredImage])
    expect(parsed?.entries[0]?.steers?.[0]?.images).toEqual([
      { ...sampleStoredImage, id: 'img-2', blob: 'd'.repeat(64), thumb: null },
    ])
    expect(parsed?.entries[1]?.images).toBeUndefined()
    expect([...sideChatBlobs(parsed)].sort()).toEqual(['a'.repeat(64), 'd'.repeat(64)])
  })
})

describe('answerFork effort minimization', () => {
  function selectOption(
    id: string,
    category: ConfigOption['category'],
    value: string,
    values: readonly string[],
  ): ConfigOption {
    return {
      id,
      name: id,
      category,
      type: 'select',
      value,
      choices: values.map((choice) => ({ value: choice, name: choice })),
    }
  }

  it('lowers thinking effort on the fork after syncing the model when minimizeEffort is enabled', async () => {
    const setCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const removed: string[] = []
    const runtime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['Run pnpm lint'],
        cancel: async () => {},
        removeHidden: async (id: string) => {
          removed.push(id)
        },
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          if (optionId === 'model') {
            return [
              selectOption('model', 'model', String(value), ['m-a', 'm-b']),
              selectOption('effort', 'thought_level', 'default', ['low', 'high', 'default']),
            ]
          }
          return []
        },
      },
    } as unknown as HiddenRuntime

    // Switches fork model to parent's model first, then lowers thought_level using the refreshed choices.
    const answer = await answerFork(runtime, {
      open: async () => ({
        sessionId: 'fork-suggest',
        config: [
          selectOption('model', 'model', 'm-a', ['m-a', 'm-b']),
          selectOption('effort', 'thought_level', 'high', ['high', 'default']),
        ],
      }),
      prompt: 'Suggest next',
      model: 'm-b',
      minimizeEffort: true,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })

    expect(answer).toBe('Run pnpm lint')
    expect(setCalls).toEqual([
      { sessionId: 'fork-suggest', optionId: 'model', value: 'm-b' },
      { sessionId: 'fork-suggest', optionId: 'effort', value: 'low' },
    ])
    expect(removed).toEqual(['fork-suggest'])
  })

  it('keeps thinking effort untouched on ordinary side-chat forks and falls back gracefully if lowering fails', async () => {
    const setCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const logs: string[] = []
    let failEffort = false
    const runtime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['Check the diff'],
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          if (failEffort && optionId === 'thought_level') throw new Error('unsupported level')
          return []
        },
      },
    } as unknown as HiddenRuntime

    const forkSetup = () => ({
      sessionId: 'fork-1',
      config: [
        selectOption('model', 'model', 'pi/sonnet', ['pi/sonnet']),
        selectOption('thought_level', 'thought_level', 'high', ['off', 'minimal', 'low', 'high']),
      ],
    })

    // Ordinary side-chat fork (minimizeEffort omitted): never alters thought_level.
    await answerFork(runtime, {
      open: async () => forkSetup(),
      prompt: 'Side question',
      model: 'pi/sonnet',
      signal: new AbortController().signal,
      text: () => {},
      log: (msg) => logs.push(msg),
    })
    expect(setCalls).toEqual([])

    // Suggestion fork where adapter refuses setConfigOption: logs and still returns the answer.
    failEffort = true
    const answer = await answerFork(runtime, {
      open: async () => forkSetup(),
      prompt: 'Suggest next',
      model: 'pi/sonnet',
      minimizeEffort: true,
      signal: new AbortController().signal,
      text: () => {},
      log: (msg) => logs.push(msg),
    })
    expect(answer).toBe('Check the diff')
    expect(setCalls).toEqual([{ sessionId: 'fork-1', optionId: 'thought_level', value: 'off' }])
    expect(logs.some((msg) => msg.includes('Could not lower thinking effort'))).toBe(true)
  })
})
