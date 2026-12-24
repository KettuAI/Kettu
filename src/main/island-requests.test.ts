import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { PendingRequest, PendingTool } from '@shared/pending-requests'
import type { PendingPermission, ToolEntry } from '@shared/thread'
import { COALESCE_MS, IslandBridge, type HelperProcess } from './island/bridge'
import {
  ISLAND_PROTOCOL,
  WHOLE_TEXT_FEATURE,
  type IslandRequest,
  type IslandToMain,
  type MainToIsland,
} from './island/protocol'
import { buildView, mayStillAnswer, type HostState } from './island/view'

afterEach(() => vi.useRealTimers())

const NOW = 1_800_000_000_000
const FOLDER = '/work/app'

const permission: PendingPermission = {
  requestId: 'r1',
  options: [
    { id: 'once', name: 'Allow', kind: 'allow_once' },
    { id: 'always', name: 'Always allow', kind: 'allow_always' },
    { id: 'no', name: 'Deny', kind: 'reject_once' },
  ],
}

const session: SessionSummary = {
  id: 's1',
  agentId: 'codex',
  projectPath: FOLDER,
  scratch: false,
  title: 'Tidy',
  status: 'awaiting_permission',
  attention: 'permission',
  permissionCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
  parentId: null,
  origin: 'user',
  routine: null,
  description: null,
  missing: false,
  branch: 'dev',
  pr: null,
  cache: null,
  model: null,
  pinnedAt: null,
  archivedAt: null,
  acpSessionId: null,
  turnStartedAt: null,
  plan: null,
  activity: null,
  phase: null,
}

function pending(tool: Partial<PendingTool>): PendingRequest {
  return {
    kind: 'tool',
    entryId: 'e1',
    tool: { toolKind: 'execute', title: 'Clean up old files', locations: [], ...tool },
    permission,
  }
}

function build(request: PendingRequest, wholeText = false) {
  const host: HostState = {
    key: 'local',
    host: null,
    sessions: new Map([[session.id, session]]),
    agents: new Map(),
    options: new Map(),
    requests: new Map([[session.id, { requests: [request], askedAt: { e1: NOW } }]]),
    tasks: new Map(),
    botNames: new Map(),
  }
  const { view, requests } = buildView([host], NOW, null, 'used', [], wholeText)
  const card = view.requests[0]!
  return { card, sent: requests.get(card.key)!, line: view.rows[0]!.line }
}

/** The card's title, lines and answers, which are also all that main would pass on. */
function card(tool: Partial<PendingTool>) {
  const built = build(pending(tool))
  expect([...built.sent.answers.keys()].sort()).toEqual(built.card.options.map((o) => o.id).sort())
  return {
    title: built.card.title,
    lines: built.card.lines,
    answers: built.card.options.map((option) => option.style),
  }
}

/** A bridge with a helper that said `features` when it was ready, and one request that waits. */
async function running(tool: Partial<PendingTool>, features?: unknown) {
  vi.useFakeTimers()
  let listen: (chunk: Uint8Array) => void = () => {}
  const sent: MainToIsland[] = []
  const helper: HelperProcess = {
    write: (line) => void sent.push(JSON.parse(line) as MainToIsland),
    unread: () => 0,
    onStdout: (listener) => void (listen = listener),
    onStderr: () => {},
    onExit: () => {},
    kill: () => {},
  }
  const emit = (message: IslandToMain | Record<string, unknown>) =>
    listen(new TextEncoder().encode(`${JSON.stringify(message)}\n`))
  const entry = {
    kind: 'tool',
    id: 'e1',
    status: 'pending',
    content: [],
    toolKind: 'execute',
    title: 'Clean up old files',
    locations: [],
    ...tool,
    permission,
    permissionResult: null,
  }
  const responded = vi.fn()
  const bridge = new IslandBridge({
    enabled: () => true,
    allowed: () => true,
    windowFocused: () => false,
    colorMode: () => 'dark',
    version: '0.1.105',
    locale: () => 'en',
    strings: () => ({}),
    spawn: async () => helper,
    connectLocal: () => ({ request: async () => [] as never, close: () => {} }),
    callRemote: async (_hostId, method, params) => {
      if (method === 'sessions.list') return [session]
      if (method === 'bots.list') return { bots: [] }
      if (method === 'sessions.requests') return { entries: [entry], askedAt: { e1: NOW } }
      if (method === 'permissions.respond') responded(params)
      return []
    },
    openRemotes: () => ['mac'],
    open: () => {},
    updateStatus: () => null,
    noticeAction: () => {},
    status: () => {},
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => NOW,
  })
  bridge.remoteHosts([{ id: 'mac', name: 'Mac', platform: 'darwin' }])
  bridge.firstWindowShown()
  await vi.advanceTimersByTimeAsync(0)
  emit({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '1.0.0', features })
  emit({ type: 'expanded' })
  await vi.advanceTimersByTimeAsync(COALESCE_MS * 4)
  const key = 'mac/s1#e1'
  return {
    responded,
    quit: () => bridge.quit(),
    /** The request as the helper was last sent it. */
    card: () =>
      sent
        .flatMap((m) => (m.type === 'view' || m.type === 'change' ? m.requests : []))
        .findLast((request) => request.key === key)!,
    /** What came of answering it. */
    answer: async (option: string, seen?: string) => {
      emit({ type: 'answer', id: option, request: key, option, seen })
      await vi.advanceTimersByTimeAsync(0)
      return (sent.at(-1) as MainToIsland & { type: 'answered' }).result
    },
  }
}

