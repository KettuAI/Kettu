// CodeBuddy passes on the whole reply that some gateways send again at the end of a stream (#10707).
// The updates have the shape CodeBuddy 2.184 to 2.191 sent over such a gateway.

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
        replaying: false,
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

  it('leaves the chunks of other agents alone', async () => {
    expect(await replies([say('Hello '), say('there.'), say('Hello there.')], 'gemini')).toEqual([
      'Hello there.Hello there.',
    ])
  })
})
