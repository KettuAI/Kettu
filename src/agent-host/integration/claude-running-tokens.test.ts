// What a session of Claude Code's has used, through a whole host: while a turn runs, and when the
// turn is stopped before Claude Code said what it used.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ClaudeConnection } from '../claude/connection'
import type { SdkMessage } from '../claude/sdk'
import type { HostedDriver } from '../driver'
import { FakeChild, FakeClaudeSdk, type FakeQuery } from '../testing/fake-claude-sdk'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** A session of a Claude Code that sends no states of its own, as an older one. */
async function start() {
  const home = await tempFolder('kettu-claude-tokens-')
  const configDir = path.join(home, '.claude')
  const sdkDir = path.join(home, 'sdk')
  await mkdir(configDir, { recursive: true })
  await mkdir(sdkDir, { recursive: true })
  await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.355' }))
  const sdk = new FakeClaudeSdk()
  sdk.script = () => {}
  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new ClaudeConnection(
        {
          ...context,
          spec: { ...context.spec, command: path.join(sdkDir, 'sdk.mjs') },
          env: { ...context.env, CLAUDE_CODE_EXECUTABLE: process.execPath },
          claudeSettingsDir: path.join(home, 'flag-settings'),
          spawn: () => new FakeChild() as never,
        },
        async () => sdk,
      ),
  }
  const host = await startTestHost({
    fakeAs: ['claude-code'],
    programVersions: { 'claude-code': '0.3.355' },
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': driver },
    agentEnv: {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_BASE_URL: '',
      CLAUDE_CODE_OAUTH_TOKEN: '',
    },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready', 'closed')
  const prompt = async (text: string): Promise<FakeQuery> => {
    const inputs = () => sdk.queries.flatMap((query) => query.inputs).length
    const before = inputs()
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() => expect(inputs()).toBeGreaterThan(before))
    await window.untilStatus(id, 'running')
    return sdk.queries.findLast((query) => query.inputs.length > 0)!
  }
  const total = () => window.thread(id).session.usage?.tokens?.total
  return { host, window, id, prompt, total }
}

/** One request of the main thread, from its start to its end. */
function request(query: FakeQuery, input: number, output: number): void {
  const model = 'claude-opus-5-6'
  const usage = { input_tokens: input, output_tokens: 1 }
  for (const event of [
    { type: 'message_start', message: { id: `m-${input}`, model, usage } },
    { type: 'message_delta', delta: {}, usage: { output_tokens: output } },
    { type: 'message_stop' },
  ]) {
    const session = { parent_tool_use_id: null, session_id: query.sessionId }
    query.emit({ type: 'stream_event', event, ...session } as unknown as SdkMessage)
  }
}

/** The result of a turn, with what the process has used in all. */
function result(query: FakeQuery, inputTokens: number, outputTokens: number, error = ''): void {
  const used = { inputTokens, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
  query.emit({
    type: 'result',
    subtype: 'success',
    is_error: error !== '',
    result: error,
    stop_reason: error === '' ? 'end_turn' : null,
    terminal_reason: 'completed',
    total_cost_usd: 0,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    modelUsage: { 'claude-opus-5-6': { ...used, contextWindow: 200_000 } },
    session_id: query.sessionId,
  } as unknown as SdkMessage)
}

/** A session whose first turn was stopped after a request of 110 tokens, before their count came. */
async function stopped() {
  const session = await start()
  const { window, id, prompt, total } = session
  const query = await prompt('Go')
  request(query, 100, 10)
  await window.until(() => total() === 110)
  await window.request('sessions.cancel', { sessionId: id })
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(110)
  return { ...session, query }
}

it('counts the requests of a turn that was stopped once, when their count comes with the next', async () => {
  const { window, id, prompt, total, query } = await stopped()
  // Claude Code says only now what the turn used, and the next one's count holds it.
  result(query, 100, 10)
  const second = await prompt('Go on')
  request(second, 200, 20)
  await window.until(() => total() === 330)
  result(second, 300, 30)
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(330)

  const third = await prompt('And on')
  request(third, 400, 40)
  await window.until(() => total() === 770)
  result(third, 700, 70)
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(770)
})

it('keeps them when the turn that takes their count fails', async () => {
  const { window, id, prompt, total, query } = await stopped()
  result(query, 100, 10)
  const second = await prompt('Go on')
  request(second, 200, 20)
  await window.until(() => total() === 330)
  result(second, 300, 30, 'API Error: 400 invalid_request_error')
  await window.untilStatus(id, 'failed', 'ready')
  const third = await prompt('And on')
  request(third, 400, 40)
  await window.until(() => total() === 770)
  result(third, 700, 70)
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(770)
})

it('keeps them when the session closes before their count comes', async () => {
  const { host, window, id, prompt, total } = await stopped()
  const sessions = host.host.sessions as unknown as {
    live: Map<string, unknown>
    letGo(live: unknown): Promise<void>
  }
  await sessions.letGo(sessions.live.get(id))
  // The session goes on in a new process, which counts from there.
  const second = await prompt('Go on')
  request(second, 200, 20)
  await window.until(() => total() === 330)
  result(second, 200, 20)
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(330)
})

it('takes no request after a compaction for the one before it', async () => {
  const { window, id, prompt, total } = await start()
  const query = await prompt('Go')
  request(query, 100, 10)
  await window.until(() => total() === 110)
  const emit = (message: object) => {
    const session = { parent_tool_use_id: null, session_id: query.sessionId }
    query.emit({ ...message, ...session } as unknown as SdkMessage)
  }
  const metadata = { trigger: 'auto', pre_tokens: 110 }
  emit({ type: 'system', subtype: 'compact_boundary', uuid: 'c-1', compact_metadata: metadata })
  await window.until(() => window.thread(id).session.usage?.pending === true)
  expect(window.thread(id).session.lastRequest).toBeNull()

  // The start of the next one names no counts, as with some gateways, so the turn's end counts it.
  const message = { id: 'm-2', model: 'claude-opus-5-6', role: 'assistant', content: [] }
  const usage = { input_tokens: 200, output_tokens: 20 }
  emit({ type: 'stream_event', event: { type: 'message_start', message } })
  emit({ type: 'stream_event', event: { type: 'message_delta', delta: {}, usage } })
  emit({ type: 'stream_event', event: { type: 'message_stop' } })
  emit({ type: 'assistant', uuid: 'a-2', message: { ...message, stop_reason: 'end_turn', usage } })
  await window.until(() => window.thread(id).session.usage?.used === 220)
  expect(total()).toBe(110)

  request(query, 300, 30)
  await window.until(() => total() === 440)
  result(query, 600, 60)
  await window.untilStatus(id, 'ready')
  expect(total()).toBe(660)
})
