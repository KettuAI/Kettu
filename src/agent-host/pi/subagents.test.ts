// Unit tests for `pi-subagents` public RPC protocol parsing, node projection/collapsing,
// local `.jsonl` resolution & security containment, fork prefix deduplication, and inspect mapping.

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { newTurnScope, type MapperContext } from '../session-updates'
import type { PiEntry, PiUiRequest } from './protocol'
import { folderName, listSessionFiles, validateSubagentSessionFile } from './session-files'
import {
  buildInspectRpcCommand,
  classifySubagentWidget,
  filterForkedSubagentEntries,
  formatInspectFinalOutput,
  isMachineSubagentTitle,
  mapInspectReplyToOutput,
  parseAsyncStatusSnapshot,
  parseInspectReply,
  parsePiSubagentSessionId,
  parseSubagentNotifyRuns,
  PiSubagentRegistry,
  piSubagentSessionId,
  prepareSubagentBranchEntries,
  projectAsyncSnapshot,
  resolveSubagentSessionFile,
  SUBAGENT_ASYNC_PREFIX,
  SUBAGENT_ASYNC_WIDGET_KEY,
  SUBAGENT_INSPECT_PREFIX,
  SUBAGENT_INSPECT_WIDGET_KEY,
  subagentTitleRepairPatch,
} from './subagents'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-subagents-'))
  tempDirs.push(dir)
  return dir
}

function makeCtx(thread?: ThreadState): { thread: ThreadState; ctx: () => MapperContext } {
  const state =
    thread ??
    threadFromSnapshot({
      session: {
        id: 'sub-1',
        agentId: 'pi',
        projectPath: '/repo',
        acpSessionId: 'pi-subagent:parent-1:sub-1',
        title: 'Subagent',
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        config: [],
        commands: [],
        usage: null,
        error: null,
        turnStartedAt: null,
        turnStartUsed: null,
        parentId: 'parent-1',
        origin: 'subagent',
        subagent: {
          description: null,
          canCancel: false,
          stateKnown: true,
          stopReason: null,
        },
        routine: null,
        queue: [],
        queuePaused: false,
      },
      entries: [],
      seq: 0,
    })
  let seq = 0
  const scope = newTurnScope()
  return {
    get thread() {
      return state
    },
    ctx: () => ({
      thread: state,
      replaying: false,
      cancelling: false,
      scope,
      now: 1000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    }),
  }
}

const SAMPLE_ASYNC_SNAPSHOT = {
  kind: 'pi-subagents.async-status-snapshot',
  version: 1,
  generatedAt: 1797157276739,
  caps: {
    maxRuns: 20,
    maxChildrenPerNode: 8,
    maxDepth: 3,
    maxStringLength: 160,
    maxSerializedBytes: 32768,
  },
  omitted: { runs: 0, children: 0, byteLimitExceeded: false },
  runs: [
    {
      id: 'wf-09e8d7c6',
      kind: 'workflow',
      label: 'worker, reviewer',
      state: 'running',
      startedAt: 1797150100000,
      updatedAt: 1797150145000,
      children: [
        {
          id: 'impl',
          kind: 'step',
          label: 'Implement cache fix',
          state: 'complete',
          startedAt: 1797150100000,
          updatedAt: 1797150130000,
          endedAt: 1797150130000,
          activity: { turnCount: 4, toolCount: 11 },
          agent: 'worker',
          model: 'openai-codex/gpt-5.6-luna',
          thinking: 'high',
        },
        {
          id: 'review',
          kind: 'step',
          label: 'Review diff',
          state: 'running',
          startedAt: 1797150131000,
          updatedAt: 1797150145000,
          activity: {
            currentTool: 'grep',
            lastActivityAt: 1797150145000,
            turnCount: 1,
            toolCount: 3,
          },
          agent: 'reviewer',
          model: 'anthropic/claude-opus-4-8',
          thinking: 'high',
          children: [
            {
              id: 'nested-3333cccc',
              kind: 'subagent',
              label: 'scout',
              state: 'running',
              startedAt: 1797150138000,
              updatedAt: 1797150144000,
              activity: { currentTool: 'read', turnCount: 1, toolCount: 2 },
            },
          ],
        },
        {
          id: 'ci',
          kind: 'host-step',
          label: 'npm test',
          state: 'running',
          updatedAt: 1797150140000,
          hostStep: { kind: 'command', state: 'running' },
        },
      ],
    },
    {
      id: 'run-01a2b3c4',
      kind: 'subagent',
      label: 'scout',
      state: 'running',
      startedAt: 1797150000000,
      updatedAt: 1797150012500,
      children: [
        {
          id: 'run-01a2b3c4',
          kind: 'step',
          label: 'Map auth flow',
          state: 'running',
          startedAt: 1797150000000,
          updatedAt: 1797150012500,
          activity: {
            currentTool: 'read',
            lastActivityAt: 1797150012500,
            currentToolStartedAt: 1797150011200,
            turnCount: 2,
            toolCount: 5,
          },
          progressText: 'Located token refresh handlers in src/auth/',
          agent: 'scout',
          model: 'anthropic/claude-sonnet-4',
          thinking: 'medium',
        },
      ],
    },
  ],
}

