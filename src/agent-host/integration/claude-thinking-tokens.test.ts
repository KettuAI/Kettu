// Claude Code's thinking estimate through a whole host: what every window sees of it, what takes it
// away, and what it leaves alone (#10165).

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionView } from '@shared/thread'
import { turnPhase } from '@shared/turn-phase'
import { TEMPORARY_NAME } from '../../main/atomic-write'
import { ClaudeConnection } from '../claude/connection'
import type { SdkMessage } from '../claude/sdk'
import type { HostedDriver } from '../driver'
import { FakeChild, FakeClaudeSdk, type FakeQuery } from '../testing/fake-claude-sdk'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const MODEL_WAIT_MS = 700

/** A turn of Claude Code's that has begun a thought whose text is hidden. */
async function startThinking() {
  const home = await tempFolder('kettu-claude-thinking-')
  const configDir = path.join(home, '.claude')
  const sdkDir = path.join(home, 'sdk')
  await mkdir(configDir, { recursive: true })
  await mkdir(sdkDir, { recursive: true })
  await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.355' }))
  const sdk = new FakeClaudeSdk()
  sdk.script = (query) => query.running()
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
    sessionTimings: { checkpointMs: 10, modelWaitMs: MODEL_WAIT_MS },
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
    const before = sdk.queries.flatMap((query) => query.inputs).length
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() =>
      expect(sdk.queries.flatMap((query) => query.inputs).length).toBeGreaterThan(before),
    )
    await window.untilStatus(id, 'running')
    return sdk.queries.findLast((query) => query.inputs.length > 0)!
  }
  const query = await prompt('Think hard')
  think(query)
  return { host, window, id, query, prompt }
}

function stream(query: FakeQuery, event: Record<string, unknown>): void {
  query.emit({
    type: 'stream_event',
    event,
    parent_tool_use_id: null,
    session_id: query.sessionId,
  } as SdkMessage)
}

function think(query: FakeQuery): void {
  stream(query, { type: 'message_start', message: { id: 'm1', model: 'claude-opus-5-6' } })
  stream(query, {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '' },
  })
}

function estimate(query: FakeQuery, total: number): void {
  query.emit({
    type: 'system',
    subtype: 'thinking_tokens',
    estimated_tokens: total,
    estimated_tokens_delta: total,
    uuid: `t-${total}`,
    session_id: query.sessionId,
  } as SdkMessage)
}

const view = (port: TestPort, id: string): SessionView => port.thread(id).session
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const turnOf = (host: TestHost, id: string) =>
  (
    host.host.sessions as unknown as {
      live: Map<string, { turn: { lastActivityAt: number } | null }>
    }
  ).live.get(id)!.turn!

it('shows the estimate in every window and keeps it out of lists, usage and stored files', async () => {
  const { host, window, id, query } = await startThinking()
  // The prompt's agentRef arrives via a separate entry.update patch after the turn enters running.
  await window.untilEntry(id, (entry) => entry.kind === 'user' && Boolean(entry.agentRef))
  const entries = window.entries(id)
  estimate(query, 120)
  await window.until(() => view(window, id).thinkingTokens === 120)
  expect(turnPhase(window.thread(id)).phase).toBe('thinking')
  await window.until(() => window.summary(id)?.phase === 'thinking')

  // A window that opens the session midway, as one that reconnects does.
  const second = host.connect()
  expect((await second.open(id)).session.thinkingTokens).toBe(120)

  const { usage } = view(window, id)
  const summaries = () => window.events.filter((event) => event.type === 'session.summary').length
  const before = summaries()
  const heardAt = turnOf(host, id).lastActivityAt
  await pause(300)
  estimate(query, 340)
  await second.until(() => view(second, id).thinkingTokens === 340)
  await window.until(() => view(window, id).thinkingTokens === 340)
  expect(turnOf(host, id).lastActivityAt).toBeGreaterThan(heardAt)
  expect(summaries()).toBe(before)
  expect(window.summary(id)).not.toHaveProperty('thinkingTokens')
  expect(view(window, id).usage).toEqual(usage)
  expect(window.entries(id)).toEqual(entries)

  stream(query, { type: 'content_block_stop', index: 0 })
  await window.until(() => view(window, id).thinkingTokens === null)
  expect(window.entries(id)).toEqual(entries)

  // One that comes late lights nothing up again.
  estimate(query, 400)
  await pause(50)
  expect(view(window, id).thinkingTokens).toBeNull()
  query.finish()
  await window.untilStatus(id, 'ready')
  estimate(query, 500)
  await pause(50)
  expect(view(window, id).thinkingTokens).toBeNull()
  expect(window.summary(id)?.status).toBe('ready')

  const files = await readdir(host.dir, { recursive: true, withFileTypes: true })
  for (const file of files.filter((item) => item.isFile())) {
    const stored = path.join(file.parentPath, file.name)
    // The host may finish an atomic write meanwhile, which moves its temporary file into place.
    const bytes = await readFile(stored).catch(() => readFile(stored.replace(TEMPORARY_NAME, '')))
    expect(bytes.includes('thinkingTokens'), file.name).toBe(false)
  }
})

it('says the model went quiet when estimates stop, and thinks again with the next', async () => {
  const { window, id, query } = await startThinking()
  estimate(query, 120)
  await window.until(() => view(window, id).thinkingTokens === 120)
  await window.until(() => window.summary(id)?.phase === 'waiting_model')
  expect(turnPhase(window.thread(id)).phase).toBe('waiting_model')
  estimate(query, 200)
  await window.until(() => window.summary(id)?.phase === 'thinking')
  expect(view(window, id).modelWait ?? null).toBeNull()
})

it('drops the estimate of a stopped turn, and the next turn starts without it', async () => {
  const { window, id, query, prompt } = await startThinking()
  estimate(query, 120)
  await window.until(() => view(window, id).thinkingTokens === 120)
  const stopped = window.request('sessions.cancel', { sessionId: id })
  await window.until(() => view(window, id).thinkingTokens === null)
  await pause(300)
  estimate(query, 180)
  await pause(50)
  expect(view(window, id).thinkingTokens).toBeNull()
  query.finish({ subtype: 'error_during_execution', is_error: true })
  await stopped
  await window.untilStatus(id, 'ready', 'closed')

  const next = await prompt('Go on')
  expect(view(window, id).thinkingTokens ?? null).toBeNull()
  think(next)
  estimate(next, 30)
  await window.until(() => view(window, id).thinkingTokens === 30)
})
