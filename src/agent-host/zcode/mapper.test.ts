// ZCode `--output-format stream-json` 事件流到 Kettu ThreadState 补丁的映射测试。

import { describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { ZCodeTurnMapper, mapZCodeStopReason, parseZCodeTokens, zcodeToolKind } from './mapper'

function freshThread(): ThreadState {
  return threadFromSnapshot({
    session: {
      id: 'sess-1',
      agentId: 'zcode',
      projectPath: '/repo',
      acpSessionId: null,
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
}

function createMapperHarness(): {
  mapper: ZCodeTurnMapper
  feed: (line: unknown) => MapperEffect[]
  state: () => ThreadState
} {
  let thread = freshThread()
  const scope = newTurnScope()
  let seq = 0
  let now = 1_000
  const mapper = new ZCodeTurnMapper()
  const ctx = (): MapperContext => ({
    thread,
    replaying: false,
    cancelling: false,
    scope,
    now: (now += 100),
    nextId: () => `e:${++seq}`,
    sessionIdFor: () => null,
  })
  return {
    mapper,
    feed: (line) => {
      const out = mapper.mapLine(line, ctx())
      if (!out) return []
      thread = applyPatches(thread, out.patches)
      return out.effects
    },
    state: () => thread,
  }
}

describe('ZCodeTurnMapper', () => {
  it('完整映射思考流、工具调用、助手文本流、标题更新、用量与终态 result', () => {
    const h = createMapperHarness()

    h.feed({
      type: 'model.streaming',
      payload: { kind: 'reasoning_delta', delta: 'Checking files...' },
    })
    const startEffects = h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'started',
        toolCallId: 'call-1',
        toolName: 'read_file',
        input: { filePath: '/repo/index.ts' },
      },
    })
    expect(startEffects).toContainEqual(
      expect.objectContaining({ kind: 'tool', phase: 'started', toolCallId: 'call-1' }),
    )

    h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'progress',
        toolCallId: 'call-1',
        toolName: 'read_file',
        output: 'line 1\n',
      },
    })
    const endEffects = h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'result',
        toolCallId: 'call-1',
        toolName: 'read_file',
        output: 'export const ok = true',
      },
    })
    expect(endEffects).toContainEqual(
      expect.objectContaining({ kind: 'tool', phase: 'ended', toolCallId: 'call-1' }),
    )

    h.feed({ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'Hello ' } })
    h.feed({ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ZCode!' } })
    const titleEffects = h.feed({
      type: 'session.titleUpdated',
      payload: { title: 'Inspect index.ts' },
    })
    expect(titleEffects).toEqual([{ kind: 'title', title: 'Inspect index.ts' }])

    h.feed({
      type: 'turn.completed',
      payload: {
        resultType: 'success',
        response: 'Hello ZCode!',
        usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40 },
      },
    })
    h.feed({
      type: 'result',
      sessionId: 'zc-sess-1',
      turnId: 'turn-1',
      response: 'Hello ZCode!',
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40 },
      projection: {
        status: 'idle',
        turnCount: 1,
        totalTokenCount: 190,
        contextUsed: 190,
        contextWindow: 128_000,
      },
    })

    const thread = h.state()
    const entries = thread.order.map((id) => thread.byId[id]!)
    expect(entries.map((entry) => entry.kind)).toEqual(['thought', 'tool', 'agent'])
    expect(entries[0]).toMatchObject({
      kind: 'thought',
      markdown: 'Checking files...',
      streaming: false,
    })
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      title: 'read_file',
      toolKind: 'read',
      status: 'completed',
      locations: [{ path: '/repo/index.ts' }],
    })
    expect(entries[2]).toMatchObject({ kind: 'agent', markdown: 'Hello ZCode!', streaming: false })
    expect(h.mapper.summary?.sessionId).toBe('zc-sess-1')
    expect(h.mapper.finalTokens).toEqual({
      total: 190,
      input: 120,
      output: 30,
      thought: null,
      cacheRead: 40,
      cacheWrite: null,
    })
  })

  it('正确映射权限拒绝、回合错误与分类辅助函数', () => {
    const h = createMapperHarness()
    h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'started',
        toolCallId: 'call-deny',
        toolName: 'bash',
        input: { command: 'rm -rf /' },
      },
    })
    h.feed({
      type: 'permission.resolved',
      payload: { toolCallId: 'call-deny', decision: 'deny', reason: 'Denied by policy' },
    })
    h.feed({
      type: 'turn.failed',
      payload: { error: { message: 'Unauthorized', code: '401' } },
    })

    const tool = h.state().byId[h.state().order[0]!]
    expect(tool).toMatchObject({ kind: 'tool', status: 'failed' })
    expect(h.mapper.error).toContain('Unauthorized')
    expect(zcodeToolKind('bash')).toBe('execute')
    expect(zcodeToolKind('web_fetch')).toBe('fetch')
    expect(mapZCodeStopReason('error_max_turns')).toBe('max_turn_requests')
    expect(parseZCodeTokens({ prompt_tokens: 10, completion_tokens: 5 })).toEqual({
      total: 15,
      input: 10,
      output: 5,
      thought: null,
      cacheRead: null,
      cacheWrite: null,
    })
  })

  it('extracts target locations for apply_patch and move tools (#8118)', () => {
    const h = createMapperHarness()
    h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'started',
        toolCallId: 'call-patch',
        toolName: 'apply_patch',
        input: {
          patchText:
            '*** Begin Patch\n*** Update File: docs/guide.md\n*** Move to: src/moved.md\n@@\n-a\n+b\n*** End Patch',
        },
      },
    })
    h.feed({
      type: 'tool.updated',
      payload: {
        kind: 'started',
        toolCallId: 'call-move',
        toolName: 'rename_file',
        input: { from: 'docs/guide.md', to: 'src/other.md' },
      },
    })
    const entries = h.state().order.map((id) => h.state().byId[id]!)
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      toolKind: 'edit',
      locations: [{ path: 'docs/guide.md' }, { path: 'src/moved.md' }],
    })
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      toolKind: 'move',
      locations: [{ path: 'docs/guide.md' }, { path: 'src/other.md' }],
    })
  })
})
