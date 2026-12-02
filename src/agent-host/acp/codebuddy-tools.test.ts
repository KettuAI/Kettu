// Tests for CodeBuddy Code 2.188+ ACP tool call normalization (issue #3427).

import { agent, methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type SessionView,
  type ThreadEntry,
} from '@shared/thread'
import type { MapperContext, MapperEffect, MapperOutput } from '../session-updates'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport } from './connection'
import { fromCodebuddy } from './codebuddy-tools'
import { mapSessionUpdate } from './mapper'

function makeThread(id: string, agentId: AgentId, projectPath: string) {
  const session: SessionView = {
    id,
    agentId,
    projectPath,
    acpSessionId: id,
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
  return threadFromSnapshot({ session, entries: [], seq: 0 })
}

function runCodebuddyUpdates(updates: readonly SessionUpdate[]) {
  let thread = makeThread('s1', 'codebuddy', '/repo')
  const scope = newTurnScope()
  let next = 1
  const effects: MapperEffect[] = []
  for (const update of updates) {
    const ctx: MapperContext = {
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${next++}`,
      sessionIdFor: () => null,
    }
    const shaped =
      update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
        ? fromCodebuddy(update, ctx)
        : update
    const out = mapSessionUpdate(shaped, ctx)
    thread = applyPatches(thread, out.patches)
    effects.push(...out.effects)
  }
  return {
    entries: threadEntries(thread),
    effects,
  }
}

describe('CodeBuddy 2.188+ ACP tool call shaping', () => {
  it('strips streaming JSON argument deltas, keeps in_progress monotonic, and promotes Bash rawOutput', () => {
    const callId = 'call_0cff812567cf4796992a56db'
    const command = 'ls -lt "/c/Users/tester/.codebuddy/projects/" | head -5'
    const bashOutput =
      'Stdout: (empty)\nStderr: ls: cannot access: No such file or directory\n\nExit Code: 0\nSignal: (none)'

    // Step 1: initial tool_call announced as in_progress with empty rawInput.
    const updates: SessionUpdate[] = [
      {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'Bash',
        kind: 'other',
        status: 'in_progress',
        rawInput: {},
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
      // Step 2: streaming argument deltas carry raw JSON chunks in `content` alongside `rawInput`.
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        rawInput: { command: '' },
        content: [{ type: 'content', content: { type: 'text', text: '":"' } }],
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        rawInput: { command: 'ls -lt "/c/Users/tester' },
        content: [
          { type: 'content', content: { type: 'text', text: 'ls -lt \\"/c/Users/tester' } },
        ],
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
    ]

    const midStream = runCodebuddyUpdates(updates)
    expect(midStream.entries).toHaveLength(1)
    expect(midStream.entries[0]).toMatchObject({
      kind: 'tool',
      id: `t:${callId}`,
      status: 'in_progress',
      rawInput: 'ls -lt "/c/Users/tester',
      content: [],
    })

    // Step 3: CodeBuddy re-announces the completed tool arguments with status "pending",
    // then finishes with status "completed" and output only in `rawOutput`.
    const full = runCodebuddyUpdates([
      ...updates,
      {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        status: 'pending',
        kind: 'execute',
        title: `\`${command}\``,
        rawInput: { command, description: 'List latest session files' },
        content: [
          { type: 'content', content: { type: 'text', text: 'List latest session files' } },
        ],
        _meta: {
          'codebuddy.ai/toolName': 'Bash',
          'codebuddy.ai/toolArgumentsComplete': true,
        },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        rawOutput: { type: 'text', text: bashOutput },
        _meta: {
          'codebuddy.ai/toolName': 'Bash',
          'codebuddy.ai/rawResponse': { exitCode: 0, signal: null },
        },
      },
    ])

    expect(full.entries).toEqual<ThreadEntry[]>([
      {
        kind: 'tool',
        id: `t:${callId}`,
        title: `\`${command}\``,
        toolKind: 'execute',
        status: 'completed',
        rawInput: command,
        description: 'List latest session files',
        content: [{ type: 'markdown', markdown: bashOutput }],
        locations: [],
        permission: null,
        permissionResult: null,
      },
    ])

    // Tool lifecycle must emit started once and ended once with the promoted rawOutput text.
    const toolEvents = full.effects.filter((e) => e.kind === 'tool')
    expect(toolEvents).toEqual([
      {
        kind: 'tool',
        phase: 'started',
        toolCallId: callId,
        entryId: `t:${callId}`,
        toolKind: 'other',
        output: '',
      },
      {
        kind: 'tool',
        phase: 'ended',
        toolCallId: callId,
        entryId: `t:${callId}`,
        toolKind: 'execute',
        output: bashOutput,
      },
    ])
  })

  it('promotes { output } and string rawOutput forms when content is absent', () => {
    const { entries } = runCodebuddyUpdates([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-obj',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-obj',
        status: 'completed',
        rawOutput: { output: 'line 1\r\nline 2' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-str',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-str',
        status: 'failed',
        rawOutput: 'command failed',
      },
    ])
    expect(entries).toMatchObject([
      {
        id: 't:c-obj',
        status: 'completed',
        content: [{ type: 'markdown', markdown: 'line 1\nline 2' }],
      },
      {
        id: 't:c-str',
        status: 'failed',
        content: [{ type: 'markdown', markdown: 'command failed' }],
      },
    ])
  })

  it('preserves explicit content when both content and rawOutput are present', () => {
    const { entries } = runCodebuddyUpdates([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-fail',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-fail',
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: '```\nformatted error\n```' } },
        ],
        rawOutput: { output: 'raw error' },
      },
    ])
    expect(entries[0]).toMatchObject({
      content: [{ type: 'markdown', markdown: '```\nformatted error\n```' }],
    })
  })

  it('applies CodeBuddy tool shaping through AcpConnection for default and added codebuddy agents', async () => {
    const app = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'cb-s1' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'Bash',
            kind: 'other',
            status: 'in_progress',
            rawInput: {},
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            rawInput: { command: 'echo ok' },
            content: [{ type: 'content', content: { type: 'text', text: '":"' } }],
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            status: 'pending',
            kind: 'execute',
            title: '`echo ok`',
            rawInput: { command: 'echo ok', description: 'Print ok' },
            content: [{ type: 'content', content: { type: 'text', text: 'Print ok' } }],
            _meta: { 'codebuddy.ai/toolName': 'Bash', 'codebuddy.ai/toolArgumentsComplete': true },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
            rawOutput: { type: 'text', text: 'Stdout: ok\nStderr: (empty)\n\nExit Code: 0' },
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy~work',
      name: 'Codebuddy Work',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.43')
      const opened = await connection.newSession('/repo')
      let thread = makeThread(opened.sessionId, 'codebuddy~work', '/repo')
      const scope = newTurnScope()
      let next = 1
      const effects: MapperEffect[] = []
      connection.register(opened.sessionId, {
        context: () => ({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 2_000,
          nextId: () => `e:${next++}`,
          sessionIdFor: () => null,
        }),
        apply: (out: MapperOutput) => {
          thread = applyPatches(thread, out.patches)
          effects.push(...out.effects)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => null,
      })
      const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: 'run echo' }])
      expect(result.stopReason).toBe('end_turn')
      expect(thread.byId['t:call-1']).toMatchObject({
        kind: 'tool',
        title: '`echo ok`',
        toolKind: 'execute',
        status: 'completed',
        rawInput: 'echo ok',
        description: 'Print ok',
        content: [{ type: 'markdown', markdown: 'Stdout: ok\nStderr: (empty)\n\nExit Code: 0' }],
      })
      expect(effects.filter((e) => e.kind === 'tool').map((e) => e.phase)).toEqual([
        'started',
        'ended',
      ])
    } finally {
      connection.close()
    }
  })
})