const ALL = ['deny', 'allow_once', 'allow_always']
const run = (rawInput: string) => card({ rawInput })

describe('a request on the island', () => {
  it('keeps its answers where the card shows the whole command', () => {
    expect(run('pnpm test')).toEqual({ title: 'Wants to run', lines: ['pnpm test'], answers: ALL })
    expect(run('cd app\n\nrm -r out\n  ls  -l').lines).toEqual(['cd app', 'rm -r out', '  ls  -l'])
    // Three rows of 48 characters each are what the card is sure to draw.
    expect(run('a\nb\nc').answers).toEqual(ALL)
    expect(run('x'.repeat(48)).answers).toEqual(ALL)
    expect(run('\u4e2d'.repeat(29).concat('\nb\nc')).answers).toEqual(ALL)
  })

  it.each([undefined, '', '{}'])('never shows the title as the command, with input %j', (input) => {
    expect(card(input === undefined ? {} : { rawInput: input })).toEqual({
      title: 'Wants to run \u00b7 the agent did not say what',
      lines: ['The agent says: Clean up old files'],
      answers: ['deny'],
    })
    expect(build(pending({})).line).toBe('Run a command')
    expect(build(pending({})).card.code).toBe(false)
  })

  it.each([
    ['four lines, one more than it draws', 'a\nb\nc\nd'],
    ['seven lines', 'a\nb\nc\nd\ne\nf\ng'],
    ['one very long line', 'x'.repeat(400)],
    ['three lines of which one wraps', `a\nb\n${'x'.repeat(60)}`],
    ['words that leave rows half empty', Array(4).fill('x'.repeat(30)).join(' ')],
    ['wide characters', '\u4e2d'.repeat(120)],
    ['a character of unknown width', 'echo \ufdfd'],
  ])('says that not all shows and only denies: %s', (_, command) => {
    const { title, answers } = run(command)
    expect(title).toBe('Wants to run \u00b7 not all of it shows here')
    expect(answers).toEqual(['deny'])
  })

  it('says that a command holds characters that do not show, and only denies', () => {
    for (const command of ['ls \u202e/tmp', 'ls\nrm\u200b a', `ls${' '.repeat(20)}-R`]) {
      expect(run(command)).toMatchObject({
        title: 'Wants to run \u00b7 holds characters that do not show',
        answers: ['deny'],
      })
    }
  })

  it('follows the same rule for the files a request changes', () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ path: `${FOLDER}/src/${i}.ts` }))
    expect(card({ toolKind: 'edit', locations: files(4) })).toEqual({
      title: 'Wants to edit',
      lines: ['src/0.ts', 'src/1.ts', 'src/2.ts', 'src/3.ts'],
      answers: ALL,
    })
    expect(card({ toolKind: 'edit', locations: files(5) }).answers).toEqual(['deny'])
    expect(card({ toolKind: 'delete' })).toMatchObject({
      lines: ['The agent says: Clean up old files'],
      answers: ['deny'],
    })
    const content: ToolEntry['content'] = [
      { type: 'diff', path: `${FOLDER}/b.ts`, oldText: null, newText: 'b' },
    ]
    expect(card({ toolKind: 'edit', locations: files(1), content }).lines).toEqual([
      'src/0.ts',
      'b.ts',
    ])
  })

  it('judges the command an MCP tool runs, and leaves one without a command as it is', () => {
    const title = 'mcp__shell__run'
    expect(card({ title, toolKind: 'other' })).toMatchObject({ lines: [], answers: ALL })
    expect(card({ title, toolKind: 'other', rawInput: 'ls' }).answers).toEqual(ALL)
    expect(card({ title, toolKind: 'other', rawInput: 'a\nb\nc\nd' }).answers).toEqual(['deny'])
  })

  it('refuses to allow a request that is not the one it drew', () => {
    const { card: drawn, sent } = build(pending({ rawInput: 'ls' }))
    const id = (style: string) => drawn.options.find((option) => option.style === style)!.id
    const may = (style: string, tool: Partial<PendingTool>) =>
      mayStillAnswer(sent, id(style), pending(tool))
    expect(may('allow_once', { rawInput: 'ls' })).toBe(true)
    for (const style of ['allow_once', 'allow_always']) {
      expect(may(style, { rawInput: 'rm -r out' })).toBe(false)
      expect(may(style, { rawInput: 'ls\n\u200b' })).toBe(false)
      expect(may(style, {})).toBe(false)
    }
    expect(may('deny', {})).toBe(true)
  })

  it('passes on a denial but no allowing the card did not offer', async () => {
    const island = await running({})
    expect(island.card().options.map((option) => option.style)).toEqual(['deny'])
    for (const option of ['p1', 'p2']) expect(await island.answer(option)).toBe('failed')
    expect(island.responded).not.toHaveBeenCalled()
    expect(await island.answer('p0')).toBe('answered')
    expect(island.responded).toHaveBeenCalledWith({
      sessionId: 's1',
      requestId: 'r1',
      optionId: 'no',
    })
    island.quit()
  })
})

