import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RAW_FOLD_CHARS } from '@shared/model-requests'
import { agyFullTranscriptFile, agyTranscriptFile } from '../acp/agy-metrics'
import { AcpMessages, acpModelRequests } from './acp-messages'
import { antigravityModelRequests } from './antigravity'
import type { ModelRequestsReader, RequestsTarget } from './reader'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  )
})

function requestsTarget(acpSessionId: string): RequestsTarget {
  return {
    agentId: 'antigravity',
    cwd: '/tmp/workspace',
    acpSessionId,
    configDir: null,
    parentAcpSessionId: null,
  }
}

async function writeJsonl(file: string, records: Record<string, unknown>[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
}

function recordAcpTurn(store: AcpMessages, sessionId: string, prompt: string, reply: string): void {
  store.add('antigravity', 'out', {
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: prompt }] },
  })
  store.add('antigravity', 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
    },
  })
  store.add('antigravity', 'in', {
    jsonrpc: '2.0',
    id: 1,
    result: { stopReason: 'end_turn' },
  })
}

describe('antigravityModelRequests raw handle routing', () => {
  it('reads multi-range and single-range transcript handles and hydrates full records without invoking fallback', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-raw-transcript-'))
    tempDirs.push(home)
    const sessionId = 'agy-raw-session-1'
    const target = requestsTarget(sessionId)

    const transcriptFile = agyTranscriptFile(sessionId, home)!
    const fullTranscriptFile = agyFullTranscriptFile(sessionId, home)!

    const longThinking = 't'.repeat(RAW_FOLD_CHARS + 200)
    const fullMultiReply = 'full multi-range planner response payload from transcript_full.jsonl'
    const fullSingleThinking = 'full single-range thinking payload from transcript_full.jsonl'

    await writeJsonl(transcriptFile, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-20T10:00:00.000Z',
        content: 'Inspect transcript raw routing',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T10:00:01.000Z',
        model: 'gemini-4-neon',
        input_tokens: 100,
        output_tokens: 40,
        content: 'truncated multi-range reply...',
        truncated_fields: ['content'],
      },
      // Consecutive PLANNER_RESPONSE with no preceding sent records yields a single-range handle.
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T10:00:02.000Z',
        model: 'gemini-4-neon',
        input_tokens: 120,
        output_tokens: 60,
        thinking: longThinking,
        content: 'single-range reply',
        truncated_fields: ['thinking'],
      },
    ])

    await writeJsonl(fullTranscriptFile, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T10:00:01.000Z',
        model: 'gemini-4-neon',
        input_tokens: 100,
        output_tokens: 40,
        content: fullMultiReply,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-20T10:00:02.000Z',
        model: 'gemini-4-neon',
        input_tokens: 120,
        output_tokens: 60,
        thinking: fullSingleThinking,
        content: 'single-range reply',
      },
    ])

    const store = new AcpMessages(() => 1_000)
    recordAcpTurn(store, sessionId, 'ACP prompt', 'ACP reply')
    const acp = acpModelRequests(store)
    const fallbackRaw = vi.fn(acp.raw)
    const fallback: ModelRequestsReader = {
      page: vi.fn(acp.page),
      summary: vi.fn(acp.summary),
      raw: fallbackRaw,
    }

    const reader = antigravityModelRequests({ home, fallback })
    const page = await reader.page(target, null)
    expect(page?.source).toBe('antigravity')
    const [multiReq, singleReq] = page?.turns[0]?.requests ?? []
    expect(multiReq).toBeDefined()
    expect(singleReq).toBeDefined()

    expect(multiReq!.records).toBe(2)
    expect(multiReq!.raw).toMatch(/^tr:\d+-\d+,\d+-\d+$/)
    expect(singleReq!.records).toBe(1)
    expect(singleReq!.raw).toMatch(/^tr:\d+-\d+$/)

    // Multi-range handle (folded and full hydration).
    const multiFolded = await reader.raw(target, multiReq!.raw, false)
    expect(multiFolded.folded).toBe(false)
    expect(multiFolded.records).toHaveLength(2)
    expect(multiFolded.records[0]).toMatchObject({
      step_index: 0,
      type: 'USER_INPUT',
      content: 'Inspect transcript raw routing',
    })
    expect(multiFolded.records[1]).toMatchObject({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'truncated multi-range reply...',
    })

    const multiFull = await reader.raw(target, multiReq!.raw, true)
    expect(multiFull.folded).toBe(false)
    expect(multiFull.records).toHaveLength(2)
    expect(multiFull.records[0]).toMatchObject({ step_index: 0, type: 'USER_INPUT' })
    expect(multiFull.records[1]).toMatchObject({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: fullMultiReply,
    })

    // Single-range handle (folded and full hydration).
    const singleFolded = await reader.raw(target, singleReq!.raw, false)
    expect(singleFolded.folded).toBe(true)
    expect(singleFolded.records).toHaveLength(1)
    expect(singleFolded.records[0]).toMatchObject({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      content: 'single-range reply',
    })

    const singleFull = await reader.raw(target, singleReq!.raw, true)
    expect(singleFull.folded).toBe(false)
    expect(singleFull.records).toHaveLength(1)
    expect(singleFull.records[0]).toMatchObject({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      thinking: fullSingleThinking,
      content: 'single-range reply',
    })

    expect(fallbackRaw).not.toHaveBeenCalled()
  })

  it('never falls through to fallback for transcript handles when file is missing or range is malformed', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-raw-no-fallthrough-'))
    tempDirs.push(home)
    const sessionId = 'agy-raw-session-2'
    const target = requestsTarget(sessionId)

    const transcriptFile = agyTranscriptFile(sessionId, home)!
    await writeJsonl(transcriptFile, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon',
        content: 'hello',
      },
    ])

    const fallbackRaw = vi.fn<ModelRequestsReader['raw']>()
    const reader = antigravityModelRequests({
      home,
      fallback: {
        page: vi.fn(),
        summary: vi.fn(),
        raw: fallbackRaw,
      },
    })

    const page = await reader.page(target, null)
    const handle = page!.turns[0]!.requests[0]!.raw
    expect(handle).toMatch(/^tr:\d+-\d+$/)

    await expect(reader.raw(target, 'tr:not-a-range', false)).rejects.toThrow(
      'Not a request of this session',
    )

    await rm(transcriptFile)
    await expect(reader.raw(target, handle, false)).rejects.toThrow()
    expect(fallbackRaw).not.toHaveBeenCalled()
  })

  it('delegates ACP fallback handles to fallback.raw even after a transcript file appears', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-raw-fallback-'))
    tempDirs.push(home)
    const sessionId = 'agy-raw-session-3'
    const target = requestsTarget(sessionId)

    const store = new AcpMessages(() => 1_000)
    recordAcpTurn(store, sessionId, 'Before transcript exists', 'Streamed over ACP')
    const acp = acpModelRequests(store)
    const fallbackRaw = vi.fn(acp.raw)
    const reader = antigravityModelRequests({
      home,
      fallback: {
        page: acp.page,
        summary: acp.summary,
        raw: fallbackRaw,
      },
    })

    // No transcript file yet: page falls back to ACP and tags the handle.
    const acpPage = await reader.page(target, null)
    expect(acpPage?.source).toBe('acp')
    const acpHandle = acpPage?.turns[0]?.requests[0]?.raw
    expect(acpHandle).toBe('acp:1-4')

    const beforeTranscript = await reader.raw(target, acpHandle!, false)
    expect(fallbackRaw).toHaveBeenCalledWith(target, '1-4', false)
    expect(beforeTranscript.records).toHaveLength(3)
    expect(beforeTranscript.records[0]).toMatchObject({ method: 'session/prompt' })

    // Once transcript.jsonl appears on disk, older ACP handles must still route to fallback.
    await writeJsonl(agyTranscriptFile(sessionId, home)!, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Later transcript record',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon',
        content: 'Later reply',
      },
    ])

    const afterTranscript = await reader.raw(target, acpHandle!, true)
    expect(fallbackRaw).toHaveBeenCalledWith(target, '1-4', true)
    expect(afterTranscript.records).toHaveLength(3)
    expect(afterTranscript.records[0]).toMatchObject({ method: 'session/prompt' })

    // Legacy unprefixed ACP handles also delegate cleanly when fallback is present.
    const unprefixed = await reader.raw(target, '1-4', false)
    expect(fallbackRaw).toHaveBeenLastCalledWith(target, '1-4', false)
    expect(unprefixed.records).toHaveLength(3)

    // Without a fallback reader, ACP and unknown handles reject.
    const withoutFallback = antigravityModelRequests({ home })
    await expect(withoutFallback.raw(target, acpHandle!, false)).rejects.toThrow()
    await expect(withoutFallback.raw(target, '1-4', false)).rejects.toThrow(
      'Not a request of this session',
    )
  })

  it('preserves fallback routing even when a fallback handle starts with the transcript prefix', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-raw-prefix-collision-'))
    tempDirs.push(home)
    const sessionId = 'agy-raw-session-4'
    const target = requestsTarget(sessionId)

    const fallbackRaw = vi.fn<ModelRequestsReader['raw']>(async () => ({
      records: [{ from: 'custom-fallback' }],
      folded: false,
    }))
    const reader = antigravityModelRequests({
      home,
      fallback: {
        page: async () => ({
          source: 'acp',
          before: null,
          turns: [
            {
              id: 'turn-1',
              index: null,
              prompt: 'Hi',
              startedAt: 1_000,
              requests: [
                {
                  id: 'turn-1',
                  turnId: 'turn-1',
                  sentAt: 1_000,
                  endedAt: 1_100,
                  model: null,
                  params: [],
                  requestId: null,
                  stop: 'end_turn',
                  tokens: {
                    input: null,
                    cacheRead: null,
                    cacheWrite: null,
                    cacheWrite1h: null,
                    output: null,
                    reasoning: null,
                  },
                  actions: [],
                  sent: [],
                  received: [],
                  kept: null,
                  added: null,
                  status: 'done',
                  error: null,
                  records: 1,
                  raw: 'tr:custom-handle',
                },
              ],
            },
          ],
        }),
        summary: async () => null,
        raw: fallbackRaw,
      },
    })

    const page = await reader.page(target, null)
    const handle = page!.turns[0]!.requests[0]!.raw
    expect(handle).toBe('acp:tr:custom-handle')

    const raw = await reader.raw(target, handle, false)
    expect(fallbackRaw).toHaveBeenCalledWith(target, 'tr:custom-handle', false)
    expect(raw).toEqual({ records: [{ from: 'custom-fallback' }], folded: false })
  })
})
