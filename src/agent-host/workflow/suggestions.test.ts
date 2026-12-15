import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskStart, TaskView, WorkflowSuggestion } from '@shared/workflow'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import {
  emptySuggestionsFile,
  parseSuggestionsFile,
  WorkflowSuggestions,
  type SuggestionsFile,
} from './suggestions'
import { REVOKE_WORKFLOW_SUGGESTION_TOOL, WorkflowTools } from './tools'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const FLOW_V1 = `format: 1
name: Auth Refactor v1
steps:
  - id: build
    name: Build
    prompt: Build v1.
    outcomes:
      - name: Done
        end: done
`

const FLOW_V2 = `format: 1
name: Auth Refactor v2
max_rounds: 8
max_duration_minutes: 30
steps:
  - id: plan
    name: Plan
    prompt: Plan v2.
    outcomes:
      - name: Done
        to: build
  - id: build
    name: Build
    prompt: Build v2.
    outcomes:
      - name: Done
        end: done
`

async function setupSuggestions() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-suggestions-'))
  dirs.push(dir)
  const libFile = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir: path.join(dir, 'workflows'),
    file: { load: async () => libFile, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()

  let savedFile: SuggestionsFile = emptySuggestionsFile()
  let nowMs = 1_000
  let seq = 0
  const changed: WorkflowSuggestion[] = []
  const startedCalls: TaskStart[] = []

  const suggestions = new WorkflowSuggestions({
    file: {
      load: async () => structuredClone(savedFile),
      save: (data) => {
        savedFile = structuredClone(data)
      },
      flush: async () => {},
    },
    dir: path.join(dir, 'workflow-cards'),
    library,
    market: {
      workflows: async () => ({ status: 'available', items: [] }),
      text: async () => null,
      add: async () => {
        throw new Error('unexpected market.add')
      },
    },
    tools: {
      kept: () => ({ mcp: [], skills: [] }),
      connected: () => true,
      resolve: async () => null,
      install: async () => {},
    },
    tasks: {
      start: async (params) => {
        startedCalls.push(params)
        return { id: `t-${String(startedCalls.length).padStart(12, '0')}` } as TaskView
      },
      pastRuns: () => ({ runs: 0, medianMs: null }),
    },
    sessions: {
      agentOf: (sessionId) => (sessionId.startsWith('s-') ? 'claude-code' : null),
      projectOf: () => '/repo',
      tell: async () => {},
    },
    isRepo: async () => true,
    changed: (view) => changed.push(view),
    log: () => {},
    now: () => (nowMs += 100),
    random: () => {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
      const n = ++seq
      return `aaaaaaaaaa${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`
    },
  })
  await suggestions.load()

  const tools = new WorkflowTools({
    library,
    marketplace: {
      publicWorkflows: async () => ({ status: 'available', items: [] }),
    },
    suggestions: {
      suggest: (sessionId, input) => suggestions.suggest(sessionId, input),
      draft: (sessionId, text) => suggestions.draft(sessionId, text),
      keep: (sessionId, text) => suggestions.keep(sessionId, text),
      revoke: (id, by, options) => suggestions.revoke(id, by, options),
      revokeSession: (sessionId, by, reason) => suggestions.revokeSession(sessionId, by, reason),
    },
    report: async () => {
      throw new Error('unexpected report')
    },
    pick: async () => {
      throw new Error('unexpected pick')
    },
    isStep: () => false,
    agentOf: (sessionId) => (sessionId.startsWith('s-') ? 'claude-code' : null),
  })

  return {
    suggestions,
    tools,
    changed,
    startedCalls,
    getSavedFile: () => savedFile,
  }
}

