import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import type { Bot } from '@shared/bots'
import type { Attachment, ThreadEntry, UserContent } from '@shared/thread'
import { threadTurns } from '../carried-context'
import { botExportZip } from './export'

const file = (name: string): UserContent => ({
  type: 'ref',
  ref: {
    kind: 'attachment',
    attachment: { id: name, type: 'file', name, uri: null } as Attachment,
  },
})

async function exportedChat(entries: ThreadEntry[]): Promise<string> {
  const bytes = await botExportZip({
    bot: { name: 'Helper', handle: 'helper' } as Bot,
    roleMarkdown: '',
    avatar: null,
    chats: [
      {
        title: 'Chat',
        createdAt: 0,
        turns: threadTurns(entries, 'codex', () => 'Codex', undefined, undefined, true),
      },
    ],
    memory: [],
    space: [],
    agentName: () => 'Codex',
  })
  const zip = await JSZip.loadAsync(bytes)
  return zip.file('chats/01 Chat.md')!.async('string')
}

describe("a Bot's exported chat", () => {
  it('closes what a message or a cut tool result left open', async () => {
    const chat = await exportedChat([
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: '~~~\nopen' }] },
      {
        kind: 'tool',
        id: 't:1',
        title: 'ls',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'markdown', markdown: `\`\`\`console\n${'x'.repeat(900)}\n\`\`\`` }],
        locations: [],
        permission: null,
        permissionResult: null,
      },
      { kind: 'agent', id: 'a:1', markdown: 'Done', attachments: [], streaming: false },
    ])
    expect(chat).toContain('~~~\nopen\n~~~\n\n## Codex')
    expect(chat).toMatch(/x\.\.\.\n```\n\nDone\n/)
  })

  it('keeps the first line of a message and of a reply indented', async () => {
    const chat = await exportedChat([
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: '\n    a\n    b\n\n' }] },
      { kind: 'agent', id: 'a:1', markdown: '\tc\n\td\n', attachments: [], streaming: false },
    ])
    expect(chat).toContain('\n\n    a\n    b\n\n## Codex\n\n\tc\n\td\n')
  })

  it('writes attachment names as they are and numbers the ones that are the same', async () => {
    const chat = await exportedChat([
      {
        kind: 'user',
        id: 'u:1',
        content: [{ type: 'text', text: 'See' }, ...['a  b.md', 'x`.md', 'x`.md'].map(file)],
      },
    ])
    expect(chat).toContain(
      'See\n\n[attached `a  b.md`], [attached ``x`.md``], [attached ``x`.md``] (2)\n',
    )
  })
})
