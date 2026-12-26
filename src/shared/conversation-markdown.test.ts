import { createRequire } from 'node:module'
import { defaultRemarkPlugins } from 'streamdown'
import { describe, expect, it } from 'vitest'
import {
  conversationMarkdown,
  exportItems,
  sideChatExportItems,
  type ExportContext,
  type SideChatExportContext,
} from '../renderer/src/features/session/conversation-markdown'
import type { Attachment, SideChatEntry, ThreadEntry, UserContent } from './thread'

interface Node {
  type: string
  value?: string
  children?: Node[]
}

interface Processor {
  use(plugin: unknown, ...args: unknown[]): Processor
  parse(input: string): Node
}

// The parser the thread renders replies with.
const requireFromStreamdown = createRequire(import.meta.resolve('streamdown'))
const { unified } = requireFromStreamdown('unified') as { unified(): Processor }
const remarkParse = requireFromStreamdown('remark-parse') as { default: unknown }
const gfm = defaultRemarkPlugins.gfm
const parser = unified()
  .use(remarkParse.default)
  .use(Array.isArray(gfm) ? gfm[0] : gfm)

const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join('')

function all(node: Node, type: string): Node[] {
  return [
    ...(node.type === type ? [node] : []),
    ...(node.children ?? []).flatMap((child) => all(child, type)),
  ]
}

const context: ExportContext = {
  toolLabel: (entry) => ({ verb: 'Ran', target: entry.title, kind: 'command' }),
  sessionTitle: () => 'Helper',
  words: {
    you: 'You',
    kettu: 'Kettu',
    from: (title) => `From ${title}`,
    fromParent: 'From the parent',
    attachments: 'Attachments',
    image: (number) => `Image ${number}`,
    audio: 'Audio',
    video: 'Video',
    subagent: 'Subagent',
    startedSession: (title) => `Started ${title}`,
    emptyReply: 'The agent returned nothing.',
    failed: 'failed',
    cancelled: 'cancelled',
    separator: ': ',
  },
}

let ids = 0
const user = (...content: UserContent[]): ThreadEntry => ({
  kind: 'user',
  id: `u:${++ids}`,
  content,
})
const text = (value: string): UserContent => ({ type: 'text', text: value })
const file = (name: string): UserContent => ({
  type: 'ref',
  ref: { kind: 'attachment', attachment: { id: name, type: 'file', name } as Attachment },
})
const agent = (markdown: string): ThreadEntry => ({
  kind: 'agent',
  id: `a:${++ids}`,
  markdown,
  attachments: [],
  streaming: false,
})
const tool = (title: string): ThreadEntry => ({
  kind: 'tool',
  id: `t:${++ids}`,
  title,
  toolKind: 'execute',
  status: 'completed',
  content: [],
  locations: [],
  permission: null,
  permissionResult: null,
})

function exported(...entries: ThreadEntry[]): string {
  return conversationMarkdown(
    { title: 'Demo', facts: ['Agent: Fake'], agent: 'Agent' },
    exportItems(entries, context),
  )
}

/** The blocks under each message's heading, as the parser reads the file back. */
function sections(markdown: string): { heading: string; blocks: Node[] }[] {
  const out: { heading: string; blocks: Node[] }[] = []
  for (const node of parser.parse(markdown).children ?? []) {
    if (node.type === 'heading') out.push({ heading: textOf(node), blocks: [] })
    else out.at(-1)?.blocks.push(node)
  }
  return out.slice(1)
}

const headings = (markdown: string) => sections(markdown).map((section) => section.heading)

