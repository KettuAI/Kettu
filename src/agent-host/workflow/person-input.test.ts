// Regression tests for #13010: preserving pending retry userInput (text, choice, attachments)
// when selecting a branch on a waiting manual (`by: you`) step, while allowing explicit replacement
// or clearing and avoiding re-materializing released retry attachments.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { StepInputAttachment } from '@shared/workflow'
import { TaskEngine, type TaskEngineDeps, type TaskStepStart } from './engine'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import type { TaskRecord } from './model'
import type { WorkflowAgent } from './picks'
import { combinePersonTriggerAttachments, resolvePersonTriggerInput } from './person-input'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const MULTI_EXIT_MANUAL = `format: 2
name: Brief and work
short_name: Brief
description: Gather brief and do work.
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Provide brief instructions.
    input:
      required: false
      allow_attachments: true
    branches:
      - label: Continue
        to: work
      - label: Skip
        end: done
  - id: work
    name: Work
    mode: auto
    prompt: Do the work.
    next: done
`

function makeAgent(id: AgentId): WorkflowAgent {
  return {
    id,
    name: id,
    harness: 'claude-code',
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Plan' },
    apiKey: false,
    kettu: true,
    models: [{ value: 'sonnet', name: 'Sonnet', note: null, efforts: ['low', 'high'] }],
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function createEngineHarness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-person-retry-'))
  dirs.push(dir)
  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({ kind: 'file', name: 'brief.yaml', text: MULTI_EXIT_MANUAL })
  await library.approve(entry.id, entry.hash)

  const store = new Map<string, TaskRecord>()
  const created: TaskStepStart[] = []
  const sent: { sessionId: string; text: string }[] = []
  const liveSessions = new Set<string>()
  const activeUploads = new Map<string, { path: string; mimeType: string | null }>([
    ['att-retry-1', { path: path.join(dir, 'durable-spec.md'), mimeType: 'text/markdown' }],
    ['att-new-2', { path: path.join(dir, 'durable-extra.md'), mimeType: 'text/markdown' }],
  ])
  const materializedCalls: string[] = []
  const releasedCalls: string[][] = []
  let seq = 0
  let ids = 0

  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        store.set(task.id, structuredClone(task))
        return null
      },
      all: async () => [...store.values()].map((task) => structuredClone(task)),
      remove: async (taskId) => {
        store.delete(taskId)
        return null
      },
    },
    library,
    sessions: {
      createStep: async (params) => {
        created.push(params)
        const id = `s${++seq}`
        liveSessions.add(id)
        engine.sessionCreated(id, params.task)
        return { id } as SessionSummary
      },
      send: async (sessionId, text) => {
        sent.push({ sessionId, text })
      },
      cancel: async () => {},
      withdrawPending: () => {},
      delete: async (sessionId) => {
        liveSessions.delete(sessionId)
      },
      has: (sessionId) => liveSessions.has(sessionId),
      updateTaskMeta: () => {},
    },
    worktrees: {
      create: async (_project, request) => ({
        path: `/wt/${request.branch ?? 'task'}`,
        branch: request.branch ?? 'kettu/task',
        base: request.base,
        baseOid: 'c0ffee',
      }),
      inspect: async () => {
        throw new Error('Not inspected')
      },
      remove: async () => ({ removed: true }),
    },
    titleTask: async () => null,
    git: {
      isRepo: async () => true,
      head: async () => 'c0ffee',
      uncommitted: async () => [],
      merging: async () => false,
      conflicts: async () => [],
      merge: async () => ({ merged: true, conflicts: [], error: null }),
      abortMerge: async () => {},
      contains: async () => false,
      snapshot: async () => 'before',
      changedSince: async () => [],
    },
    documents: {
      written: async () => ({ ok: false, why: 'not_written' }),
      openComments: async () => [],
      createFromRemote: async (input) => ({
        artifactId: 'doc-1',
        version: 1,
        title: input.title,
      }),
    },
    attachments: {
      materialize: async (id) => {
        materializedCalls.push(id)
        const found = activeUploads.get(id)
        if (!found) throw new Error(`Attachment ${id} already released`)
        return found
      },
      release: async (idsToRelease) => {
        releasedCalls.push([...idsToRelease])
        for (const id of idsToRelease) activeUploads.delete(id)
      },
    },
    resolveProject: async (value) => value,
    agents: () => [makeAgent('claude-code')],
    optionsOf: () => ({}),
    pickOf: (agentId) => ({ agentId, model: 'sonnet', effort: null }),
    events: {
      changed: () => {},
      removed: () => {},
      attention: () => {},
      ended: () => {},
      sessionBound: () => {},
    },
    defaultStepAgent: () => ({ mode: 'auto' }),
    roleHint: async () => null,
    exists: async () => false,
    pullRequests: () => [],
    log: () => {},
    now: () => 1_000,
    random: () => (++ids).toString(16).padStart(12, '0'),
  }

  const engine = new TaskEngine(deps)
  await engine.load()
  return {
    engine,
    workflowId: entry.id,
    created,
    sent,
    materializedCalls,
    releasedCalls,
    dir,
  }
}

