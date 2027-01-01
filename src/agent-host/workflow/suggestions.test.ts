import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskStart, TaskView, WorkflowSuggestion } from '@shared/workflow'
import { parseWorkflow } from './format'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import {
  emptySuggestionsFile,
  parseSuggestionsFile,
  WorkflowSuggestions,
  type SuggestionsFile,
} from './suggestions'
import {
  GET_TASK_TOOL,
  GET_WORKFLOW_TOOL,
  LIST_TASKS_TOOL,
  LIST_WORKFLOWS_TOOL,
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
  SUGGEST_WORKFLOW_TOOL,
  WorkflowTools,
} from './tools'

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
  const startedFrom: { sessionId: string; outside: boolean; channel: boolean }[] = []
  const outsideTurns = new Set<string>()
  const channelSessions = new Set<string>()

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
      start: async (params, from) => {
        startedCalls.push(params)
        startedFrom.push(from)
        return { id: `t-${String(startedCalls.length).padStart(12, '0')}` } as TaskView
      },
      pastRuns: () => ({ runs: 0, medianMs: null }),
    },
    sessions: {
      agentOf: (sessionId) => (sessionId.startsWith('s-') ? 'claude-code' : null),
      projectOf: () => '/repo',
      fromOutside: (sessionId) => outsideTurns.has(sessionId),
      cameThroughChannel: (sessionId) => channelSessions.has(sessionId),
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
    startedFrom,
    outsideTurns,
    channelSessions,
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
      skip: ['review'],
    })
    const started = await done
    expect(started.answer.kind).toBe('started')
    expect(ctx.startedCalls).toHaveLength(1)
    expect(ctx.startedCalls[0]!.maxRounds).toBe(15)
    expect(ctx.startedCalls[0]!.maxDurationMinutes).toBe(60)
    expect(ctx.startedCalls[0]!.skip).toEqual(['review'])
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

  it('#7709: exposes step permission/role metadata in list_workflows & get_workflow and read-only task inspection via list_tasks & get_task', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-wf-inspect-'))
    dirs.push(dir)
    const wfDir = path.join(dir, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const libFile = emptyWorkflowsFile()
    const library = new WorkflowLibrary({
      dir: wfDir,
      file: { load: async () => libFile, save: () => {}, flush: async () => {} },
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: () => {},
    })
    await library.load()

    const scopedYaml = `format: 2
name: Scoped Review Flow
description: Audits files read-only then updates docs.
steps:
  - id: audit
    name: Audit
    prompt: Audit code without modifying files.
    next: docs
    options:
      role: security-reviewer
      permission: read-only
  - id: docs
    name: Docs
    prompt: Update docs only.
    next: done
    options:
      role: tech-writer
      permission: accept-edits
      allowed_paths:
        - docs/guide.md
        - README.md
`
    const entry = await library.add({
      kind: 'file',
      name: 'scoped-review.yaml',
      text: scopedYaml,
    })
    expect(entry.workflow).toBeTruthy()
    const wfId = entry.id
    await library.approve(wfId, entry.hash)
    await library.setPin(wfId, 'audit', { agentId: 'codex', model: 'gpt-5.4', effort: null })

    const parsedWf = parseWorkflow(scopedYaml).workflow!

    let savedFile: SuggestionsFile = emptySuggestionsFile()
    let seq = 0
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
        start: async () => ({ id: 't-unused' }) as TaskView,
        pastRuns: () => ({ runs: 0, medianMs: null }),
      },
      sessions: {
        agentOf: () => 'claude-code',
        projectOf: () => '/repo',
        tell: async () => {},
      },
      isRepo: async () => true,
      changed: () => {},
      log: () => {},
      now: () => 1_000,
      random: () => {
        const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
        const n = ++seq
        return `drafttoken${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`
      },
    })
    await suggestions.load()

    const draftS1 = await suggestions.draft('s-1', FLOW_V1)
    if (!('draftId' in draftS1)) throw new Error('Expected draft')

    const makeRound = (
      overrides: Partial<TaskView['rounds'][number]> & {
        id: string
        stepId: string
        n: number
        state: TaskView['rounds'][number]['state']
      },
    ): TaskView['rounds'][number] => ({
      by: { agentId: 'codex', model: 'gpt-5.4', effort: null },
      pickedBy: { kind: 'workflow_pin' },
      reason: null,
      sessionId: null,
      branch: null,
      queuedAt: 1_000,
      startedAt: null,
      endedAt: null,
      outcome: null,
      note: null,
      document: null,
      sentBack: null,
      stuck: null,
      asking: false,
      merge: null,
      ...overrides,
    })

    const makeTask = (overrides: Partial<TaskView>): TaskView => ({
      id: 't-base',
      title: 'Scoped review task',
      text: 'Audit code and update docs',
      workflowId: wfId,
      workflowName: 'Scoped Review Flow',
      workflowHash: 'hash-scoped-review',
      projectPath: '/repo',
      status: 'running',
      end: null,
      at: 2,
      running: true,
      needsYou: false,
      error: false,
      branch: null,
      worktreePath: null,
      agents: ['codex', 'claude-code'],
      pinnedAt: null,
      unread: false,
      createdAt: 1_000,
      updatedAt: 2_000,
      endedAt: null,
      archivedAt: null,
      from: { sessionId: 's-1' },
      permission: { source: 'inherited', level: 'full-access' },
      workflow: parsedWf,
      notes: [],
      arrows: [],
      pins: {
        docs: {
          agentId: 'claude-code',
          model: 'sonnet',
          effort: null,
          permissionMode: 'accept-edits',
        },
      },
      steps: [
        {
          id: 'audit',
          name: 'Audit',
          state: 'done',
          agentId: 'codex',
          sessionId: 'sess-audit-1',
          rounds: 1,
          startedAt: 1_100,
          endedAt: 1_500,
        },
        {
          id: 'docs',
          name: 'Docs',
          state: 'waiting',
          agentId: 'claude-code',
          sessionId: null,
          rounds: 1,
          startedAt: null,
          endedAt: null,
        },
      ],
      rounds: [
        makeRound({
          id: 'r-1',
          stepId: 'audit',
          n: 1,
          state: 'done',
          by: { agentId: 'codex', model: 'gpt-5.4', effort: null },
          sessionId: 'sess-audit-1',
          outcome: 'Done',
          note: 'Findings logged',
          queuedAt: 1_000,
          startedAt: 1_100,
          endedAt: 1_500,
        }),
        makeRound({
          id: 'r-2',
          stepId: 'docs',
          n: 1,
          state: 'queued',
          by: { agentId: 'claude-code', model: 'sonnet', effort: null },
          pickedBy: { kind: 'task_pin' },
          queuedAt: 1_600,
        }),
      ],
      waiting: [
        {
          stepId: 'docs',
          since: 1_600,
          blocked: { kind: 'limit', agentId: 'claude-code', resetsAt: null },
          pick: {
            by: { agentId: 'claude-code', model: 'sonnet', effort: null },
            pickedBy: { kind: 'task_pin' },
            reason: 'pinned',
          },
        },
      ],
      needs: [],
      ...overrides,
    })

    const taskQueued = makeTask({ id: 't-queued-1', title: 'Audit #1 (queued)' })
    const taskDuplicateActive = makeTask({
      id: 't-active-2',
      title: 'Audit #2 (duplicate active)',
      rounds: [
        makeRound({
          id: 'r-10',
          stepId: 'audit',
          n: 1,
          state: 'working',
          sessionId: 'sess-audit-2',
          queuedAt: 2_000,
          startedAt: 2_100,
        }),
      ],
      waiting: [],
    })
    const taskDropped = makeTask({
      id: 't-dropped-1',
      title: 'Cancelled early run',
      status: 'dropped',
      end: 'dropped',
      running: false,
      endedAt: 3_000,
      rounds: [
        makeRound({
          id: 'r-20',
          stepId: 'audit',
          n: 1,
          state: 'done',
          sessionId: 'sess-audit-drop',
          outcome: 'Dropped',
          note: 'Stopped by user',
          queuedAt: 1_000,
          startedAt: 1_100,
          endedAt: 2_500,
        }),
      ],
      waiting: [],
    })
    const taskOtherOwner = makeTask({
      id: 't-other-secret',
      title: 'Private task in another session',
      projectPath: '/other-repo',
      from: { sessionId: 's-other' },
    })

    const allTasks = [taskQueued, taskDuplicateActive, taskDropped, taskOtherOwner]

    const tools = new WorkflowTools({
      library,
      marketplace: {
        publicWorkflows: async () => ({
          status: 'available',
          items: [
            {
              id: 'mkt-review',
              handle: 'kettu-labs',
              slug: 'public-audit',
              kind: 'workflow',
              visibility: 'public',
              installs: 42,
              updatedAt: '2026-12-20T00:00:00.000Z',
              official: true,
              name: 'Public Audit',
              description: 'Marketplace workflow',
              version: '1.2.0',
              workflow: {
                name: 'Public Audit',
                description: 'Marketplace workflow',
                locales: {},
                steps: [
                  {
                    id: 'inspect',
                    name: 'Inspect',
                    by: 'agent',
                    handIn: 'note',
                    youReview: false,
                    role: 'auditor',
                    permission: 'read-only',
                    allowedPaths: ['src/'],
                    outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
                  },
                ],
              },
            },
          ],
        }),
      },
      suggestions: {
        suggest: (sessionId, input) => suggestions.suggest(sessionId, input),
        draft: (sessionId, text) => suggestions.draft(sessionId, text),
        inspectDraft: (sessionId, draftId) => suggestions.inspectDraft(sessionId, draftId),
        keep: (sessionId, text) => suggestions.keep(sessionId, text),
        revoke: (id, by, options) => suggestions.revoke(id, by, options),
        revokeSession: (sessionId, by, reason) => suggestions.revokeSession(sessionId, by, reason),
      },
      tasks: {
        list: () => allTasks,
        get: (id) => {
          const found = allTasks.find((t) => t.id === id)
          if (!found) throw new Error('missing')
          return found
        },
        canAccess: (caller, view) =>
          view.from?.sessionId === caller.sessionId || view.projectPath === caller.project,
      },
      report: async () => {
        throw new Error('unexpected report')
      },
      pick: async () => {
        throw new Error('unexpected pick')
      },
      isStep: (sessionId) => sessionId === 'step-sess-1',
      agentOf: () => 'claude-code',
      platform: 'darwin',
    })

    const callerS1 = { sessionId: 's-1', project: '/repo', subagent: false }

    // 1. Step sessions do NOT receive workflow/task inspection tools.
    expect(tools.listed('step-sess-1').map((t) => t.name)).not.toContain(GET_WORKFLOW_TOOL)
    expect(tools.listed('step-sess-1').map((t) => t.name)).not.toContain(LIST_TASKS_TOOL)
    expect(tools.listed('step-sess-1').map((t) => t.name)).not.toContain(GET_TASK_TOOL)
    expect(tools.listed('s-1').map((t) => t.name)).toEqual(
      expect.arrayContaining([GET_WORKFLOW_TOOL, LIST_TASKS_TOOL, GET_TASK_TOOL]),
    )

    // 2. list_workflows surfaces role, permission, pinned_agent, and allowed_paths per step.
    const listed = await tools.call(callerS1, LIST_WORKFLOWS_TOOL, {})
    expect(listed.isError).toBeUndefined()
    const listedData = listed.structuredContent as {
      library: Array<{ id: string; steps: Array<Record<string, unknown>> }>
      marketplace: Array<{ id: string; steps: Array<Record<string, unknown>> }>
    }
    const ownWf = listedData.library.find((w) => w.id === wfId)
    expect(ownWf?.steps).toEqual([
      expect.objectContaining({
        id: 'audit',
        role: 'security-reviewer',
        permission: 'read-only',
        pinned_agent: 'codex',
      }),
      expect.objectContaining({
        id: 'docs',
        role: 'tech-writer',
        permission: 'accept-edits',
        allowed_paths: ['docs/guide.md', 'README.md'],
      }),
    ])
    expect(listedData.marketplace[0]?.steps[0]).toMatchObject({
      id: 'inspect',
      role: 'auditor',
      permission: 'read-only',
      allowed_paths: ['src/'],
    })

    // 3. get_workflow inspects library (with pins), caller's own draft, rejects other session's draft, and inspects Marketplace.
    const wfDetail = await tools.call(callerS1, GET_WORKFLOW_TOOL, { workflow_id: wfId })
    expect(wfDetail.isError).toBeUndefined()
    expect(wfDetail.structuredContent).toMatchObject({
      workflow: {
        id: wfId,
        steps: [
          expect.objectContaining({
            id: 'audit',
            role: 'security-reviewer',
            permission: { effective: 'read-only', step_cap: 'read-only', pin_override: null },
            pin: expect.objectContaining({ agent: 'codex', model: 'gpt-5.4' }),
          }),
          expect.objectContaining({
            id: 'docs',
            role: 'tech-writer',
            permission: { effective: 'accept-edits', step_cap: 'accept-edits', pin_override: null },
            allowed_paths: ['docs/guide.md', 'README.md'],
          }),
        ],
      },
    })

    const ownDraftDetail = await tools.call(callerS1, GET_WORKFLOW_TOOL, {
      workflow_id: draftS1.draftId,
    })
    expect(ownDraftDetail.isError).toBeUndefined()
    expect(ownDraftDetail.structuredContent).toMatchObject({
      workflow: { id: draftS1.draftId, source: 'draft' },
    })

    const crossDraftDenied = await tools.call(
      { sessionId: 's-2', project: '/repo', subagent: false },
      GET_WORKFLOW_TOOL,
      { workflow_id: draftS1.draftId },
    )
    expect(crossDraftDenied.isError).toBe(true)

    const marketDetail = await tools.call(callerS1, GET_WORKFLOW_TOOL, {
      workflow_id: 'kettu:mkt-review',
    })
    expect(marketDetail.isError).toBeUndefined()
    expect(marketDetail.structuredContent).toMatchObject({
      workflow: {
        id: 'kettu:mkt-review',
        source: 'marketplace',
        steps: [
          expect.objectContaining({
            id: 'inspect',
            role: 'auditor',
            allowed_paths: ['src/'],
          }),
        ],
      },
    })

    // 4. list_tasks returns caller-scoped tasks (excluding t-other-secret), queued/terminated counts, and duplicate_active_count.
    const allListedTasks = await tools.call(callerS1, LIST_TASKS_TOOL, {})
    expect(allListedTasks.isError).toBeUndefined()
    const tasksData = allListedTasks.structuredContent as {
      counts: Record<string, number>
      tasks: Array<Record<string, unknown>>
    }
    expect(tasksData.counts).toEqual({
      total: 3,
      running: 2,
      queued: 1,
      done: 0,
      dropped: 1,
      cancelled: 0,
    })
    expect(tasksData.tasks.map((t) => t.id)).toEqual(['t-queued-1', 't-active-2', 't-dropped-1'])
    expect(tasksData.tasks[0]).toMatchObject({
      id: 't-queued-1',
      queued: true,
      queued_steps: ['docs'],
      duplicate_active_count: 1,
      permission: { effective: 'full-access', source: 'inherited', read_only: false },
    })

    const queuedOnly = await tools.call(callerS1, LIST_TASKS_TOOL, { status: 'queued' })
    expect(queuedOnly.isError).toBeUndefined()
    expect(
      (queuedOnly.structuredContent as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id),
    ).toEqual(['t-queued-1'])

    const droppedOnly = await tools.call(callerS1, LIST_TASKS_TOOL, { status: 'dropped' })
    expect(droppedOnly.isError).toBeUndefined()
    expect(
      (droppedOnly.structuredContent as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id),
    ).toEqual(['t-dropped-1'])

    // 5. get_task returns full step permission/role/allowed_paths, queued_rounds, waiting_steps, related_active_tasks,
    // works on terminated (dropped) tasks, and blocks cross-scope access.
    const queuedDetail = await tools.call(callerS1, GET_TASK_TOOL, { task_id: 't-queued-1' })
    expect(queuedDetail.isError).toBeUndefined()
    expect(queuedDetail.structuredContent).toMatchObject({
      task: {
        id: 't-queued-1',
        queued: true,
        permission: { effective: 'full-access', source: 'inherited', read_only: false },
        queued_rounds: [expect.objectContaining({ round_id: 'r-2', step_id: 'docs' })],
        waiting_steps: [
          expect.objectContaining({
            step_id: 'docs',
            blocked: { kind: 'limit', agentId: 'claude-code', resetsAt: null },
          }),
        ],
        related_active_tasks: [expect.objectContaining({ id: 't-active-2' })],
        steps: [
          expect.objectContaining({
            id: 'audit',
            role: 'security-reviewer',
            permission: expect.objectContaining({
              effective: 'read-only',
              task_level: 'full-access',
              step_cap: 'read-only',
              pin_override: null,
            }),
          }),
          expect.objectContaining({
            id: 'docs',
            role: 'tech-writer',
            allowed_paths: ['docs/guide.md', 'README.md'],
            permission: expect.objectContaining({
              effective: 'accept-edits',
              task_level: 'full-access',
              step_cap: 'accept-edits',
              pin_override: 'accept-edits',
            }),
          }),
        ],
      },
    })

    const droppedDetail = await tools.call(callerS1, GET_TASK_TOOL, { task_id: 't-dropped-1' })
    expect(droppedDetail.isError).toBeUndefined()
    expect(droppedDetail.structuredContent).toMatchObject({
      task: {
        id: 't-dropped-1',
        status: 'dropped',
        related_active_tasks: [
          expect.objectContaining({ id: 't-queued-1' }),
          expect.objectContaining({ id: 't-active-2' }),
        ],
      },
    })

    const forbiddenTask = await tools.call(callerS1, GET_TASK_TOOL, {
      task_id: 't-other-secret',
    })
    expect(forbiddenTask.isError).toBe(true)
    expect(forbiddenTask.structuredContent).toMatchObject({ code: 'not_allowed' })
  })

  it('starts a task with the origin of the turn that suggested it or wrote its draft', async () => {
    const ctx = await setupSuggestions()
    const start = async (written: boolean, suggested: boolean) => {
      const turn = (outside: boolean) =>
        outside ? ctx.outsideTurns.add('s-1') : ctx.outsideTurns.delete('s-1')
      turn(written)
      const draft = await ctx.suggestions.draft('s-1', FLOW_V1)
      if (!('draftId' in draft)) throw new Error('Draft should parse')
      turn(suggested)
      const card = await ctx.suggestions.suggest('s-1', {
        workflowId: draft.draftId,
        task: 'Refactor auth',
        title: 'Auth',
        pace: 'balanced',
        paceReason: null,
      })
      // Whatever the session does before the card is answered changes nothing.
      turn(!written && !suggested)
      await (
        await ctx.suggestions.start(card.id, {})
      ).done
      return ctx.startedFrom.at(-1)
    }
    expect(await start(false, true)).toMatchObject({ sessionId: 's-1', outside: true })
    expect(await start(true, false)).toMatchObject({ sessionId: 's-1', outside: true })
    expect(await start(false, false)).toMatchObject({ sessionId: 's-1', outside: false })
    const saved = parseSuggestionsFile(JSON.parse(JSON.stringify(ctx.getSavedFile())))
    if (typeof saved === 'string') throw new Error(saved)
    const marks = Object.values(saved.suggestions).map((item) => item.outside)
    expect(marks.sort()).toEqual([false, true, true])
  })

  it('starts a task with whether its session had come through a channel', async () => {
    const ctx = await setupSuggestions()
    const start = async (then: boolean, now: boolean) => {
      if (then) ctx.channelSessions.add('s-1')
      const draft = await ctx.suggestions.draft('s-1', FLOW_V1)
      if (!('draftId' in draft)) throw new Error('Draft should parse')
      const card = await ctx.suggestions.suggest('s-1', {
        workflowId: draft.draftId,
        task: 'Refactor auth',
        title: 'Auth',
        pace: 'balanced',
        paceReason: null,
      })
      ctx.channelSessions.clear()
      if (now) ctx.channelSessions.add('s-1')
      const started = await ctx.suggestions.start(card.id, {})
      await started.done
      ctx.channelSessions.clear()
      return ctx.startedFrom.at(-1)?.channel
    }
    expect(await start(true, false)).toBe(true)
    expect(await start(false, true)).toBe(true)
    expect(await start(false, false)).toBe(false)
  })

  it('refuses very_large suggestions (and omitted legacy reason) in a session after Do it here, even for another workflow', async () => {
    const ctx = await setupSuggestions()
    const caller = { sessionId: 's-1', project: '/repo', subagent: false }
    const d1 = await ctx.suggestions.draft('s-1', FLOW_V1)
    const d2 = await ctx.suggestions.draft('s-1', FLOW_V2)
    if (!('draftId' in d1) || !('draftId' in d2)) throw new Error('Drafts should parse')

    const first = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Big rewrite',
      title: 'Rewrite',
      reason: 'very_large',
    })
    await ctx.suggestions.decline(first.id)

    const refusedExplicit = await ctx.tools.call(caller, SUGGEST_WORKFLOW_TOOL, {
      workflow_id: d2.draftId,
      task: 'Another big task',
      reason: 'very_large',
    })
    expect(refusedExplicit.isError).toBe(true)
    expect(refusedExplicit.structuredContent).toMatchObject({ code: 'not_allowed' })

    const refusedLegacy = await ctx.tools.call(caller, SUGGEST_WORKFLOW_TOOL, {
      workflow_id: d2.draftId,
      task: 'Legacy caller without reason',
    })
    expect(refusedLegacy.isError).toBe(true)
    expect(refusedLegacy.structuredContent).toMatchObject({ code: 'not_allowed' })
  })

  it('allows user_asked workflow suggestions in a session even after Do it here', async () => {
    const ctx = await setupSuggestions()
    const caller = { sessionId: 's-1', project: '/repo', subagent: false }
    const d1 = await ctx.suggestions.draft('s-1', FLOW_V1)
    if (!('draftId' in d1)) throw new Error('Draft should parse')

    const first = await ctx.suggestions.suggest('s-1', {
      workflowId: d1.draftId,
      task: 'Big rewrite',
      title: 'Rewrite',
      reason: 'very_large',
    })
    await ctx.suggestions.decline(first.id)

    const allowed = await ctx.tools.call(caller, SUGGEST_WORKFLOW_TOOL, {
      workflow_id: d1.draftId,
      task: 'User explicitly asked for a workflow',
      reason: 'user_asked',
    })
    expect(allowed.isError).toBeUndefined()
    expect(allowed.structuredContent).toMatchObject({
      suggestion: { workflow_id: d1.draftId },
    })
  })
})