describe('an exported conversation', () => {
  it('says where the agent returned nothing', () => {
    const end = (id: string): ThreadEntry => ({
      kind: 'turn_end',
      id,
      stopReason: 'end_turn',
      durationMs: 1,
    })
    const ask = user(text('Why?'))
    const markdown = exported(
      ask,
      agent('\n'),
      end('e:1'),
      user(text('Well?')),
      agent('A.'),
      end('e:2'),
    )
    expect(markdown).toContain(
      '## You\n\nWhy?\n\n## Agent\n\nThe agent returned nothing.\n\n## You',
    )
    expect(markdown.match(/returned nothing/g)).toHaveLength(1)
  })

  it.each([
    ['backticks', '```ts\nconst a = 1', '```', 'const a = 1'],
    ['tildes', '~~~\nconst a = 1', '~~~', 'const a = 1'],
    ['a longer fence', '`````md\n```\nconst a = 1\n```', '`````', '```\nconst a = 1\n```'],
    ['a run too short to close it', '````\na\n```', '````', 'a\n```'],
    ['the other mark inside', '~~~\n```\na', '~~~', '```\na'],
    ['an indented fence', '  ```\n  a', '```', 'a'],
    ['a fence in a quote', '> ```\n> a', '> ```', 'a'],
    ['a fence in a list', '- item\n\n  ```\n  a', '  ```', 'a'],
    ['a fence in a quoted list', '> 1. ~~~\n>    a', '>    ~~~', 'a'],
    ['Windows line endings', '```\r\na', '```', 'a'],
  ])('closes %s left open at the end of its message', (_name, open, close, value) => {
    for (const first of [user(text(open)), agent(open)]) {
      const markdown = exported(first, user(text('Next question')), agent('Next answer'))
      expect(headings(markdown).slice(1)).toEqual(['You', 'Agent'])
      expect(markdown).toContain(`${open}\n${close}\n\n## You`)
      const read = sections(markdown)
      expect(all({ type: 'root', children: read[0]!.blocks }, 'code').map(textOf)).toEqual([value])
      expect(read[1]!.blocks.map(textOf)).toEqual(['Next question'])
      expect(read[2]!.blocks.map(textOf)).toEqual(['Next answer'])
    }
  })

  it.each([
    '```\na\n```',
    '~~~\na\n~~~~',
    '> ```\n> a\n\nafter',
    '- ```\n  a\n\nafter',
    '    ```\n    a',
    'say ``` in a line',
    '``` not `a` fence',
    '<div>\n```\n</div>',
    'a paragraph\n    ```',
  ])('adds nothing to %j', (written) => {
    expect(exported(user(text(written)), agent('Next'))).toContain(
      `## You\n\n${written}\n\n## Agent`,
    )
  })

  it.each([
    ['a comment', '<!-- a note'],
    ['a script', '<script>\nlet a'],
    ['a pre', '<pre>\na'],
    ['a processing instruction', '<?php\necho 1'],
    ['a CDATA section', '<![CDATA[\na'],
  ])('closes %s left open at the end of its message', (_name, open) => {
    expect(headings(exported(user(text(open)), agent('Next')))).toEqual(['You', 'Agent'])
  })

  it('keeps attachments and steps out of an open code block', () => {
    const markdown = exported(user(text('```\na'), file('b.md')), agent('```\nc'), tool('ls'))
    const [you, reply] = sections(markdown)
    expect(you!.blocks.map((node) => node.type)).toEqual(['code', 'paragraph'])
    expect(reply!.blocks.map((node) => node.type)).toEqual(['code', 'list'])
  })

  it.each(['    const a = 1\n    const b = 2', '\tconst a = 1\n\tconst b = 2'])(
    'keeps the first line of %j indented',
    (code) => {
      const markdown = exported(
        user(text(`\n  \n${code}\n\n`)),
        tool('ls'),
        agent(`\n${code}\n \n`),
      )
      const [you, reply] = sections(markdown)
      const value = 'const a = 1\nconst b = 2'
      expect(you!.blocks.map((node) => [node.type, textOf(node)])).toEqual([['code', value]])
      // Not read as part of the step before it.
      expect(reply!.blocks[0]!.type).toBe('list')
      expect(reply!.blocks.at(-1)).toMatchObject({ type: 'code', value })
      expect(markdown).toContain(`## You\n\n${code}\n\n## Agent`)
    },
  )

  it('writes attachment names as they are and numbers the ones that are the same', () => {
    const names = ['a b.md', 'a  b.md', ' a   b.md ', 'x.md', 'x.md', 'x.md']
    const markdown = exported(user(...names.map(file)), agent('Next'))
    const [you] = sections(markdown)
    expect(all(you!.blocks[0]!, 'inlineCode').map(textOf)).toEqual(names)
    expect(textOf(you!.blocks[0]!)).toMatch(/x\.md, x\.md \(2\), x\.md \(3\)$/)
  })

  it('keeps special characters in attachment names to their own line', () => {
    const long = `${'n'.repeat(240)}.md`
    const names = ['`a`.md', 'a``b`.md', '*a*_[b](c)<!--.md', long]
    const markdown = exported(user(...names.map(file), file('a\n\n# b\r\n```.md')), agent('Next'))
    expect(headings(markdown)).toEqual(['You', 'Agent'])
    const [you] = sections(markdown)
    expect(you!.blocks).toHaveLength(1)
    expect(all(you!.blocks[0]!, 'inlineCode').map(textOf)).toEqual([...names, 'a  # b ```.md'])
  })
})