describe('resolvePersonTriggerInput pure helper (#13010)', () => {
  const pendingAtt: StepInputAttachment = {
    kind: 'file',
    name: 'spec.md',
    path: '/durable/spec.md',
    attachmentId: 'att-1',
  }
  const newAtt: StepInputAttachment = {
    kind: 'file',
    name: 'extra.md',
    attachmentId: 'att-2',
  }

  it('preserves pending text, choice, and attachments when triggerInput omits them', () => {
    const resolved = resolvePersonTriggerInput(
      { text: 'Use blue header', choice: 'Desktop', at: 1, attachments: [pendingAtt] },
      {},
    )
    expect(resolved.text).toBe('Use blue header')
    expect(resolved.choice).toBe('Desktop')
    expect(resolved.preservedAttachments).toEqual([pendingAtt])
    expect(resolved.newAttachments).toEqual([])
    expect(combinePersonTriggerAttachments(resolved, [])).toEqual([pendingAtt])
  })

  it('allows explicit replacement and explicit clearing', () => {
    const replaced = resolvePersonTriggerInput(
      { text: 'Old text', choice: 'A', at: 1, attachments: [pendingAtt] },
      { text: 'New text', choice: 'B', attachments: [pendingAtt, newAtt] },
    )
    expect(replaced.text).toBe('New text')
    expect(replaced.choice).toBe('B')
    expect(replaced.preservedAttachments).toEqual([pendingAtt])
    expect(replaced.newAttachments).toEqual([newAtt])
    expect(
      combinePersonTriggerAttachments(replaced, [{ ...newAtt, path: '/durable/extra.md' }]),
    ).toEqual([pendingAtt, { ...newAtt, path: '/durable/extra.md' }])

    const cleared = resolvePersonTriggerInput(
      { text: 'Old text', choice: 'A', at: 1, attachments: [pendingAtt] },
      { text: '', choice: '', attachments: [] },
    )
    expect(cleared.text).toBe('')
    expect(cleared.choice).toBeNull()
    expect(cleared.totalAttachmentCount).toBe(0)
    expect(combinePersonTriggerAttachments(cleared, [])).toEqual([])
  })
})