const LONG = Array.from({ length: 40 }, (_, i) => `echo ${i} ${'x'.repeat(400)}`).join('\n')

describe('a request for a helper that draws whole texts', () => {
  const whole = (tool: Partial<PendingTool>) => build(pending(tool), true)
  const styles = (request: IslandRequest) => request.options.map((option) => option.style)

  it('gets all of the text, uncut, with its answers', () => {
    const { card: drawn } = whole({ rawInput: LONG })
    expect(drawn.lines.join('\n')).toBe(LONG)
    expect(drawn).toMatchObject({ title: 'Wants to run', code: true, whole: expect.any(String) })
    expect(styles(drawn)).toEqual(ALL)
    expect(whole({ rawInput: '\n  a\n\n b \n' }).card.lines).toEqual(['  a', '', ' b'])

    const files = Array.from({ length: 30 }, (_, i) => ({ path: `${FOLDER}/src/${i}.ts` }))
    const edit = whole({ toolKind: 'edit', locations: files }).card
    expect(edit.lines).toHaveLength(30)
    expect(styles(edit)).toEqual(ALL)
  })

  it.each([
    ['the agent did not say what', undefined],
    ['holds characters that do not show', 'ls \u202e/tmp'],
    ['not all of it shows here', 'x'.repeat(20_001)],
  ])('is still only denied, and says why: %s', (reason, rawInput) => {
    const { card: drawn } = whole(rawInput === undefined ? {} : { rawInput })
    expect(drawn.title).toBe(`Wants to run \u00b7 ${reason}`)
    expect(drawn.whole).toBeUndefined()
    expect(styles(drawn)).toEqual(['deny'])
  })

  it('is allowed only with word that this very text was seen', () => {
    const { card: drawn, sent } = whole({ rawInput: LONG })
    const may = (option: string, seen?: string, rawInput = LONG) =>
      mayStillAnswer(sent, option, pending({ rawInput }), seen)
    expect(may('p1', drawn.whole)).toBe(true)
    expect(may('p1')).toBe(false)
    expect(may('p1', whole({ rawInput: `${LONG}\nrm a` }).card.whole)).toBe(false)
    expect(may('p1', drawn.whole, `${LONG}\nrm a`)).toBe(false)
    expect(may('p0')).toBe(true)
  })
})

// A new Kettu with an old and a new helper; the helper's own tests have it with an old and a new
// Kettu.
describe('what a helper says it can do', () => {
  it.each([
    { features: undefined },
    { features: [] },
    { features: ['other'] },
    { features: 'wholeText' },
    { features: { wholeText: true } },
    { features: [WHOLE_TEXT_FEATURE, 1] },
  ])('sends one that says $features what 0.1.104 sent, with no allowing', async ({ features }) => {
    const island = await running({ rawInput: LONG }, features)
    const drawn = island.card()
    expect(drawn).not.toHaveProperty('whole')
    expect(drawn.title).toBe('Wants to run \u00b7 not all of it shows here')
    expect(drawn.lines).toHaveLength(6)
    expect(drawn.options.map((option) => option.style)).toEqual(['deny'])
    for (const option of ['p1', 'p2']) {
      expect(await island.answer(option, 'x')).toBe('failed')
    }
    expect(island.responded).not.toHaveBeenCalled()
    island.quit()
  })

  it('lets one that draws whole texts allow what it showed all of', async () => {
    const island = await running({ rawInput: LONG }, ['later', WHOLE_TEXT_FEATURE])
    const { whole, options } = island.card()
    const once = options.find((option) => option.style === 'allow_once')!.id
    expect(await island.answer(once)).toBe('failed')
    expect(await island.answer(once, 'x')).toBe('failed')
    expect(island.responded).not.toHaveBeenCalled()
    expect(await island.answer(once, whole)).toBe('answered')
    expect(island.responded).toHaveBeenCalledWith(expect.objectContaining({ optionId: 'once' }))
    island.quit()
  })
})
