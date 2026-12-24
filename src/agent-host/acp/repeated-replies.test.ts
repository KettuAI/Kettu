// Agents pass on the whole reply that some gateways send again at the end of a stream (#10707,
// #10861). The updates have the shapes CodeBuddy 2.184 to 2.191, whose chunks name their message,
// and Qwen Code 0.28.0, whose chunks do not, sent over such a gateway.

import { agent, methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type SessionView,
} from '@shared/thread'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport } from './connection'

function say(text: string, messageId = 'm1', parent?: string): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
    ...(parent ? { _meta: { 'codebuddy.ai/parentToolCallId': parent } } : {}),
  }
}

/** A chunk that names no message, as Qwen Code's do. */
function part(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function thought(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
}

function tool(toolCallId: string, title = 'Read'): SessionUpdate {
  return { sessionUpdate: 'tool_call', toolCallId, title, kind: 'read', status: 'in_progress' }
}

function view(agentId: AgentId): SessionView {
  return {
    id: 's1',
    agentId,
    projectPath: '/repo',
    acpSessionId: 's1',
    status: 'running',
    title: null,
    config: [],
    commands: [],
    usage: null,
    error: null,
    turnStartedAt: 1,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    queue: [],
    queuePaused: false,
  }
}

/** The replies a turn with these updates leaves in the thread. */
async function replies(
  updates: readonly SessionUpdate[],
  agentId: AgentId = 'codebuddy',
  replaying = false,
): Promise<string[]> {
  const app = agent()
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 's1' }))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      for (const update of updates) {
        await ctx.client.notify(methods.client.session.update, { sessionId: 's1', update })
      }
      return { stopReason: 'end_turn' }
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    name: 'Agent',
    agentId,
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  })
  let thread = threadFromSnapshot({ session: view(agentId), entries: [], seq: 0 })
  const scope = newTurnScope()
  let next = 1
  try {
    await connection.initialize('0.1.104')
    await connection.newSession('/repo')
    connection.register('s1', {
      context: () => ({
        thread,
        replaying,
        cancelling: false,
        scope,
        now: 1,
        nextId: () => `e:${next++}`,
        sessionIdFor: () => null,
      }),
      apply: (out) => {
        thread = applyPatches(thread, out.patches)
      },
      requestPermission: async () => 'cancelled',
      send: () => {},
      startMode: () => null,
    })
    await connection.prompt('s1', [{ type: 'text', text: 'go' }])
  } finally {
    connection.close()
  }
  return threadEntries(thread).flatMap((entry) => (entry.kind === 'agent' ? [entry.markdown] : []))
}

describe('a CodeBuddy reply sent whole again', () => {
  it('is shown once when it came in several chunks', async () => {
    expect(await replies([say('Hello '), say('there.'), say('Hello there.')])).toEqual([
      'Hello there.',
    ])
  })

  it('is shown once when it came in one long chunk', async () => {
    const text = 'I will read the file and then change it.'
    expect(await replies([say(text), say(text)])).toEqual([text])
  })

  it('is shown once when the whole comes twice more, as from Muse Code', async () => {
    const text = 'Hello from the gateway today.'
    const updates = [say('Hello from '), say('the gateway today.'), say(text), say(text)]
    expect(await replies(updates, 'muse')).toEqual([text])
  })

  it('is shown once when the repeat comes after a tool call', async () => {
    expect(
      await replies([
        say('Let me '),
        say('look first.'),
        tool('c1'),
        say('Let me look first.'),
        say('Found ', 'm2'),
        say('it.', 'm2'),
        say('Found it.', 'm2'),
      ]),
    ).toEqual(['Let me look first.', 'Found it.'])
  })

  it('is shown once in a subagent', async () => {
    const updates = [
      say('Asking.'),
      tool('c1', 'Agent'),
      say('Sub ', 'm2', 'c1'),
      say('answer.', 'm2', 'c1'),
    ]
    const once = await replies(updates)
    expect(once).toContain('Sub answer.')
    expect(await replies([...updates, say('Sub answer.', 'm2', 'c1')])).toEqual(once)
  })

  it('is shown once when only blank text follows the repeat', async () => {
    expect(await replies([say('Hello '), say('there.'), say('Hello there.'), say('\n')])).toEqual([
      'Hello there.',
    ])
  })
})