describe('TaskEngine.triggerInput preserves pending retry userInput (#13010)', () => {
  it('passes pending retry text and attachments to a new downstream step when choosing a branch without replacement input', async () => {
    const h = await createEngineHarness()
    const started = await h.engine.start({
      workflowId: h.workflowId,
      projectPath: '/repo',
      text: 'Build landing page',
      agentId: 'claude-code',
      options: {},
    })
    // First choose Skip to end the task.
    await h.engine.triggerInput(started.id, { stepId: 'brief', outcome: 'Skip' })

    // Retry Brief with new text and an uploaded attachment.
    const retried = await h.engine.retriggerStep(started.id, {
      stepId: 'brief',
      text: 'Use a blue header with white text.',
      attachments: [{ kind: 'file', name: 'spec.md', attachmentId: 'att-retry-1' }],
    })
    const round2 = retried.rounds.findLast((r) => r.stepId === 'brief')!
    expect(round2.state).toBe('person')
    expect(round2.userInput?.text).toBe('Use a blue header with white text.')
    expect(round2.userInput?.attachments).toHaveLength(1)
    expect(h.materializedCalls).toEqual(['att-retry-1'])
    expect(h.releasedCalls).toEqual([['att-retry-1']])

    // Choose Continue without supplying replacement text/attachments.
    const afterBranch = await h.engine.triggerInput(started.id, {
      stepId: 'brief',
      roundId: round2.id,
      outcome: 'Continue',
    })
    await settle()

    const doneRound2 = afterBranch.rounds.find((r) => r.id === round2.id)!
    expect(doneRound2.state).toBe('done')
    expect(doneRound2.note).toBe('Use a blue header with white text.')
    expect(doneRound2.userInput?.text).toBe('Use a blue header with white text.')
    expect(doneRound2.userInput?.attachments).toHaveLength(1)
    expect(doneRound2.userInput?.attachments?.[0]?.path).toContain('durable-spec.md')

    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.prompt).toContain('Use a blue header with white text.')
    expect(h.created[0]!.prompt).toContain('durable-spec.md')
    // Must not re-materialize the already-released upload ID.
    expect(h.materializedCalls).toEqual(['att-retry-1'])
  })

  it('passes pending retry text to a reused downstream session and supports echoed attachments plus explicit clear', async () => {
    const h = await createEngineHarness()
    const started = await h.engine.start({
      workflowId: h.workflowId,
      projectPath: '/repo',
      text: 'Build landing page',
      agentId: 'claude-code',
      options: {},
    })
    await h.engine.triggerInput(started.id, {
      stepId: 'brief',
      outcome: 'Continue',
      text: 'Initial brief',
    })
    await settle()
    expect(h.created).toHaveLength(1)

    // Complete Work round 1 so its session can be reused on retry.
    const workSessionId = 's1'
    const reported1 = await h.engine.report(workSessionId, {
      outcome: 'Done',
      note: 'Finished v1',
      artifactId: null,
    })
    expect(reported1.accepted).toBe(true)
    await settle()

    // Retry Brief with text + attachment, then echo the pending attachment + add a second one
    // (matching PersonCard submission after prefill).
    const retried = await h.engine.retriggerStep(started.id, {
      stepId: 'brief',
      text: 'Use a blue header with white text.',
      attachments: [{ kind: 'file', name: 'spec.md', attachmentId: 'att-retry-1' }],
    })
    const round2 = retried.rounds.findLast((r) => r.stepId === 'brief')!
    const preservedAtt = round2.userInput!.attachments![0]!

    await h.engine.triggerInput(started.id, {
      stepId: 'brief',
      roundId: round2.id,
      outcome: 'Continue',
      text: 'Use a blue header with white text.',
      attachments: [preservedAtt, { kind: 'file', name: 'extra.md', attachmentId: 'att-new-2' }],
    })
    await settle()

    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.sessionId).toBe(workSessionId)
    expect(h.sent[0]!.text).toContain('Use a blue header with white text.')
    expect(h.sent[0]!.text).toContain('durable-spec.md')
    expect(h.sent[0]!.text).toContain('durable-extra.md')
    // Only materialized att-retry-1 once and att-new-2 once.
    expect(h.materializedCalls).toEqual(['att-retry-1', 'att-new-2'])

    // Now retry Brief again and explicitly clear text and attachments.
    const reported2 = await h.engine.report(workSessionId, {
      outcome: 'Done',
      note: 'Finished v2',
      artifactId: null,
    })
    expect(reported2.accepted).toBe(true)
    await settle()
    const retriedAgain = await h.engine.retriggerStep(started.id, {
      stepId: 'brief',
      text: 'Temporary instruction to clear',
    })
    const round3 = retriedAgain.rounds.findLast((r) => r.stepId === 'brief')!
    const clearedView = await h.engine.triggerInput(started.id, {
      stepId: 'brief',
      roundId: round3.id,
      outcome: 'Continue',
      text: '',
      attachments: [],
    })
    await settle()

    const doneRound3 = clearedView.rounds.find((r) => r.id === round3.id)!
    expect(doneRound3.note).toBeNull()
    expect(doneRound3.userInput?.text).toBeNull()
    expect(doneRound3.userInput?.attachments).toBeUndefined()
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.text).not.toContain('Temporary instruction to clear')
  })
})