describe('pi-subagents widget classification and parsing', () => {
  it('classifies async and inspect widgets (payload + retract) while leaving ordinary widgets alone', () => {
    const req = (widgetKey: string, widgetLines?: unknown): PiUiRequest => ({
      type: 'extension_ui_request',
      id: 'u1',
      method: 'setWidget',
      widgetKey,
      ...(widgetLines !== undefined ? { widgetLines } : {}),
    })
    expect(
      classifySubagentWidget(req(SUBAGENT_ASYNC_WIDGET_KEY, [`${SUBAGENT_ASYNC_PREFIX}{}`])),
    ).toBe('async')
    expect(classifySubagentWidget(req(SUBAGENT_ASYNC_WIDGET_KEY))).toBe('async')
    expect(
      classifySubagentWidget(req(SUBAGENT_INSPECT_WIDGET_KEY, [`${SUBAGENT_INSPECT_PREFIX}{}`])),
    ).toBe('inspect')
    expect(classifySubagentWidget(req(SUBAGENT_INSPECT_WIDGET_KEY))).toBe('inspect')
    expect(classifySubagentWidget(req('custom-widget', ['hello world']))).toBeNull()
    expect(classifySubagentWidget(req(SUBAGENT_ASYNC_WIDGET_KEY, ['plain status line']))).toBeNull()
  })

  it('parses valid v1 async snapshots and fail-safely ignores malformed or oversized payloads', () => {
    const parsed = parseAsyncStatusSnapshot([
      `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify(SAMPLE_ASYNC_SNAPSHOT)}`,
    ])
    expect(parsed).not.toBeNull()
    expect(parsed!.runs).toHaveLength(2)
    expect(parseAsyncStatusSnapshot([`${SUBAGENT_ASYNC_PREFIX}{broken json`])).toBeNull()
    expect(
      parseAsyncStatusSnapshot([
        `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({ kind: 'wrong', version: 1, runs: [] })}`,
      ]),
    ).toBeNull()
    expect(parseAsyncStatusSnapshot([`${SUBAGENT_ASYNC_PREFIX}${'x'.repeat(70_000)}`])).toBeNull()
  })

  it('round-trips self-describing Pi subagent session IDs safely', () => {
    const parent = '019d0000-0000-7000-8000-000000000001'
    const single = piSubagentSessionId(parent, ['run-01a2b3c4'])
    expect(parsePiSubagentSessionId(single)).toEqual({
      parentSessionId: parent,
      asyncId: 'run-01a2b3c4',
      segments: ['run-01a2b3c4'],
    })

    const nested = piSubagentSessionId(parent, ['wf-09e8d7c6', 'review', 'nested-3333cccc'])
    expect(parsePiSubagentSessionId(nested)).toEqual({
      parentSessionId: parent,
      asyncId: 'wf-09e8d7c6',
      childId: 'nested-3333cccc',
      segments: ['wf-09e8d7c6', 'review', 'nested-3333cccc'],
    })

    expect(parsePiSubagentSessionId(parent)).toBeNull()
    expect(parsePiSubagentSessionId('pi-subagent:')).toBeNull()
  })
})

