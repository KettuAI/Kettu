// A message sent while Kettu lets a Claude Code session go because its account changed, as when
// `ANTHROPIC_AUTH_TOKEN` in the user's `settings.json` is read after the first start (#8890).

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ClaudeConnection } from '../claude/connection'
import type { UserInput } from '../claude/sdk'
import type { HostedDriver } from '../driver'
import type { OutsideReader } from '../outside-sessions'
import { FakeChild, FakeClaudeSdk } from '../testing/fake-claude-sdk'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const TOKEN_SETTINGS = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'x' } })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const promptText = (input: UserInput): string => {
  const { content } = input.message
  return typeof content === 'string' ? content : JSON.stringify(content)
}

/** Idle, with its process or already let go by an account change, which may come right after. */
const untilIdle = (window: TestPort, sessionId: string) =>
  window.untilStatus(sessionId, 'ready', 'closed')

/** A host whose Claude Code reads its settings from a home of its own, never the developer's. */
async function startClaude(settings: string | null) {
  const home = await tempFolder('kettu-claude-home-')
  const configDir = path.join(home, '.claude')
  const sdkDir = path.join(home, 'sdk')
  const settingsFile = path.join(configDir, 'settings.json')
  await mkdir(configDir, { recursive: true })
  await mkdir(sdkDir, { recursive: true })
  await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
  if (settings !== null) await writeFile(settingsFile, settings)
  const sdk = new FakeClaudeSdk()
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
    programVersions: { 'claude-code': '0.3.314' },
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
  await untilIdle(window, id)
  /** The queries that got a prompt with `text`, once per time they got it. */
  const receivers = (text: string) =>
    sdk.queries.flatMap((query) =>
      query.inputs.filter((input) => promptText(input).includes(text)).map(() => query),
    )
  return { host, sdk, window, id, settingsFile, receivers }
}

const queue = (window: TestPort, sessionId: string, text: string) =>
  window.request('sessions.queue', { sessionId, content: [{ type: 'text', text }] })

it('gives a message sent while an account change lets the session go to the new process', async () => {
  const { host, sdk, window, id, settingsFile, receivers } = await startClaude(null)
  await queue(window, id, 'first message')
  await vi.waitFor(() => expect(receivers('first message')).toHaveLength(1))

  const sessions = host.host.sessions as unknown as {
    deps: { outside: OutsideReader }
    live: Map<string, { connection: unknown; releaseAfterIdle: string | null }>
    idleHolds: {
      holdReason(live: unknown): string | null
    }
  }
  // The first start may itself have settled the account and let the session go, so attach it again.
  await vi.waitFor(
    async () => {
      await host.host.sessions.attachEarly(id)
      const live = sessions.live.get(id)
      expect(live?.connection).toBeTruthy()
      expect(live?.releaseAfterIdle).toBeNull()
      expect(sessions.idleHolds.holdReason(live)).toBeNull()
    },
    { timeout: 10_000 },
  )
  const attached = sessions.live.get(id)
  const startedBefore = sdk.queries.length

  // The send first reads the transcript's tail; the account changes while that read is under way.
  let reading!: () => void
  const started = new Promise<void>((resolve) => (reading = resolve))
  let finishRead!: () => void
  const read = new Promise<void>((resolve) => (finishRead = resolve))
  vi.spyOn(sessions.deps.outside, 'tail').mockImplementationOnce(async () => {
    reading()
    await read
    return null
  })
  const sent = queue(window, id, 'second message')
  sent.catch(() => {})
  await started
  await writeFile(settingsFile, TOKEN_SETTINGS)
  await window.request('agents.refreshAccount', { agentId: 'claude-code' })
  await vi.waitFor(() => expect(sessions.live.get(id)).not.toBe(attached))
  finishRead()

  await expect(sent).resolves.toEqual({ itemId: null })
  await vi.waitFor(() => expect(receivers('second message')).toHaveLength(1))
  await untilIdle(window, id)
  expect(receivers('second message')).toHaveLength(1)
  expect(sdk.queries.indexOf(receivers('second message')[0]!)).toBeGreaterThanOrEqual(startedBefore)
})

it('takes messages sent right after a start with the token already in settings.json', async () => {
  const { window, id, receivers } = await startClaude(TOKEN_SETTINGS)
  const texts = ['message one', 'message two', 'message three']
  for (const text of texts) {
    await queue(window, id, text)
    await vi.waitFor(() => expect(receivers(text)).toHaveLength(1))
    await untilIdle(window, id)
  }
  for (const text of texts) expect(receivers(text)).toHaveLength(1)
})
