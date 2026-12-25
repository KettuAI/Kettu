import { describe, expect, it } from 'vitest'
import type { ConfigOption, SideChatEntry, SideChatImage, SideChatQueuedItem } from '@shared/thread'
import type { PromptBlock, PromptImageBlock } from './connection'
import type { HiddenRuntime } from './reports'
import {
  NATIVE_SIDE_BOUNDARY,
  SIDE_INSTRUCTIONS,
  SIDE_QUEUE_MAX,
  SideChatQueue,
  SideChatQueueFullError,
  answerFork,
  answerForkWithUsage,
  answerHidden,
  effortOf,
  entryQuestionText,
  fastOf,
  forkPrompt,
  nativeSidePrompt,
  sideHistory,
  sideOverridesDiffer,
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
    expect(nativeSidePrompt('> quoted line\n\nCan we resume this elsewhere?')).toBe(
      `${NATIVE_SIDE_BOUNDARY}\n\nSide question:\n> quoted line\n\nCan we resume this elsewhere?`,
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

  it('propagates collectWithUsage tokens, model, and timings via answerForkWithUsage and degrades cleanly for collect-only adapters', async () => {
    const tokens = {
      total: 1520,
      input: 100,
      output: 20,
      thought: null,
      cacheRead: 1350,
      cacheWrite: 50,
    }
    const usageRuntime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['fallback'],
        collectWithUsage: async () => ({
          texts: ['Run vitest on pi'],
          tokens,
          model: 'anthropic/claude-sonnet-4-5',
          models: [{ model: 'anthropic/claude-sonnet-4-5', tokens }],
          durationMs: 240,
          coldStartMs: 115,
        }),
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async () => [],
      },
    } as unknown as HiddenRuntime

    const withUsage = await answerForkWithUsage(usageRuntime, {
      open: async () => ({
        sessionId: 'fork-usage',
        config: [
          selectOption('model', 'model', 'anthropic/claude-sonnet-4-5', [
            'anthropic/claude-sonnet-4-5',
          ]),
        ],
      }),
      prompt: 'Suggest next',
      model: 'anthropic/claude-sonnet-4-5',
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(withUsage).toMatchObject({
      text: 'Run vitest on pi',
      tokens,
      model: 'anthropic/claude-sonnet-4-5',
      models: [{ model: 'anthropic/claude-sonnet-4-5', tokens }],
      coldStartMs: 115,
      collectDurationMs: 240,
    })
    expect(withUsage.durationMs).toBeGreaterThanOrEqual(0)
    expect(withUsage.forkOpenMs).toBeGreaterThanOrEqual(0)

    const legacyRuntime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['Legacy suggestion'],
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async () => [],
      },
    } as unknown as HiddenRuntime
    const legacy = await answerForkWithUsage(legacyRuntime, {
      open: async () => ({ sessionId: 'fork-legacy', config: [] }),
      prompt: 'Suggest next',
      model: 'custom/model',
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(legacy).toMatchObject({
      text: 'Legacy suggestion',
      tokens: null,
      model: 'custom/model',
      models: [],
      coldStartMs: null,
    })
    expect(legacy.durationMs).toBeGreaterThanOrEqual(0)
  })
})