describe('pi-subagents projection, collapsing, and diffing', () => {
  it('collapses single-subagent wrapper, folds host-step into workflow description, and preserves nested children', () => {
    const snapshot = parseAsyncStatusSnapshot([
      `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify(SAMPLE_ASYNC_SNAPSHOT)}`,
    ])!
    const parentId = 'parent-1'
    const nodes = projectAsyncSnapshot(parentId, snapshot)

    // Expect 5 nodes: workflow, impl, review, nested-3333cccc, and collapsed single run-01a2b3c4
    // (host-step `ci` is folded into workflow description; single subagent wrapper is NOT duplicated).
    expect(nodes.map((n) => n.sessionId)).toEqual([
      piSubagentSessionId(parentId, ['wf-09e8d7c6']),
      piSubagentSessionId(parentId, ['wf-09e8d7c6', 'impl']),
      piSubagentSessionId(parentId, ['wf-09e8d7c6', 'review']),
      piSubagentSessionId(parentId, ['wf-09e8d7c6', 'review', 'nested-3333cccc']),
      piSubagentSessionId(parentId, ['run-01a2b3c4']),
    ])

    const wf = nodes[0]!
    expect(wf.title).toBe('worker, reviewer')
    expect(wf.description).toContain('npm test (running)')
    expect(wf.state).toEqual({ kind: 'running' })

    const impl = nodes[1]!
    expect(impl.parentSessionId).toBe(wf.sessionId)
    expect(impl.title).toBe('Implement cache fix')
    expect(impl.model).toBe('openai-codex/gpt-5.6-luna (high)')
    expect(impl.state).toEqual({ kind: 'idle', stopReason: 'end_turn', error: null, tokens: null })

    const review = nodes[2]!
    expect(review.title).toBe('Review diff')
    expect(review.model).toBe('anthropic/claude-opus-4-8 (high)')
    expect(review.description).toBe('reviewer · grep')

    const nested = nodes[3]!
    expect(nested.parentSessionId).toBe(review.sessionId)
    expect(nested.title).toBe('scout')
    expect(nested.description).toBe('read')

    const single = nodes[4]!
    expect(single.parentSessionId).toBe(parentId)
    expect(single.title).toBe('Map auth flow')
    expect(single.description).toBe('Located token refresh handlers in src/auth/')
    expect(single.model).toBe('anthropic/claude-sonnet-4 (medium)')
  })

  it('diffs snapshots and reconciles workflow + single subagent-notify without duplicates', () => {
    const parentId = 'parent-1'
    const registry = new PiSubagentRegistry(parentId)
    const snapshot = parseAsyncStatusSnapshot([
      `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify(SAMPLE_ASYNC_SNAPSHOT)}`,
    ])!

    const first = registry.applySnapshot(snapshot)
    expect(first.hasActive).toBe(true)
    expect(first.diffs).toHaveLength(5)
    expect(first.diffs.every((d) => d.effect?.canCancel === false)).toBe(true)

    // Re-applying identical snapshot produces zero diffs.
    const second = registry.applySnapshot(snapshot)
    expect(second.diffs).toHaveLength(0)

    // Reconcile single subagent-notify (recording sessionValue + terminal state).
    const singleRuns = parseSubagentNotifyRuns({
      runs: [
        {
          agent: 'scout',
          status: 'completed',
          source: 'async',
          runId: 'run-01a2b3c4',
          sessionValue: '/tmp/sessions/parent/run-01a2b3c4/run-0/session.jsonl',
        },
      ],
    })
    const singleDiffs = registry.applyNotify(singleRuns)
    expect(singleDiffs).toHaveLength(1)
    expect(singleDiffs[0]!.transitionedToTerminal).toBe(true)
    expect(singleDiffs[0]!.effect?.state).toEqual({
      kind: 'idle',
      stopReason: 'end_turn',
      error: null,
      tokens: null,
    })
    expect(registry.get(piSubagentSessionId(parentId, ['run-01a2b3c4']))?.sessionFile).toBe(
      '/tmp/sessions/parent/run-01a2b3c4/run-0/session.jsonl',
    )

    // Reconcile workflow subagent-notify matching `workflowKey` -> same child IDs, storing `childRunId`.
    const wfRuns = parseSubagentNotifyRuns({
      runs: [
        {
          agent: 'workflow',
          status: 'completed',
          source: 'async',
          runId: 'wf-09e8d7c6',
          workflowRunId: 'wf-09e8d7c6',
          childRuns: [
            { runId: 'child-1111aaaa', workflowKey: 'impl', agent: 'worker', status: 'completed' },
            {
              runId: 'child-2222bbbb',
              workflowKey: 'review',
              agent: 'reviewer',
              status: 'completed',
            },
          ],
        },
      ],
    })
    const wfDiffs = registry.applyNotify(wfRuns)
    expect(wfDiffs.map((d) => d.sessionId)).toEqual([
      piSubagentSessionId(parentId, ['wf-09e8d7c6']),
      piSubagentSessionId(parentId, ['wf-09e8d7c6', 'review']),
    ])
    expect(registry.get(piSubagentSessionId(parentId, ['wf-09e8d7c6', 'impl']))?.childRunId).toBe(
      'child-1111aaaa',
    )
    expect(registry.get(piSubagentSessionId(parentId, ['wf-09e8d7c6', 'review']))?.childRunId).toBe(
      'child-2222bbbb',
    )
  })
})