describe('workflow suggestion card invalidation and revocation (#4410)', () => {
  it('auto-supersedes prior unstarted suggestion cards in the same session while isolating other sessions and started cards', async () => {
    const ctx = await setupSuggestions()
    const d1 = await ctx.suggestions.draft('s-1', FLOW_V1)
    const d2 = await ctx.suggestions.draft('s-1', FLOW_V2)
    const dOther = await ctx.suggestions.draft('s-2', FLOW_V1)
    if (!('draftId' in d1) || !('draftId' in d2) || !('draftId' in dOther)) {
      throw new Error('Drafts should parse')
    }

    const card1 = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Refactor auth v1',
      title: 'Auth v1',
      pace: 'balanced',
      paceReason: null,
    })
    const cardOther = await ctx.suggestions.suggest('s-2', {
      workflowId: dOther.draftId,
      task: 'Unrelated session task',
      title: 'Other',
      pace: 'balanced',
      paceReason: null,
    })
    expect(ctx.suggestions.waitingCount('s-1')).toBe(1)
    expect(ctx.suggestions.waitingCount('s-2')).toBe(1)

    // Issuing a second suggestion in s-1 automatically supersedes card1, but leaves s-2 untouched.
    const card2 = await ctx.suggestions.suggest('s-1', {
      workflowId: d2.draftId,
      task: 'Refactor auth v2',
      title: 'Auth v2',
      pace: 'thorough',
      paceReason: 'Expanded scope',
    })

    const oldView = await ctx.suggestions.view(card1.id)
    expect(oldView.answer).toMatchObject({
      kind: 'superseded',
      replacedBy: card2.id,
    })
    expect((await ctx.suggestions.view(cardOther.id)).answer.kind).toBe('waiting')
    expect(ctx.suggestions.waitingCount('s-1')).toBe(1)
    expect(ctx.suggestions.waitingCount('s-2')).toBe(1)

    // Broadcasted change events include the superseded state for card1.
    expect(
      ctx.changed.some((view) => view.id === card1.id && view.answer.kind === 'superseded'),
    ).toBe(true)

    // Starting or declining a superseded card is rejected on the backend.
    await expect(ctx.suggestions.start(card1.id, {})).rejects.toThrow(/invalidated/i)
    await expect(ctx.suggestions.decline(card1.id)).rejects.toThrow()

    // Starting card2 succeeds and forwards explicit global circuit breaker overrides.
    const { done } = await ctx.suggestions.start(card2.id, {
      maxRounds: 15,
      maxDurationMinutes: 60,
    })
    const started = await done
    expect(started.answer.kind).toBe('started')
    expect(ctx.startedCalls).toHaveLength(1)
    expect(ctx.startedCalls[0]!.maxRounds).toBe(15)
    expect(ctx.startedCalls[0]!.maxDurationMinutes).toBe(60)
    // Omitting permissionMode defaults to 'inherit' so mobile/older clients inherit the main session mode.
    expect(ctx.startedCalls[0]!.permissionMode).toBe('inherit')

    // A later suggestion in s-1 must NOT supersede the already-started card2.
    const card3 = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Follow-up task',
      title: 'Follow-up',
      pace: 'quick',
      paceReason: null,
    })
    expect((await ctx.suggestions.view(card2.id)).answer.kind).toBe('started')
    expect((await ctx.suggestions.view(card3.id)).answer.kind).toBe('waiting')

    // An explicit permissionMode override on the suggestion card is forwarded verbatim.
    const { done: done3 } = await ctx.suggestions.start(card3.id, { permissionMode: 'auto' })
    expect((await done3).answer.kind).toBe('started')
    expect(ctx.startedCalls[1]!.permissionMode).toBe('auto')
  })

  it('supports manual user revocation, MCP revoke_workflow_suggestion with session isolation, and file persistence round-trip', async () => {
    const ctx = await setupSuggestions()
    const d1 = await ctx.suggestions.draft('s-1', FLOW_V1)
    const d2 = await ctx.suggestions.draft('s-2', FLOW_V1)
    if (!('draftId' in d1) || !('draftId' in d2)) throw new Error('Drafts should parse')

    // 1. User manually revokes a pending card.
    const userCard = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Manual revoke test',
      title: null,
      pace: 'balanced',
      paceReason: null,
    })
    const revokedByUser = await ctx.suggestions.revoke(userCard.id, 'user')
    expect(revokedByUser.answer).toMatchObject({ kind: 'revoked', by: 'user' })
    expect(ctx.suggestions.waitingCount('s-1')).toBe(0)
    await expect(ctx.suggestions.start(userCard.id, {})).rejects.toThrow(/invalidated/i)

    // 2. MCP revoke_workflow_suggestion enforces session ownership and revokes single or session-wide cards.
    const cardS1 = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Agent revoke target',
      title: null,
      pace: 'balanced',
      paceReason: null,
    })
    const cardS2 = await ctx.suggestions.suggest('s-2', {
      workflowId: d2.draftId,
      task: 'Other session card',
      title: null,
      pace: 'balanced',
      paceReason: null,
    })

    // Cross-session revocation is denied.
    const crossDenied = await ctx.tools.call(
      { sessionId: 's-1', project: '/repo', subagent: false },
      REVOKE_WORKFLOW_SUGGESTION_TOOL,
      { suggestion_id: cardS2.id, reason: 'Should fail' },
    )
    expect(crossDenied.isError).toBe(true)
    expect((await ctx.suggestions.view(cardS2.id)).answer.kind).toBe('waiting')

    // Revoking by explicit suggestion_id with reason marks card revoked by agent.
    const singleOk = await ctx.tools.call(
      { sessionId: 's-1', project: '/repo', subagent: false },
      REVOKE_WORKFLOW_SUGGESTION_TOOL,
      { suggestion_id: cardS1.id, reason: 'Requirements changed' },
    )
    expect(singleOk.isError).toBeFalsy()
    expect((await ctx.suggestions.view(cardS1.id)).answer).toMatchObject({
      kind: 'revoked',
      by: 'agent',
      reason: 'Requirements changed',
    })

    // Omitting suggestion_id revokes all pending start cards in the calling session alone.
    const sessionWideOk = await ctx.tools.call(
      { sessionId: 's-2', project: '/repo', subagent: false },
      REVOKE_WORKFLOW_SUGGESTION_TOOL,
      { reason: 'No longer needed' },
    )
    expect(sessionWideOk.isError).toBeFalsy()
    expect(sessionWideOk.structuredContent).toEqual({ revoked: [cardS2.id], count: 1 })
    expect((await ctx.suggestions.view(cardS2.id)).answer).toMatchObject({
      kind: 'revoked',
      by: 'agent',
      reason: 'No longer needed',
    })

    // 3. Persistence round-trip preserves superseded and revoked answers cleanly.
    const cardBeforeSupersede = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Will be superseded',
      title: null,
      pace: 'balanced',
      paceReason: null,
    })
    const cardLatest = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Supersedes previous',
      title: null,
      pace: 'balanced',
      paceReason: null,
    })
    const parsed = parseSuggestionsFile(
      structuredClone(ctx.getSavedFile()) as unknown as Record<string, unknown>,
    )
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.suggestions[userCard.id]?.answer).toMatchObject({ kind: 'revoked', by: 'user' })
    expect(parsed.suggestions[cardS1.id]?.answer).toMatchObject({
      kind: 'revoked',
      by: 'agent',
      reason: 'Requirements changed',
    })
    expect(parsed.suggestions[cardBeforeSupersede.id]?.answer).toMatchObject({
      kind: 'superseded',
      replacedBy: cardLatest.id,
    })
  })

  it('allows declining a failed suggestion card and forwards worktree selection on start (#6212)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-suggestions-fail-'))
    dirs.push(dir)
    const libFile = emptyWorkflowsFile()
    const library = new WorkflowLibrary({
      dir: path.join(dir, 'workflows'),
      file: { load: async () => libFile, save: () => {}, flush: async () => {} },
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    let savedFile: SuggestionsFile = emptySuggestionsFile()
    let failNextStart = true
    let seq = 0
    const startedCalls: TaskStart[] = []
    const told: { sessionId: string; text: string }[] = []

    const suggestions = new WorkflowSuggestions({
      file: {
        load: async () => structuredClone(savedFile),
        save: (data) => {
          savedFile = structuredClone(data)
        },
        flush: async () => {},
      },
      dir: path.join(dir, 'workflow-cards'),
      library,
      market: {
        workflows: async () => ({ status: 'available', items: [] }),
        text: async () => null,
        add: async () => {
          throw new Error('unexpected market.add')
        },
      },
      tools: {
        kept: () => ({ mcp: [], skills: [] }),
        connected: () => true,
        resolve: async () => null,
        install: async () => {},
      },
      tasks: {
        start: async (params) => {
          startedCalls.push(params)
          if (failNextStart) {
            throw new Error('13 Git repositories found, exceeding the default limit of 8')
          }
          return { id: `t-${String(startedCalls.length).padStart(12, '0')}` } as TaskView
        },
        pastRuns: () => ({ runs: 0, medianMs: null }),
      },
      sessions: {
        agentOf: () => 'claude-code',
        projectOf: () => '/workspace',
        tell: async (sessionId, text) => {
          told.push({ sessionId, text })
        },
      },
      isRepo: async () => true,
      changed: () => {},
      log: () => {},
      now: () => 1_000,
      random: () => {
        const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
        const n = ++seq
        return `aaaaaaaaaa${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`
      },
    })
    await suggestions.load()

    const draft = await suggestions.draft('s-1', FLOW_V1)
    if (!('draftId' in draft)) throw new Error('Draft should parse')

    // 1. Failing start puts the card in `failed`; declining it succeeds and tells the session.
    const card1 = await suggestions.suggest('s-1', {
      workflowId: draft.draftId,
      task: 'Investigate bug',
      title: 'Investigate',
      pace: 'balanced',
      paceReason: null,
    })
    const attempt1 = await suggestions.start(card1.id, {})
    const failedView = await attempt1.done
    expect(failedView.answer.kind).toBe('failed')

    const declined = await suggestions.decline(card1.id)
    expect(declined.answer).toEqual({ kind: 'declined' })
    expect(told).toHaveLength(1)
    expect(told[0]?.sessionId).toBe('s-1')

    // 2. Reconsidering and retrying with worktree: false or selected repositories forwards worktree.
    await suggestions.reconsider(card1.id)
    failNextStart = false
    const attempt2 = await suggestions.start(card1.id, { worktree: false })
    const startedLocal = await attempt2.done
    expect(startedLocal.answer.kind).toBe('started')
    expect(startedCalls[1]?.worktree).toBe(false)

    const card2 = await suggestions.suggest('s-2', {
      workflowId: ((await suggestions.draft('s-2', FLOW_V1)) as { draftId: string }).draftId,
      task: 'Multi-repo change',
      title: 'Multi-repo',
      pace: 'balanced',
      paceReason: null,
    })
    const attempt3 = await suggestions.start(card2.id, {
      worktree: { repositories: ['/workspace/kettu'] },
    })
    const startedMulti = await attempt3.done
    expect(startedMulti.answer.kind).toBe('started')
    expect(startedCalls[2]?.worktree).toEqual({ repositories: ['/workspace/kettu'] })
  })
})
