import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  approxTokensFromByteCount,
  CodexContextAccumulator,
  CodexRolloutContextTracker,
  estimateCompactionBytes,
  estimateEncryptedOutputBytes,
  estimateReasoningBytes,
  estimateResponseItemTokens,
  resolveCodexActiveContextTokens,
} from './context-usage'
import { statusMessage } from './commands'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function line(record: unknown): string {
  return JSON.stringify(record)
}

function userMsg(text: string) {
  return {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  }
}

function assistantMsg(text: string) {
  return {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    },
  }
}

function reasoningItem(encryptedLen: number) {
  return {
    type: 'response_item',
    payload: {
      type: 'reasoning',
      summary: [],
      encrypted_content: encryptedLen > 0 ? 'a'.repeat(encryptedLen) : null,
    },
  }
}

function toolCall(name: string, callId: string, args: string) {
  return {
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name,
      call_id: callId,
      input: args,
    },
  }
}

function toolOutput(callId: string, output: unknown) {
  return {
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      call_id: callId,
      output,
    },
  }
}

function tokenCount(params: {
  lastTotal: number
  lastInput?: number
  lastOutput?: number
  totalTotal?: number
  window?: number
  includesReasoning?: boolean
}) {
  const lastInput = params.lastInput ?? Math.max(0, params.lastTotal - 50)
  const lastOutput = params.lastOutput ?? params.lastTotal - lastInput
  const totalTotal = params.totalTotal ?? params.lastTotal
  return {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model_context_window: params.window ?? 272_000,
        ...(params.includesReasoning !== undefined
          ? { last_usage_includes_reasoning: params.includesReasoning }
          : {}),
        total_token_usage: {
          input_tokens: totalTotal,
          cached_input_tokens: 0,
          output_tokens: lastOutput,
          reasoning_output_tokens: 0,
          total_tokens: totalTotal,
        },
        last_token_usage: {
          input_tokens: lastInput,
          cached_input_tokens: 0,
          output_tokens: lastOutput,
          reasoning_output_tokens: 0,
          total_tokens: params.lastTotal,
        },
      },
    },
  }
}

