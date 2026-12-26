import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { summarizeTurnUsage } from '@shared/turn-usage'
import { chunkTokens } from '../acp/mapper'
import { addTokenTotals } from '../session-updates'
import { UsageDb } from './db'
import {
  estimateRowCost,
  QUARTER_MS,
  rowTotal,
  type FileCursor,
  type ScanContext,
  type UsageRow,
} from './model'
import { qwenReader } from './readers/qwen'
import { buildTurnUsage, recordRows } from './record'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-record-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const qwenChunk = (usage: Record<string, unknown>): SessionUpdate =>
  ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: { usage },
  }) as SessionUpdate

describe('recordRows reasoning attribution for Qwen Code', () => {
  const at = Date.parse('2026-12-25T10:00:00.000Z')

  it('counts separately reported reasoning tokens once and matches the Qwen log reader cost', async () => {
    const tokens = chunkTokens(
      qwenChunk({
        inputTokens: 500,
        cachedReadTokens: 100,
        outputTokens: 50,
        thoughtTokens: 20,
        totalTokens: 570,
      }),
    )
    expect(tokens).toEqual({
      total: 570,
      input: 400,
      output: 50,
      thought: 20,
      cacheRead: 100,
      cacheWrite: null,
    })

    const rows = recordRows({
      sessionId: 's-qwen',
      acpSessionId: 'acp-qwen',
      agentId: 'qwen',
      project: '/repo/demo',
      turnEntryId: 'e:1',
      at,
      tokens,
      models: [],
      model: 'gemini-2.5-pro',
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      model: 'gemini-2.5-pro',
      input: 400,
      output: 50,
      reasoning: 20,
      cacheRead: 100,
      cacheWrite: 0,
    })
    expect(rowTotal(rows[0]!)).toBe(570)

    const turnUsage = buildTurnUsage(rows)
    expect(turnUsage).not.toBeNull()
    expect(summarizeTurnUsage(turnUsage!)).toMatchObject({
      input: 400,
      output: 50,
      reasoning: 20,
      cacheRead: 100,
      totalTokens: 570,
    })

    // Compare directly against the matching Qwen log row and SQLite round-trip.
    const home = tempDir()
    const chatsDir = path.join(home, '.qwen', 'projects', '-repo-demo', 'chats')
    mkdirSync(chatsDir, { recursive: true })
    const sid = '0a1b2c3d-1111-2222-3333-444455556666'
    writeFileSync(
      path.join(chatsDir, `${sid}.jsonl`),
      `${JSON.stringify({
        uuid: 'r2',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-12-25T10:00:01.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: '/repo/demo',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-25T10:00:00.000Z',
            execution_id: 'exec-2',
            model: 'gemini-2.5-pro',
            input_token_count: 500,
            cached_content_token_count: 100,
            output_token_count: 50,
            thoughts_token_count: 20,
            total_token_count: 570,
            auth_type: 'gemini',
          },
        },
      })}\n`,
      'utf8',
    )
    const logRows: UsageRow[] = []
    const cursors = new Map<string, FileCursor>()
    const ctx: ScanContext = {
      platform: process.platform,
      home,
      env: {},
      signal: new AbortController().signal,
      cursor: (id) => cursors.get(id) ?? null,
      commit: (batch, cursor) => {
        logRows.push(...batch)
        cursors.set(cursor.id, cursor)
      },
      plan: () => {},
      done: () => {},
      log: () => {},
    }
    await qwenReader.scan(ctx)
    expect(logRows).toHaveLength(1)
    expect(rowTotal(rows[0]!)).toBe(rowTotal(logRows[0]!))
    expect(turnUsage!.costUsd).toBeCloseTo(estimateRowCost(logRows[0]!).costUsd!, 12)

    // Verify SQLite persistence keeps reasoning intact on kettu rows.
    const db = UsageDb.open(path.join(home, 'usage.db'), () => {})
    try {
      db.write(rows)
      const totals = db.totals(at - QUARTER_MS, at + QUARTER_MS, { qwen: 'kettu' })
      expect(totals[0]).toMatchObject({
        input: 400,
        output: 50,
        reasoning: 20,
        cacheRead: 100,
      })
    } finally {
      db.close()
    }
  })

  it('does not double count reasoning tokens already included in outputTokens', () => {
    const tokens = chunkTokens(
      qwenChunk({
        inputTokens: 500,
        cachedReadTokens: 100,
        outputTokens: 70,
        thoughtTokens: 20,
        totalTokens: 570,
      }),
    )
    const rows = recordRows({
      sessionId: 's-qwen',
      acpSessionId: 'acp-qwen',
      agentId: 'qwen',
      project: '/repo/demo',
      turnEntryId: 'e:2',
      at,
      tokens,
      models: [],
      model: 'gemini-2.5-pro',
    })
    expect(rows[0]).toMatchObject({
      input: 400,
      output: 70,
      reasoning: null,
      cacheRead: 100,
    })
    expect(rowTotal(rows[0]!)).toBe(570)
    const turnUsage = buildTurnUsage(rows)
    expect(summarizeTurnUsage(turnUsage!)).toMatchObject({
      input: 400,
      output: 70,
      reasoning: 0,
      cacheRead: 100,
      totalTokens: 570,
    })
  })

  it('handles no-cache separate thoughts, no-thought replies, multi-step turns, and added qwen instances', () => {
    const noCacheSeparate = chunkTokens(
      qwenChunk({
        inputTokens: 500,
        outputTokens: 50,
        thoughtTokens: 400,
        totalTokens: 950,
      }),
    )
    const rowsNoCache = recordRows({
      sessionId: 's-qwen',
      acpSessionId: 'acp-qwen',
      agentId: 'qwen~work' as AgentId,
      project: '/repo/demo',
      turnEntryId: 'e:3',
      at,
      tokens: noCacheSeparate,
      models: [],
      model: 'gemini-2.5-pro',
    })
    expect(rowsNoCache[0]).toMatchObject({
      input: 500,
      output: 50,
      reasoning: 400,
      cacheRead: 0,
    })
    expect(rowTotal(rowsNoCache[0]!)).toBe(950)

    const noThoughts = chunkTokens(
      qwenChunk({
        inputTokens: 500,
        cachedReadTokens: 100,
        outputTokens: 50,
        totalTokens: 550,
      }),
    )
    const rowsNoThoughts = recordRows({
      sessionId: 's-qwen',
      acpSessionId: 'acp-qwen',
      agentId: 'qwen',
      project: '/repo/demo',
      turnEntryId: 'e:4',
      at,
      tokens: noThoughts,
      models: [],
      model: 'gemini-2.5-pro',
    })
    expect(rowsNoThoughts[0]).toMatchObject({
      input: 400,
      output: 50,
      reasoning: null,
      cacheRead: 100,
    })
    expect(rowTotal(rowsNoThoughts[0]!)).toBe(550)

    const multiStep = addTokenTotals(noCacheSeparate, noThoughts!)
    const rowsMulti = recordRows({
      sessionId: 's-qwen',
      acpSessionId: 'acp-qwen',
      agentId: 'qwen',
      project: '/repo/demo',
      turnEntryId: 'e:5',
      at,
      tokens: multiStep,
      models: [],
      model: 'gemini-2.5-pro',
    })
    expect(rowsMulti[0]).toMatchObject({
      input: 900,
      output: 100,
      reasoning: 400,
      cacheRead: 100,
    })
    expect(rowTotal(rowsMulti[0]!)).toBe(1500)
  })
})