describe('side-chat model, effort and fast overrides', () => {
  function selectOpt(
    id: string,
    category: ConfigOption['category'],
    value: string,
    values: readonly string[],
    extra?: Partial<ConfigOption>,
  ): ConfigOption {
    return {
      id,
      name: id,
      category,
      type: 'select',
      value,
      choices: values.map((choice) => ({ value: choice, name: choice })),
      ...extra,
    }
  }

  function boolOpt(id: string, value: boolean): ConfigOption {
    return { id, name: id, category: 'model_config', type: 'boolean', value }
  }

  it('detects when overrides differ from active config (respecting shownAs model aliases)', () => {
    const config: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default', shownAs: 'opus' },
          { value: 'opus', name: 'Opus' },
          { value: 'haiku', name: 'Haiku' },
        ],
      },
      selectOpt('effort', 'thought_level', 'high', ['low', 'medium', 'high', 'max']),
      boolOpt('fast', false),
    ]

    expect(effortOf(config)).toBe('high')
    expect(fastOf(config)).toBe(false)
    expect(sideOverridesDiffer(config, undefined)).toBe(false)
    expect(sideOverridesDiffer(config, {})).toBe(false)
    expect(sideOverridesDiffer(config, { model: 'default', effort: 'high', fast: false })).toBe(
      false,
    )
    expect(sideOverridesDiffer(config, { model: 'opus' })).toBe(false)
    expect(sideOverridesDiffer(config, { model: 'haiku' })).toBe(true)
    expect(sideOverridesDiffer(config, { effort: 'low' })).toBe(true)
    expect(sideOverridesDiffer(config, { fast: true })).toBe(true)

    // Multi-tier Codex speed select reports Standard/Fast cleanly and treats ultrafast as differing.
    const multiSpeed: ConfigOption[] = [
      selectOpt('service-tier', 'model_config', 'priority', ['default', 'priority', 'ultrafast']),
    ]
    expect(fastOf(multiSpeed)).toBe(true)
    expect(sideOverridesDiffer(multiSpeed, { fast: true })).toBe(false)
    expect(sideOverridesDiffer(multiSpeed, { fast: false })).toBe(true)
    const ultraSpeed: ConfigOption[] = [
      selectOpt('service-tier', 'model_config', 'ultrafast', ['default', 'priority', 'ultrafast']),
    ]
    expect(fastOf(ultraSpeed)).toBeNull()
    expect(sideOverridesDiffer(ultraSpeed, { fast: true })).toBe(true)
    expect(sideOverridesDiffer(ultraSpeed, { fast: false })).toBe(true)

    // Empty config conservatively treats any explicit override as differing.
    expect(sideOverridesDiffer([], { model: 'opus' })).toBe(true)
    expect(sideOverridesDiffer([], { fast: false })).toBe(true)
  })

  it('applies model, effort (with carried fallback) and boolean/select fast overrides in answerFork', async () => {
    const setCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const runtime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['Forked answer'],
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          if (optionId === 'model' && value === 'gpt-5.4') {
            return [
              selectOpt('model', 'model', 'gpt-5.4', ['gpt-5.3', 'gpt-5.4']),
              selectOpt('reasoning_effort', 'thought_level', 'medium', ['low', 'medium', 'high']),
              selectOpt('service-tier', 'model_config', 'default', [
                'default',
                'priority',
                'ultrafast',
              ]),
            ]
          }
          return []
        },
      },
    } as unknown as HiddenRuntime

    // Requests xhigh (carried down to high on gpt-5.4) and fast: true (mapped to priority on service-tier).
    const multiAnswer = await answerFork(runtime, {
      open: async () => ({
        sessionId: 'fork-multi',
        config: [
          selectOpt('model', 'model', 'gpt-5.3', ['gpt-5.3', 'gpt-5.4']),
          selectOpt('reasoning_effort', 'thought_level', 'medium', ['low', 'medium']),
        ],
      }),
      prompt: 'Explain the diff',
      model: 'gpt-5.4',
      effort: 'xhigh',
      fast: true,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(multiAnswer).toBe('Forked answer')
    expect(setCalls).toEqual([
      { sessionId: 'fork-multi', optionId: 'model', value: 'gpt-5.4' },
      { sessionId: 'fork-multi', optionId: 'reasoning_effort', value: 'high' },
      { sessionId: 'fork-multi', optionId: 'service-tier', value: 'priority' },
    ])

    // Boolean fast-mode toggle (Claude/Codex single-tier) and forcing fast off from on.
    setCalls.length = 0
    await answerFork(runtime, {
      open: async () => ({
        sessionId: 'fork-bool',
        config: [
          selectOpt('model', 'model', 'opus', ['opus', 'sonnet']),
          selectOpt('effort', 'thought_level', 'high', ['low', 'medium', 'high']),
          boolOpt('fast', true),
        ],
      }),
      prompt: 'Quick check',
      model: 'opus',
      effort: 'low',
      fast: false,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(setCalls).toEqual([
      { sessionId: 'fork-bool', optionId: 'effort', value: 'low' },
      { sessionId: 'fork-bool', optionId: 'fast', value: false },
    ])
  })

  it('applies model, effort and fast overrides in answerHidden (both collect and answerQuestion paths)', async () => {
    const setCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const runtimeCollect = {
      connection: {
        hiddenSessions: true,
        newSession: async () => ({
          sessionId: 'hidden-1',
          config: [
            selectOpt('model', 'model', 'gpt-5.3', ['gpt-5.3', 'gpt-5.4']),
            selectOpt('reasoning_effort', 'thought_level', 'medium', ['low', 'medium', 'high']),
            boolOpt('fast-mode', false),
          ],
        }),
        collect: async () => ['Hidden collect answer'],
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          return []
        },
      },
    } as unknown as HiddenRuntime

    const collected = await answerHidden(runtimeCollect, {
      dir: '/tmp/reports',
      prompt: 'Summarize',
      model: 'gpt-5.4',
      effort: 'low',
      fast: true,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(collected).toBe('Hidden collect answer')
    expect(setCalls).toEqual([
      { sessionId: 'hidden-1', optionId: 'model', value: 'gpt-5.4' },
      { sessionId: 'hidden-1', optionId: 'reasoning_effort', value: 'low' },
      { sessionId: 'hidden-1', optionId: 'fast-mode', value: true },
    ])

    const answerCalls: unknown[][] = []
    const runtimeStream = {
      connection: {
        hiddenSessions: true,
        answerQuestion: async (...args: unknown[]) => {
          answerCalls.push(args)
          return 'Streamed override answer'
        },
      },
    } as unknown as HiddenRuntime

    const streamed = await answerHidden(runtimeStream, {
      dir: '/tmp/reports',
      prompt: 'Summarize',
      model: 'haiku',
      effort: 'low',
      fast: false,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(streamed).toBe('Streamed override answer')
    expect(answerCalls[0]?.[4]).toEqual({ model: 'haiku', effort: 'low', fast: false })

    // Without overrides, omits the 5th argument cleanly.
    await answerHidden(runtimeStream, {
      dir: '/tmp/reports',
      prompt: 'Plain',
      model: null,
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(answerCalls[1]).toHaveLength(4)
  })

  it('preserves valid model/effort/fast overrides in stored side-chat entries and drops malformed values', () => {
    const parsed = parseSideChat({
      answerAgent: null,
      entries: [
        {
          id: 'e1',
          question: 'With overrides',
          quote: null,
          agentId: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
          fast: true,
          route: 'codex',
          status: 'answered',
          answer: 'Done.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 1_000,
          answeredAt: 2_000,
        },
        {
          id: 'e2',
          question: 'Malformed overrides',
          quote: null,
          agentId: 'claude-code',
          model: '   ',
          effort: 42,
          fast: 'yes',
          route: 'fork',
          status: 'answered',
          answer: 'Still ok.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 2_000,
          answeredAt: 3_000,
        },
      ],
    })
    expect(parsed?.entries[0]).toMatchObject({ model: 'gpt-5.4', effort: 'high', fast: true })
    expect(parsed?.entries[1]?.model).toBeUndefined()
    expect(parsed?.entries[1]?.effort).toBeUndefined()
    expect(parsed?.entries[1]?.fast).toBeUndefined()
  })

  it('parses answeredModel on stored side-chat entries while staying compatible with legacy entries (#11481)', () => {
    const parsed = parseSideChat({
      answerAgent: null,
      entries: [
        {
          id: 'e-recorded',
          question: 'With answeredModel',
          quote: null,
          agentId: 'codex',
          answeredModel: 'gpt-5',
          route: 'codex',
          status: 'answered',
          answer: 'Recorded.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 1_000,
          answeredAt: 2_000,
        },
        {
          id: 'e-legacy',
          question: 'Legacy without answeredModel',
          quote: null,
          agentId: 'codex',
          route: 'codex',
          status: 'answered',
          answer: 'Legacy.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 2_000,
          answeredAt: 3_000,
        },
        {
          id: 'e-bad',
          question: 'Malformed answeredModel',
          quote: null,
          agentId: 'codex',
          answeredModel: '   ',
          route: 'codex',
          status: 'answered',
          answer: 'Clean.',
          steps: [],
          saw: null,
          error: null,
          askedAt: 3_000,
          answeredAt: 4_000,
        },
      ],
    })
    expect(parsed?.entries[0]?.answeredModel).toBe('gpt-5')
    expect(parsed?.entries[1]?.answeredModel).toBeUndefined()
    expect(parsed?.entries[2]?.answeredModel).toBeUndefined()
  })

  it('resolves modelId aliases in answerFork before carrying effort onto the target model', async () => {
    const setCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const runtime = {
      connection: {
        hiddenSessions: true,
        collect: async () => ['Alias fork answer'],
        cancel: async () => {},
        removeHidden: async () => {},
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          if (optionId === 'model' && value === 'sonnet') {
            return [
              {
                id: 'model',
                name: 'Model',
                category: 'model' as const,
                type: 'select' as const,
                value: 'sonnet',
                choices: [
                  {
                    value: 'default',
                    name: 'Default',
                    shownAs: 'opus',
                    modelId: 'claude-opus-4-7',
                  },
                  { value: 'opus', name: 'Opus 4.7', modelId: 'claude-opus-4-7' },
                  { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
                ],
              },
              selectOpt('effort', 'thought_level', 'high', ['low', 'medium', 'high', 'max']),
            ]
          }
          return []
        },
      },
    } as unknown as HiddenRuntime

    const answer = await answerFork(runtime, {
      open: async () => ({
        sessionId: 'fork-alias',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'default',
            choices: [
              { value: 'default', name: 'Default', shownAs: 'opus', modelId: 'claude-opus-4-7' },
              { value: 'opus', name: 'Opus 4.7', modelId: 'claude-opus-4-7' },
              { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
            ],
          },
          selectOpt('effort', 'thought_level', 'xhigh', ['low', 'medium', 'high', 'xhigh', 'max']),
        ],
      }),
      prompt: 'Check alias model',
      model: 'claude-sonnet-4-6',
      effort: 'low',
      signal: new AbortController().signal,
      text: () => {},
      log: () => {},
    })
    expect(answer).toBe('Alias fork answer')
    expect(setCalls).toEqual([
      { sessionId: 'fork-alias', optionId: 'model', value: 'sonnet' },
      { sessionId: 'fork-alias', optionId: 'effort', value: 'low' },
    ])
  })

  it('aligns SIDE_INSTRUCTIONS with read-only hidden permissions and forbids shell/MCP execution (#5722)', () => {
    expect(SIDE_INSTRUCTIONS).not.toContain('Run a command only')
    expect(SIDE_INSTRUCTIONS).toContain('Do not run shell commands')
    expect(SIDE_INSTRUCTIONS).toContain('MCP')
    expect(SIDE_INSTRUCTIONS).toContain('main conversation')
    const built = forkPrompt({ question: 'Check https://example.com/issue/1', history: [] })
    expect(built).toContain(SIDE_INSTRUCTIONS)
    expect(built).toContain('Check https://example.com/issue/1')
  })
})