describe('local .jsonl resolution, security containment, and fork prefix deduplication', () => {
  it('resolves fresh and fork subagent files, rejects symlink escapes, and keeps listSessionFiles clean', async () => {
    const root = await makeTempDir()
    const sessionsDir = path.join(root, 'sessions')
    const cwd = path.join(root, 'demo-app')
    await mkdir(cwd, { recursive: true })
    const cwdDir = path.join(sessionsDir, folderName(cwd))
    const parentId = '019d0000-0000-7000-8000-000000000001'
    const parentFile = path.join(cwdDir, `2026-12-13T09-00-00-000Z_${parentId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    await mkdir(cwdDir, { recursive: true })
    await writeFile(
      parentFile,
      `${JSON.stringify({ type: 'session', version: 3, id: parentId, cwd })}\n`,
    )

    // Fresh subagent file.
    const freshFile = path.join(parentBase, 'run-01a2b3c4', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(freshFile), { recursive: true })
    await writeFile(
      freshFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'child-fresh-1', cwd, parentSession: parentFile })}\n`,
    )

    // Fork subagent file.
    const forkFile = path.join(
      parentBase,
      'forks',
      'run-fork-1',
      '2026-12-13T09-01-00-000Z_child-fork-1.jsonl',
    )
    await mkdir(path.dirname(forkFile), { recursive: true })
    await writeFile(
      forkFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'child-fork-1', cwd, parentSession: parentFile })}\n`,
    )

    // Symlink escape pointing outside trusted sessions root.
    const outsideFile = path.join(root, 'outside.jsonl')
    await writeFile(
      outsideFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'evil', cwd, parentSession: parentFile })}\n`,
    )
    const escapeLink = path.join(parentBase, 'escape', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(escapeLink), { recursive: true })
    await symlink(outsideFile, escapeLink)

    // Foreign parentSession file inside sessions dir.
    const foreignFile = path.join(parentBase, 'run-foreign', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(foreignFile), { recursive: true })
    await writeFile(
      foreignFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'foreign', cwd, parentSession: path.join(cwdDir, 'other-parent.jsonl') })}\n`,
    )

    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const freshResolved = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots: [sessionsDir],
      platform,
      asyncId: 'run-01a2b3c4',
    })
    expect(freshResolved?.isFork).toBe(false)
    expect(freshResolved?.realFile.endsWith('run-0/session.jsonl')).toBe(true)

    const forkResolved = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots: [sessionsDir],
      platform,
      asyncId: 'run-fork-1',
    })
    expect(forkResolved?.isFork).toBe(true)
    expect(forkResolved?.realFile.endsWith('child-fork-1.jsonl')).toBe(true)

    // Symlink escape and foreign parentSession are both rejected.
    expect(
      await validateSubagentSessionFile(escapeLink, [sessionsDir], platform, parentFile),
    ).toBeNull()
    expect(
      await validateSubagentSessionFile(foreignFile, [sessionsDir], platform, parentFile),
    ).toBeNull()

    // listSessionFiles stays non-recursive and never lists subagent files as top-level sessions.
    const listed = await listSessionFiles(
      { sessions: sessionsDir, adapterMap: path.join(root, 'none.json') },
      cwd,
    )
    expect(listed.map((s) => s.sessionId)).toEqual([parentId])
  })

  it('prioritizes nested child paths and never falls back to the outer task file when childId is set (#5742)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-nested-subagent-'))
    tempDirs.push(root)
    const sessionsDir = path.join(root, 'sessions')
    const cwd = path.join(root, 'repo')
    const cwdDir = path.join(sessionsDir, folderName(cwd))
    await mkdir(cwdDir, { recursive: true })

    const parentId = 'parent-nested-1'
    const parentFile = path.join(cwdDir, `2026-12-14T09-00-00-000Z_${parentId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    await writeFile(
      parentFile,
      `${JSON.stringify({ type: 'session', version: 3, id: parentId, cwd })}\n`,
    )

    const outerFile = path.join(parentBase, 'outer', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(outerFile), { recursive: true })
    await writeFile(
      outerFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'outer-run', cwd, parentSession: parentFile })}\n`,
    )

    const innerFile = path.join(parentBase, 'outer', 'inner', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(innerFile), { recursive: true })
    await writeFile(
      innerFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'inner-run', cwd, parentSession: parentFile })}\n`,
    )

    const childOwnRunFile = path.join(parentBase, 'child-run-99', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(childOwnRunFile), { recursive: true })
    await writeFile(
      childOwnRunFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'child-own-run', cwd, parentSession: parentFile })}\n`,
    )

    const platform = process.platform as 'darwin' | 'linux' | 'win32'

    // Both outer and nested child files exist: nested child resolves to its own file, not outer.
    const nested = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots: [sessionsDir],
      platform,
      asyncId: 'outer',
      childId: 'inner',
      segments: ['outer', 'inner'],
    })
    expect(nested?.realFile).toBe(await realpath(innerFile))

    // Missing nested child file must return null rather than hijacking the outer task's file.
    const missingChild = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots: [sessionsDir],
      platform,
      asyncId: 'outer',
      childId: 'other-missing',
      segments: ['outer', 'other-missing'],
    })
    expect(missingChild).toBeNull()

    // Child with its own run ID under parentBase resolves to childRunId, never outer.
    const byChildRunId = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots: [sessionsDir],
      platform,
      asyncId: 'outer',
      childId: 'step-a',
      childRunId: 'child-run-99',
      segments: ['outer', 'step-a'],
    })
    expect(byChildRunId?.realFile).toBe(await realpath(childOwnRunFile))
  })

  it('deduplicates inherited parent entries on fork subagents by shared entry ID and marker fallback', () => {
    const entries: PiEntry[] = [
      { type: 'model_change', id: 'm1', parentId: null },
      {
        type: 'message',
        id: 'p_u1',
        parentId: 'm1',
        message: { role: 'user', content: 'Parent prompt 1' },
      },
      {
        type: 'message',
        id: 'p_a1',
        parentId: 'p_u1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Parent reply 1' }] },
      },
      {
        type: 'message',
        id: 'c_u1',
        parentId: 'p_a1',
        message: {
          role: 'user',
          content: '<subagent_instructions>Inspect cache</subagent_instructions>\nCheck store.ts',
        },
      },
      {
        type: 'message',
        id: 'c_a1',
        parentId: 'c_u1',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: 'Checked store.ts.' }],
        },
      },
    ]

    // Authoritative parent ID deduplication.
    const byIds = prepareSubagentBranchEntries(
      entries,
      'c_a1',
      new Set(['m1', 'p_u1', 'p_a1']),
      true,
    )
    expect(byIds.skippedParentCount).toBe(3)
    expect(byIds.entries.map((e) => e.id)).toEqual(['c_u1', 'c_a1'])
    expect(byIds.model).toBe('anthropic/claude-sonnet-4')

    // Fallback when parent entry IDs are unavailable: uses `<subagent_instructions>` boundary.
    const byMarker = filterForkedSubagentEntries(entries, new Set(), true)
    expect(byMarker.skippedParentCount).toBe(3)
    expect(byMarker.entries.map((e) => e.id)).toEqual(['c_u1', 'c_a1'])
  })

  it('strips internal session_info entries from subagent branches without breaking parent chains (#5856)', () => {
    const entries: PiEntry[] = [
      { type: 'model_change', id: 'm1', parentId: null },
      {
        type: 'message',
        id: 'p_u1',
        parentId: 'm1',
        message: { role: 'user', content: 'Parent prompt' },
      },
      {
        type: 'session_info',
        id: 'c_info',
        parentId: 'p_u1',
        name: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
      },
      {
        type: 'message',
        id: 'c_u1',
        parentId: 'c_info',
        message: { role: 'user', content: 'Run check' },
      },
      {
        type: 'message',
        id: 'c_a1',
        parentId: 'c_u1',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          content: [{ type: 'text', text: 'Done.' }],
        },
      },
      {
        type: 'session_info',
        id: 'c_info_2',
        parentId: 'c_a1',
        name: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
      },
    ]

    // Forked branch: parent prefix skipped, session_info stripped, branch chain intact via c_info_2 leaf.
    const forked = prepareSubagentBranchEntries(entries, 'c_info_2', new Set(['m1', 'p_u1']), true)
    expect(forked.skippedParentCount).toBe(2)
    expect(forked.entries.map((e) => e.id)).toEqual(['c_u1', 'c_a1'])
    expect(forked.model).toBe('anthropic/claude-sonnet-4')

    // Standalone (fresh) subagent entries: session_info stripped even with empty parentEntryIds.
    const freshEntries: PiEntry[] = [
      {
        type: 'session_info',
        id: 'f_info',
        parentId: null,
        name: 'subagent-scout-1234abcd-5678-4abc-9def-0123456789ab',
      },
      {
        type: 'message',
        id: 'f_u1',
        parentId: 'f_info',
        message: { role: 'user', content: 'Inspect repo' },
      },
    ]
    const fresh = prepareSubagentBranchEntries(freshEntries, 'f_u1', new Set(), false)
    expect(fresh.skippedParentCount).toBe(0)
    expect(fresh.entries.map((e) => e.id)).toEqual(['f_u1'])
  })

  it('ignores machine-generated subagent-<agent>-<uuid> titles and repairs leaked titles (#5856)', () => {
    expect(isMachineSubagentTitle('subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001')).toBe(
      true,
    )
    expect(isMachineSubagentTitle('subagent-code_reviewer.v2-01a2b3c4-9999-4000')).toBe(true)
    expect(isMachineSubagentTitle('delegate')).toBe(false)
    expect(isMachineSubagentTitle('subagent-review')).toBe(false)
    expect(isMachineSubagentTitle(null)).toBe(false)

    // Snapshot with machine-generated label falls back to clean agent name without duplicating description.
    const snapshot = parseAsyncStatusSnapshot([
      `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
        kind: 'pi-subagents.async-status-snapshot',
        version: 1,
        runs: [
          {
            id: 'run-clean-1',
            kind: 'subagent',
            label: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
            agent: 'delegate',
            state: 'running',
            children: [],
          },
        ],
      })}`,
    ])!
    const projected = projectAsyncSnapshot('parent-1', snapshot)
    expect(projected[0]!.title).toBe('delegate')
    expect(projected[0]!.description).toBeNull()

    // Repair helper replaces a previously leaked title and ignores clean titles.
    const leaked = makeCtx()
    const pollutedThread = applyPatches(leaked.thread, [
      {
        op: 'session.update',
        changes: { title: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001' },
      },
    ])
    const repairOut = subagentTitleRepairPatch(makeCtx(pollutedThread).ctx(), 'delegate')
    expect(repairOut.patches).toEqual([{ op: 'session.update', changes: { title: 'delegate' } }])

    const cleanOut = subagentTitleRepairPatch(makeCtx().ctx(), 'delegate')
    expect(cleanOut.patches).toEqual([])
  })
})

describe('/subagents-inspect-rpc command validation and reply mapping', () => {
  it('validates command tokens and maps inspect replies idempotently without duplicating entries', () => {
    expect(buildInspectRpcCommand('req_01', 'wf-09e8d7c6', 'review', 100)).toBe(
      '/subagents-inspect-rpc req_01 wf-09e8d7c6 review --lines 100',
    )
    expect(buildInspectRpcCommand('req_01', 'bad id\nrm -rf', undefined, 100)).toBeNull()

    const reply = parseInspectReply([
      `${SUBAGENT_INSPECT_PREFIX}${JSON.stringify({
        kind: 'pi-subagents.inspect-reply',
        version: 1,
        requestId: 'req_inspect_01',
        asyncId: 'wf-09e8d7c6',
        childId: 'review',
        status: 'running',
        label: 'Review diff',
        task: 'Review the cache invalidation diff in src/cache/ and report concrete findings.',
        messages: [
          {
            role: 'user',
            kind: 'text',
            text: 'Review the cache invalidation diff in src/cache/ and report concrete findings.',
          },
          { role: 'assistant', kind: 'toolCall', name: 'read', text: 'src/cache/store.ts' },
          {
            role: 'toolResult',
            kind: 'toolResult',
            name: 'read',
            text: 'export class CacheStore { ... }',
          },
          {
            role: 'assistant',
            kind: 'text',
            text: 'Checking edge cases around concurrent eviction.',
          },
        ],
        resolvedModel: { provider: 'anthropic', model: 'claude-opus-4-8' },
      })}`,
    ])!
    expect(reply).not.toBeNull()

    const holder = makeCtx()
    let thread = holder.thread
    const first = mapInspectReplyToOutput(holder.ctx(), 'sub-review', reply)
    expect(first.model).toBe('anthropic/claude-opus-4-8')
    thread = applyPatches(thread, first.output.patches)
    expect(thread.session.subagent?.model).toBe('anthropic/claude-opus-4-8')
    expect(thread.order).toHaveLength(3) // user task + paired read tool + assistant text

    // Re-applying updated reply updates in place without duplicating entries.
    const holder2 = makeCtx(thread)
    const second = mapInspectReplyToOutput(holder2.ctx(), 'sub-review', {
      ...reply,
      finalOutput: 'No blockers found.',
    })
    thread = applyPatches(thread, second.output.patches)
    expect(thread.order).toHaveLength(4)

    // Stale error reply maps to a warning notice without throwing.
    const staleReply = parseInspectReply([
      `${SUBAGENT_INSPECT_PREFIX}${JSON.stringify({
        kind: 'pi-subagents.inspect-reply',
        version: 1,
        requestId: 'req_inspect_02',
        asyncId: 'run-expired01',
        error: {
          code: 'stale',
          message: "Async run 'run-expired01' artifacts are no longer available.",
        },
      })}`,
    ])!
    const errHolder = makeCtx()
    const mappedErr = mapInspectReplyToOutput(errHolder.ctx(), 'sub-expired', staleReply)
    const errThread = applyPatches(errHolder.thread, mappedErr.output.patches)
    expect(errThread.order).toHaveLength(1)
    expect(errThread.byId[errThread.order[0]!]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      description: "Async run 'run-expired01' artifacts are no longer available.",
    })
  })

  it('formats standalone JSON and workflow Return JSON in inspect finalOutput while preserving fallback and Markdown (#5856)', () => {
    // 1. Standalone JSON object and array.
    expect(formatInspectFinalOutput('{"ok":true,"count":2}')).toBe(
      ['```json', '{', '  "ok": true,', '  "count": 2', '}', '```'].join('\n'),
    )
    expect(formatInspectFinalOutput('[{"key":"delegate"},{"key":"scout"}]')).toBe(
      [
        '```json',
        '[',
        '  {',
        '    "key": "delegate"',
        '  },',
        '  {',
        '    "key": "scout"',
        '  }',
        ']',
        '```',
      ].join('\n'),
    )

    // 2. Workflow summary with Return: <JSON> on same line.
    const wfSimple =
      'Workflow completed with 2 child run(s). Return: {"ok":true,"children":[{"key":"delegate"},{"key":"scout"}]}'
    expect(formatInspectFinalOutput(wfSimple)).toBe(
      [
        'Workflow completed with 2 child run(s).',
        '',
        'Return:',
        '',
        '```json',
        '{',
        '  "ok": true,',
        '  "children": [',
        '    {',
        '      "key": "delegate"',
        '    },',
        '    {',
        '      "key": "scout"',
        '    }',
        '  ]',
        '}',
        '```',
      ].join('\n'),
    )

    // 3. Workflow summary with multi-line Return JSON and trailing Emitted:/Trace: sections.
    const wfWithTrailing = [
      'Workflow completed with 2 child run(s).',
      'Return: {',
      '  "ok": true,',
      '  "note": "contains } brace and Emitted: text"',
      '}',
      'Emitted: 2 event(s)',
      'Trace: delegate -> scout',
    ].join('\n')
    expect(formatInspectFinalOutput(wfWithTrailing)).toBe(
      [
        'Workflow completed with 2 child run(s).',
        '',
        'Return:',
        '',
        '```json',
        '{',
        '  "ok": true,',
        '  "note": "contains } brace and Emitted: text"',
        '}',
        '```',
        '',
        'Emitted: 2 event(s)',
        'Trace: delegate -> scout',
      ].join('\n'),
    )

    // 4. Malformed JSON falls back completely untouched.
    const malformedStandalone = '{"ok": true, broken}'
    expect(formatInspectFinalOutput(malformedStandalone)).toBe(malformedStandalone)

    const malformedWorkflow = 'Workflow completed with 2 child run(s). Return: {"ok": true, broken}'
    expect(formatInspectFinalOutput(malformedWorkflow)).toBe(malformedWorkflow)

    const trailingCommaJson =
      'Workflow completed with 2 child run(s). Return: {"ok": true}, {"extra": 2}'
    expect(formatInspectFinalOutput(trailingCommaJson)).toBe(trailingCommaJson)

    // 5. Ordinary Markdown, already-fenced JSON, and JSON scalars pass through untouched.
    const markdown = '## Findings\n\n- No blockers found\n- See `src/cache.ts`'
    expect(formatInspectFinalOutput(markdown)).toBe(markdown)

    const alreadyFenced = [
      'Workflow completed with 2 child run(s).',
      '',
      'Return:',
      '',
      '```json',
      '{"ok": true}',
      '```',
    ].join('\n')
    expect(formatInspectFinalOutput(alreadyFenced)).toBe(alreadyFenced)

    expect(formatInspectFinalOutput('42')).toBe('42')
    expect(formatInspectFinalOutput('"done"')).toBe('"done"')

    // 6. End-to-end mapInspectReplyToOutput emits formatted finalOutput idempotently.
    const wfReply = parseInspectReply([
      `${SUBAGENT_INSPECT_PREFIX}${JSON.stringify({
        kind: 'pi-subagents.inspect-reply',
        version: 1,
        requestId: 'req_wf_5856',
        asyncId: 'wf-5856',
        status: 'completed',
        label: 'delegate, scout',
        messages: [],
        finalOutput: wfWithTrailing,
      })}`,
    ])!
    const h1 = makeCtx()
    const mapped1 = mapInspectReplyToOutput(h1.ctx(), 'sub-wf-5856', wfReply)
    const t1 = applyPatches(h1.thread, mapped1.output.patches)
    expect(t1.order).toEqual(['pi-inspect-final:sub-wf-5856'])
    const entry = t1.byId['pi-inspect-final:sub-wf-5856']
    expect(entry).toMatchObject({
      kind: 'agent',
      markdown: formatInspectFinalOutput(wfWithTrailing),
    })

    // Re-applying identical inspect reply produces zero patches.
    const mapped2 = mapInspectReplyToOutput(makeCtx(t1).ctx(), 'sub-wf-5856', wfReply)
    expect(mapped2.output.patches).toEqual([])
  })
})