describe('Codex context usage formulas (#3315)', () => {
  it('matches codex-rs byte and token estimation helpers', () => {
    expect(estimateReasoningBytes(0)).toBe(0)
    expect(estimateReasoningBytes(800)).toBe(0) // floor(800 * 3 / 4) - 650 = 600 - 650 -> 0
    expect(estimateReasoningBytes(2000)).toBe(850) // 1500 - 650
    expect(estimateEncryptedOutputBytes(160)).toBe(90)
    expect(estimateCompactionBytes(301)).toBe(101)
    expect(approxTokensFromByteCount(0)).toBe(0)
    expect(approxTokensFromByteCount(5)).toBe(2)

    expect(
      estimateResponseItemTokens({
        type: 'reasoning',
        encrypted_content: 'x'.repeat(8000),
      }),
    ).toBe(Math.ceil((6000 - 650) / 4))

    // Plaintext reasoning without encrypted_content contributes 0.
    expect(estimateResponseItemTokens({ type: 'reasoning', summary: ['thinking'] })).toBe(0)

    // Tool output supports both string and structured content arrays.
    expect(
      estimateResponseItemTokens({
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'abcd'.repeat(100) },
          { type: 'input_image', image_url: 'data:image/png;base64,abc' },
        ],
      }),
    ).toBe(Math.ceil((400 + 7373 + 6) / 4))
  })

  it('adds historical encrypted reasoning tokens when last_usage_includes_reasoning is absent or false', () => {
    const acc = new CodexContextAccumulator()
    const encLen = 8_000 // (6000 - 650) / 4 = 1337.5 -> 1338 tokens each

    // Turn 1: user message + two encrypted reasoning blocks + assistant reply + usage report.
    acc.feedLine(line(userMsg('First question')))
    acc.feedLine(line(reasoningItem(encLen)))
    acc.feedLine(line(reasoningItem(encLen)))
    acc.feedLine(line(assistantMsg('First answer')))
    acc.feedLine(line(tokenCount({ lastTotal: 20_000, totalTotal: 20_000, window: 475_000 })))

    // Turn 2: new user message (advances turn boundary past Turn 1 reasoning) + new reasoning + usage.
    acc.feedLine(line(userMsg('Second question')))
    acc.feedLine(line(reasoningItem(encLen)))
    acc.feedLine(line(assistantMsg('Second answer')))
    acc.feedLine(line(tokenCount({ lastTotal: 30_000, totalTotal: 50_000, window: 475_000 })))

    const snap = acc.snapshot()
    // Only Turn 1's two historical reasoning items precede the latest user turn boundary.
    expect(snap.nonLastReasoningTokens).toBe(1338 * 2)
    expect(snap.unreportedTokens).toBe(0)
    expect(snap.lastUsageIncludesReasoning).toBe(false)
    expect(snap.activeTokens).toBe(30_000 + 1338 * 2)
    expect(snap.modelContextWindow).toBe(475_000)
  })

  it('does not add historical reasoning when last_usage_includes_reasoning is true', () => {
    const acc = new CodexContextAccumulator()
    const encLen = 8_000

    acc.feedLine(line(userMsg('Turn 1')))
    acc.feedLine(line(reasoningItem(encLen)))
    acc.feedLine(line(assistantMsg('Reply 1')))
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 20_000,
          totalTotal: 20_000,
          includesReasoning: true,
        }),
      ),
    )
    acc.feedLine(line(userMsg('Turn 2')))
    acc.feedLine(line(assistantMsg('Reply 2')))
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 28_000,
          totalTotal: 48_000,
          includesReasoning: true,
        }),
      ),
    )

    const snap = acc.snapshot()
    expect(snap.lastUsageIncludesReasoning).toBe(true)
    expect(snap.nonLastReasoningTokens).toBe(1338)
    expect(snap.activeTokens).toBe(28_000)
  })

  it('includes unreported tool outputs written after model output even if token_count arrives after the output', () => {
    const acc = new CodexContextAccumulator()
    const bigOutput = 'x'.repeat(400_000) // 100,000 tokens + call_id

    acc.feedLine(line(userMsg('Run huge command')))
    acc.feedLine(line(reasoningItem(2_000)))
    acc.feedLine(line(toolCall('exec_command', 'c1', '{"cmd":"cat big.log"}')))
    // Matches real codex-rs rollout ordering: tool_output is written before token_count,
    // while token_count reflects the model response that emitted toolCall (lastModelOutputItemCount).
    acc.feedLine(line(toolOutput('c1', bigOutput)))
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 400_000,
          totalTotal: 400_000,
          window: 570_000,
          includesReasoning: true,
        }),
      ),
    )

    const beforeNextCall = acc.snapshot()
    const expectedOutputTokens = Math.ceil((400_000 + 2) / 4)
    expect(beforeNextCall.unreportedTokens).toBe(expectedOutputTokens)
    expect(beforeNextCall.activeTokens).toBe(400_000 + expectedOutputTokens)

    // Rate-limit re-emission with the same total_token_usage keeps unreported tool output intact.
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 400_000,
          totalTotal: 400_000,
          window: 570_000,
          includesReasoning: true,
        }),
      ),
    )
    expect(acc.snapshot().activeTokens).toBe(400_000 + expectedOutputTokens)

    // Once the next model request consumes the tool output and reports usage, unreported resets to 0.
    acc.feedLine(line(assistantMsg('Done reading')))
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 505_000,
          totalTotal: 905_000,
          window: 570_000,
          includesReasoning: true,
        }),
      ),
    )
    const afterNextCall = acc.snapshot()
    expect(afterNextCall.unreportedTokens).toBe(0)
    expect(afterNextCall.activeTokens).toBe(505_000)
  })

  it('ignores contextual user fragments when determining the last user turn boundary', () => {
    const acc = new CodexContextAccumulator()
    const encLen = 8_000 // 1338 tokens

    acc.feedLine(line(userMsg('Real user prompt')))
    acc.feedLine(line(reasoningItem(encLen)))
    acc.feedLine(line(assistantMsg('Working')))
    // A contextual wrapper user message must not push Turn 1's reasoning into "non-last".
    acc.feedLine(line(userMsg('<environment_context><cwd>/repo</cwd></environment_context>')))
    acc.feedLine(line(tokenCount({ lastTotal: 15_000, totalTotal: 15_000 })))

    const snap = acc.snapshot()
    expect(snap.nonLastReasoningTokens).toBe(0)
    expect(snap.activeTokens).toBe(
      15_000 + Math.ceil('<environment_context><cwd>/repo</cwd></environment_context>'.length / 4),
    )
  })

  it('resets history on compaction and stays pending until a real post-compaction usage arrives', () => {
    const acc = new CodexContextAccumulator()
    acc.feedLine(line(userMsg('Long session')))
    acc.feedLine(line(reasoningItem(8_000)))
    acc.feedLine(line(userMsg('Follow up')))
    acc.feedLine(line(assistantMsg('Answer')))
    acc.feedLine(line(tokenCount({ lastTotal: 250_000, totalTotal: 250_000, window: 272_000 })))
    expect(acc.snapshot().activeTokens).toBe(250_000 + 1338)

    // Compaction replaces history and emits a synthetic 0-input/0-output estimate.
    acc.feedLine(
      line({
        type: 'compacted',
        payload: {
          replacement_history: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Follow up' }],
            },
            { type: 'compaction', encrypted_content: 'z'.repeat(3000) },
          ],
        },
      }),
    )
    acc.feedLine(
      line(
        tokenCount({
          lastTotal: 37_842,
          lastInput: 0,
          lastOutput: 0,
          totalTotal: 250_000,
          window: 272_000,
        }),
      ),
    )

    const pendingSnap = acc.snapshot()
    expect(pendingSnap.compactedPending).toBe(true)
    expect(pendingSnap.activeTokens).toBeNull()
    expect(resolveCodexActiveContextTokens(pendingSnap, null)).toBeNull()

    // Next real model request clears pending and counts from the compacted history.
    acc.feedLine(line(assistantMsg('Continued')))
    acc.feedLine(line(tokenCount({ lastTotal: 42_000, totalTotal: 292_000, window: 272_000 })))
    const resumed = acc.snapshot()
    expect(resumed.compactedPending).toBe(false)
    expect(resumed.nonLastReasoningTokens).toBe(0)
    expect(resumed.activeTokens).toBe(42_000)
  })

  it('reconciles live usage ahead of disk flush without double-counting stale tail items', () => {
    const acc = new CodexContextAccumulator()
    acc.feedLine(line(userMsg('Turn 1')))
    acc.feedLine(line(reasoningItem(8_000))) // 1338 tokens
    acc.feedLine(line(assistantMsg('A1')))
    acc.feedLine(line(userMsg('Turn 2')))
    acc.feedLine(line(toolCall('exec_command', 'c1', '{}')))
    acc.feedLine(line(toolOutput('c1', 'x'.repeat(40_000)))) // 10,001 unreported tokens
    acc.feedLine(line(tokenCount({ lastTotal: 50_000, totalTotal: 50_000 })))

    const snap = acc.snapshot()
    expect(resolveCodexActiveContextTokens(snap, 50_000)).toBe(50_000 + 1338 + 10_001)
    // Live usage already advanced to 62,000 (which consumed the 10,001 tool output): keep reasoning adjustment only.
    expect(resolveCodexActiveContextTokens(snap, 62_000)).toBe(62_000 + 1338)
  })

  it('tracks rollout files incrementally and rescans on rewrite/truncation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-context-'))
    tempDirs.push(dir)
    const file = path.join(
      dir,
      'rollout-2026-12-01T00-00-00-01a225fd-5c0a-7fe2-b9e7-f22b621ec034.jsonl',
    )

    await writeFile(
      file,
      [
        line(userMsg('First')),
        line(reasoningItem(8_000)),
        line(assistantMsg('Reply')),
        line(userMsg('Second')),
        line(assistantMsg('Reply 2')),
        line(tokenCount({ lastTotal: 40_000, totalTotal: 40_000, window: 272_000 })),
      ].join('\n') + '\n',
    )

    const tracker = new CodexRolloutContextTracker()
    const first = await tracker.sync({ codexHome: dir, threadId: 't1', filePath: file })
    expect(first?.activeTokens).toBe(40_000 + 1338)

    // Append a large tool output without a new token_count yet.
    await appendFile(file, line(toolOutput('c2', 'y'.repeat(80_000))) + '\n')
    const second = await tracker.sync({ codexHome: dir, threadId: 't1', filePath: file })
    expect(second?.activeTokens).toBe(40_000 + 1338 + Math.ceil((80_000 + 2) / 4))

    // Rewrite/truncate the rollout (e.g. thread rewind) -> tracker detects mismatch and rescans cleanly.
    await writeFile(
      file,
      [
        line(userMsg('Rewound')),
        line(assistantMsg('Fresh')),
        line(tokenCount({ lastTotal: 12_000, totalTotal: 12_000, window: 272_000 })),
      ].join('\n') + '\n',
    )
    const rewound = await tracker.sync({ codexHome: dir, threadId: 't1', filePath: file })
    expect(rewound?.activeTokens).toBe(12_000)
  })

  it('uses calibrated activeContextTokens in /status output when provided', () => {
    const msg = statusMessage({
      model: 'gpt-5.3-codex',
      effort: 'high',
      cwd: '/repo',
      approval: 'on-request',
      sandbox: 'workspace-write',
      account: null,
      sessionId: 'thread-1',
      usage: {
        total: {
          totalTokens: 322_437,
          inputTokens: 317_327,
          cachedInputTokens: 312_832,
          cacheWriteInputTokens: 0,
          outputTokens: 5_110,
          reasoningOutputTokens: 2_346,
        },
        last: {
          totalTokens: 322_437,
          inputTokens: 317_327,
          cachedInputTokens: 312_832,
          cacheWriteInputTokens: 0,
          outputTokens: 5_110,
          reasoningOutputTokens: 2_346,
        },
        modelContextWindow: 475_000,
      },
      activeContextTokens: 465_000,
      limits: null,
      now: Date.now(),
    })

    expect(msg).toContain('98%')
    expect(msg).toContain('465.0K')
    expect(msg).toContain('475.0K')
  })
})
