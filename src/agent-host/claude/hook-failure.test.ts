// How a failed hook reaches the thread and is read back: its event, matcher and command, from
// Claude Code, from an ACP agent, and from threads saved when the matcher was kept as the command.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import {
  failedToolFallbackDetails,
  hookFailureSummary,
  parseHookFailureEntry,
} from '@shared/hook-failure'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import { mapSessionUpdate } from '../acp/mapper'
import { newTurnScope, type MapperContext } from '../session-updates'
import { ClaudeMapper } from './mapper'
import type { SdkMessage } from './sdk'

type MappedOutput = ReturnType<typeof mapSessionUpdate>

function onlyTool(deliver: (map: (step: (ctx: MapperContext) => MappedOutput) => void) => void) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'agent-1',
      status: 'running',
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
  const scope = newTurnScope()
  let n = 0
  deliver((step) => {
    const out = step({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    })
    thread = applyPatches(thread, out.patches)
  })
  const entries = threadEntries(thread)
  expect(entries).toHaveLength(1)
  return entries[0] as ToolEntry
}

/** What Claude Code reports: `hook_name` is the event, with the matcher after a colon if any. */
function claudeHook(hookEvent: string, hookName: string, extra: Record<string, unknown> = {}) {
  const mapper = new ClaudeMapper('agent-1', '/repo')
  const base = { type: 'system', hook_id: 'h-1', hook_event: hookEvent, hook_name: hookName }
  return onlyTool((map) => {
    for (const message of [
      { ...base, subtype: 'hook_started' },
      {
        ...base,
        subtype: 'hook_response',
        output: '',
        stdout: '',
        stderr: '',
        exit_code: 1,
        outcome: 'error',
        ...extra,
      },
    ]) {
      for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) map(delivery.map)
    }
  })
}

function acpHook(title: string, rawOutput: Record<string, unknown>) {
  const update: SessionUpdate = {
    sessionUpdate: 'tool_call',
    toolCallId: 'hook-1',
    title,
    kind: 'other',
    status: 'failed',
    rawOutput,
  }
  return onlyTool((map) => map((ctx) => mapSessionUpdate(update, ctx)))
}

function savedHook(title: string, rawInput: string, markdown: string): ToolEntry {
  return {
    kind: 'tool',
    id: 'e:1',
    title,
    toolKind: 'other',
    status: 'failed',
    content: [{ type: 'markdown', markdown }],
    locations: [],
    permission: null,
    permissionResult: null,
    rawInput,
  }
}

const NO_DETAILS = { command: null, titleDetail: null, rawInputDetail: null }

describe('failed hooks (#9053)', () => {
  it('keeps the matcher Claude Code names apart from a command', () => {
    const entry = claudeHook('SessionStart', 'SessionStart:startup')
    expect(entry.title).toBe('Hook failed (SessionStart: startup)')
    expect(entry.rawInput).toBeUndefined()
    expect(entry.content).toEqual([
      {
        type: 'markdown',
        markdown: 'Hook: SessionStart (startup)\nExit code: 1\nOutcome: error',
      },
    ])
    const hook = parseHookFailureEntry(entry)!
    expect(hook).toMatchObject({
      hookEvent: 'SessionStart',
      hookMatcher: 'startup',
      command: null,
      exitCode: 1,
    })
    expect(hookFailureSummary(hook, 'SessionStart hook (startup)')).toBe(
      'SessionStart hook (startup) · exit 1',
    )
    expect(failedToolFallbackDetails(entry)).toEqual(NO_DETAILS)
  })

  it('names only the event of a hook without a matcher', () => {
    const entry = claudeHook('Stop', 'Stop', { stderr: 'lint failed' })
    expect(entry.title).toBe('Hook failed (Stop)')
    expect(entry.rawInput).toBeUndefined()
    expect(parseHookFailureEntry(entry)).toMatchObject({
      hookEvent: 'Stop',
      hookMatcher: null,
      command: null,
      errorPreview: 'lint failed',
    })
    expect(failedToolFallbackDetails(entry)).toEqual(NO_DETAILS)
  })

  it('shows a command an agent really sends, beside the matcher', () => {
    for (const command of ['node hooks/check.mjs', 'lint']) {
      const entry = claudeHook('PreToolUse', 'PreToolUse:Bash', { command })
      expect(entry.title).toBe(`Hook failed (PreToolUse: Bash): ${command}`)
      expect(parseHookFailureEntry(entry)).toMatchObject({
        hookEvent: 'PreToolUse',
        hookMatcher: 'Bash',
        command,
      })
      expect(failedToolFallbackDetails(entry).command).toBe(command)
    }
  })

  it('reads the same parts from an ACP agent, making up none it left out', () => {
    const failed = { hookEvent: 'PreToolUse', exitCode: 2, stderr: 'blocked' }
    const matched = acpHook('PreToolUse hook failed', { ...failed, matcher: 'Bash' })
    expect(parseHookFailureEntry(matched)).toMatchObject({
      hookEvent: 'PreToolUse',
      hookMatcher: 'Bash',
      command: null,
      exitCode: 2,
      errorPreview: 'blocked',
    })
    const oneWord = acpHook('Hook failed (PreToolUse): lint', { ...failed, command: 'lint' })
    expect(parseHookFailureEntry(oneWord)).toMatchObject({ hookMatcher: null, command: 'lint' })

    const bare = acpHook('Hook failed: ./check.sh', { stderr: 'blocked' })
    expect(parseHookFailureEntry(bare)).toMatchObject({
      hookEvent: null,
      hookMatcher: null,
      command: './check.sh',
      exitCode: null,
    })
  })

  it('reads threads saved with the matcher, or the event, as the command', () => {
    const matched = savedHook(
      'Hook failed (SessionStart): startup (×2)',
      'startup',
      'Hook: SessionStart\nExit code: 1\nOutcome: error\nOccurrences: 2 consecutive failures',
    )
    expect(parseHookFailureEntry(matched)).toMatchObject({
      hookEvent: 'SessionStart',
      hookMatcher: 'startup',
      command: null,
      repeatCount: 2,
    })
    expect(failedToolFallbackDetails(matched)).toEqual(NO_DETAILS)

    const eventOnly = savedHook('Hook failed (Stop): Stop', 'Stop', 'Hook: Stop\nExit code: 1')
    expect(parseHookFailureEntry(eventOnly)).toMatchObject({
      hookEvent: 'Stop',
      hookMatcher: null,
      command: null,
    })
    expect(failedToolFallbackDetails(eventOnly)).toEqual(NO_DETAILS)
  })
})