describe('a CodeBuddy reply that starts with blank text', () => {
  it('is shown once when the repeat has that text too', async () => {
    expect(await replies([say('\n'), say('OK'), say('\nOK')])).toEqual(['OK'])
    expect(await replies([say('\n'), say('OK'), say('OK')])).toEqual(['OKOK'])
  })
})

describe('text a CodeBuddy reply repeats itself', () => {
  it('keeps short sentences said twice', async () => {
    expect(await replies([say('好的'), say('好的')])).toEqual(['好的好的'])
    expect(await replies([say('哈'), say('哈'), say('哈哈')])).toEqual(['哈哈哈哈'])
  })

  it('keeps a repeat the reply goes on after, in order', async () => {
    const line = 'All work and no play.\n'
    expect(await replies([say(line), say(line), say('The end.')])).toEqual([
      `${line}${line}The end.`,
    ])
  })

  it('keeps a repeated part and an equal reply of another message', async () => {
    expect(await replies([say('Well, '), say('yes. '), say('yes. ')])).toEqual(['Well, yes. yes. '])
    expect(
      await replies([
        say('Nothing to change here.'),
        tool('c1'),
        say('Nothing to change here.', 'm2'),
      ]),
    ).toEqual(['Nothing to change here.', 'Nothing to change here.'])
  })

  it('keeps what a loaded session holds', async () => {
    const updates = [say('Hello '), say('there.'), say('Hello there.')]
    expect(await replies(updates, 'codebuddy', true)).toEqual(['Hello there.Hello there.'])
  })
})

describe('a reply of any other agent', () => {
  it('is shown once when its chunks name their message', async () => {
    for (const agentId of ['gemini', 'goose', 'copilot'] as const) {
      expect(await replies([say('Hello '), say('there.'), say('Hello there.')], agentId)).toEqual([
        'Hello there.',
      ])
    }
  })

  it('is shown once when its chunks name none', async () => {
    const usage = { ...part(''), _meta: { usage: { totalTokens: 15 } } } as SessionUpdate
    expect(
      await replies(
        [part(''), part('Hello '), part('there.'), part('Hello there.'), usage, part('\n')],
        'qwen',
      ),
    ).toEqual(['Hello there.'])
    const text = 'I will read the file and then change it.'
    expect(await replies([part(text), part(text)], 'qwen')).toEqual([text])
  })

  it('is shown once on each side of a tool call', async () => {
    expect(
      await replies(
        [
          thought('Hm.'),
          part('Let me '),
          part('look first.'),
          part('Let me look first.'),
          tool('c1'),
          part('Found '),
          part('it.'),
          part('Found it.'),
        ],
        'qwen',
      ),
    ).toEqual(['Let me look first.', 'Found it.'])
  })

  it('keeps an equal reply after a tool call', async () => {
    const text = 'Nothing to change here.'
    expect(await replies([part(text), tool('c1'), part(text)], 'qwen')).toEqual([text, text])
  })

  it('keeps what the reply really repeats', async () => {
    const line = 'All work and no play.\n'
    expect(await replies([part(line), part(line), part('The end.')], 'qwen')).toEqual([
      `${line}${line}The end.`,
    ])
    expect(await replies([part('好的'), part('好的')], 'qwen')).toEqual(['好的好的'])
    expect(await replies([part('Well, '), part('yes. '), part('yes. ')], 'qwen')).toEqual([
      'Well, yes. yes. ',
    ])
  })
})