describe('an exported side chat', () => {
  const sideContext: SideChatExportContext = {
    agentName: (id) => (id === 'codex' ? 'Codex' : 'Claude Code'),
    stepLabel: (step) => `${step.kind}: ${step.title}`,
    words: {
      you: 'You',
      attachments: 'Attachments',
      image: (number) => `Image ${number}`,
      emptyReply: 'The agent returned nothing.',
      failed: 'failed',
      stopped: 'Stopped',
      answering: 'Answering…',
    },
  }

  const sideEntry = (overrides: Partial<SideChatEntry> = {}): SideChatEntry => ({
    id: `side:${++ids}`,
    question: 'Why does refresh run first?',
    quote: null,
    agentId: 'claude-code',
    route: 'claude',
    status: 'answered',
    answer: 'So expired access tokens can be refreshed before validation rejects them.',
    steps: [],
    saw: null,
    error: null,
    askedAt: 1_770_000_000_000,
    answeredAt: 1_770_000_001_000,
    ...overrides,
  })

  it('writes provenance header, quotes, images, steps, steers, and per-entry answering agents', () => {
    const entries: SideChatEntry[] = [
      sideEntry({
        quote: '```ts\nconst token = refresh()',
        question: 'Does this leak stale tokens?',
        images: [
          {
            id: 'img-1',
            name: 'trace.png',
            mimeType: 'image/png',
            size: 1200,
            thumb: null,
            blob: 'a'.repeat(64),
          },
          {
            id: 'img-2',
            name: 'trace.png',
            mimeType: 'image/png',
            size: 1200,
            thumb: null,
            blob: 'b'.repeat(64),
          },
        ],
        steers: [
          {
            id: 'steer-1',
            question: 'Focus on token rotation.',
            quote: null,
            at: 1_770_000_000_500,
          },
        ],
        steps: [{ kind: 'read', title: 'src/auth.ts' }],
        answer: 'No, rotation invalidates the previous token immediately.',
      }),
      sideEntry({
        agentId: 'codex',
        question: 'Can we add a regression test?',
        answer: 'Yes, test refresh before validate with an expired access token.',
      }),
    ]

    const markdown = conversationMarkdown(
      {
        title: 'Side chat — Refactor auth middleware',
        facts: ['Side chat from: Refactor auth middleware', 'Agent: Claude Code, Codex'],
        agent: 'Claude Code',
      },
      sideChatExportItems(entries, sideContext),
    )

    expect(markdown).toMatch(/^# Side chat — Refactor auth middleware\n/)
    expect(markdown).toContain('- Side chat from: Refactor auth middleware')
    expect(headings(markdown)).toEqual(['You', 'You', 'Claude Code', 'You', 'Codex'])
    expect(markdown).toContain('> ```ts\n> const token = refresh()\n> ```')
    expect(markdown).toContain('Attachments: `trace.png`, `trace.png` (2)')
    expect(markdown).toContain('- read: src/auth.ts')
    expect(markdown).toContain('Focus on token rotation.')
  })

  it('exports ended side chats across answered, stopped, and failed entries', () => {
    const entries: SideChatEntry[] = [
      sideEntry({ status: 'answered', answer: '   ' }),
      sideEntry({
        question: 'Summarize the migration risks.',
        status: 'stopped',
        answer: 'First risk: lock contention on the sessions table.',
        answeredAt: null,
      }),
      sideEntry({
        question: 'Check staging latency.',
        status: 'stopped',
        answer: '',
        answeredAt: null,
      }),
      sideEntry({
        question: 'Inspect production metrics.',
        status: 'failed',
        answer: '',
        error: 'Rate limit exceeded',
        answeredAt: null,
      }),
    ]

    const markdown = conversationMarkdown(
      {
        title: 'Side chat — Database migration',
        facts: ['Side chat from: Database migration'],
        agent: 'Claude Code',
      },
      sideChatExportItems(entries, sideContext),
    )

    expect(markdown).toContain('The agent returned nothing.')
    expect(markdown).toContain('First risk: lock contention on the sessions table.')
    expect(markdown).toContain('(Stopped)')
    expect(markdown).toContain('failed: Rate limit exceeded')
  })
})
