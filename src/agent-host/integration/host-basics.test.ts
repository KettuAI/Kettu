// Consolidated host startup, driver selection, sign-in, model refresh, and device delivery integration tests.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { buildSshRevokeLeaseParams, type SshRevokeLeaseParams } from '@shared/ssh-vault'
import { startTestHost, type TestHost, TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'
import { CLINE } from '../agents/cline'
import { OPENCODE } from '../agents/opencode'
import type { AgentConnection } from '../connection'
import { driverOf, preferredProtocol, protocolFor } from '../drivers'
import type { Diagnostics } from '../diagnostics'
import type { HostedDriver } from '../driver'
import type { ConfigOption, Patch, ThreadEntry, ToolEntry } from '@shared/thread'
import { withFreshModels } from '../agent-options'
import { createHash, randomBytes } from 'node:crypto'
import type { PortDevice } from '@shared/remote/device'
import { PortHub, type Handlers, type Validators } from '../rpc'
import { FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import { INLINE_MEDIA_LIMIT } from '../threads/model'

vi.setConfig({ testTimeout: 60_000 })

describe('sign-in', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  function piStatus(window: TestPort): AgentStatus | undefined {
    return window.events.findLast(
      (event): event is Extract<typeof event, { type: 'agent.status' }> =>
        event.type === 'agent.status' && event.status.id === 'pi',
    )?.status
  }

  it('asks an agent that reports no account again when a read after its sign-in is forced', async () => {
    const marker = path.join(await tempFolder('kettu-sign-in-'), 'login')
    // Pi, which reports no account: signed out until its provider is set up outside Kettu.
    const host = await startTestHost({
      fakeThroughRouter: { agentIds: ['pi'] },
      agentEnv: { FAKE_AGENT_AUTH: 'required', FAKE_AGENT_LOGIN_MARKER: marker },
    })
    hosts.push(host)
    const window = host.connect()

    await window.request('agents.readFirstOptions', { agentId: 'pi' })
    await window.until(() => piStatus(window)?.signIn === 'required')

    // Set up in its terminal, which Kettu learns of only by asking the agent again.
    await writeFile(marker, '')
    await window.request('agents.refreshAccount', { agentId: 'pi', force: true })
    expect(piStatus(window)?.signIn).toBe('signed-in')
  })

  it('keeps an agent that reports no account signed out while it still is', async () => {
    const marker = path.join(await tempFolder('kettu-sign-in-'), 'login')
    const host = await startTestHost({
      fakeThroughRouter: { agentIds: ['pi'] },
      agentEnv: { FAKE_AGENT_AUTH: 'required', FAKE_AGENT_LOGIN_MARKER: marker },
    })
    hosts.push(host)
    const window = host.connect()

    await window.request('agents.readFirstOptions', { agentId: 'pi' })
    await window.until(() => piStatus(window)?.signIn === 'required')

    await window.request('agents.refreshAccount', { agentId: 'pi', force: true })
    expect(piStatus(window)?.signIn).toBe('required')
  })
})

describe('drivers', () => {
  describe('the preferred interface', () => {
    it('runs a version it was checked on, and the later ones of that major version', async () => {
      expect(preferredProtocol(OPENCODE, '2.3.2', null, null)).toBe('opencode-server')
      expect(preferredProtocol(OPENCODE, '2.4.1', null, null)).toBe('opencode-server')
      expect(protocolFor(OPENCODE, {}, 'opencode-server')).toBe('opencode-server')
      const loading = driverOf(OPENCODE, {}, 'opencode-server')
      expect(driverOf(OPENCODE, {}, 'opencode-server')).toBe(loading)
      await expect(loading).resolves.toMatchObject({ kind: 'hosted' })
    })

    it('gives way to the harness’s protocol for a version it was not checked on, or not read', async () => {
      expect(preferredProtocol(OPENCODE, '2.0.32', null, null)).toBeNull()
      expect(preferredProtocol(OPENCODE, '3.0.0', null, null)).toBeNull()
      expect(preferredProtocol(OPENCODE, null, null, null)).toBeNull()
      expect(protocolFor(OPENCODE, {}, null)).toBe('acp')
      await expect(driverOf(OPENCODE)).resolves.toMatchObject({ kind: 'process' })
    })

    it('gives way for a version the manifest holds back', () => {
      const rule = { kettu: '*', broken: [], sha256: {}, fallback: '>=2.3.2 <2.3.4' }
      expect(preferredProtocol(OPENCODE, '2.3.3', rule, null)).toBeNull()
      expect(preferredProtocol(OPENCODE, '2.3.4', rule, null)).toBe('opencode-server')
    })

    it('runs a version past its range that the manifest lets through, unless it also holds it back', () => {
      const rule = { kettu: '*', broken: [], sha256: {}, preferred: '3.0.0 || 3.0.1' }
      expect(preferredProtocol(OPENCODE, '3.0.1', rule, null)).toBe('opencode-server')
      expect(preferredProtocol(OPENCODE, '3.0.2', rule, null)).toBeNull()
      expect(preferredProtocol(OPENCODE, '3.0.1', { ...rule, fallback: '3.0.1' }, null)).toBeNull()
      expect(preferredProtocol(OPENCODE, '3.0.0', rule, '3.0.0')).toBeNull()
    })

    it('gives way for the version it failed to start on, until the program changes', () => {
      expect(preferredProtocol(OPENCODE, '2.3.2', null, '2.3.2')).toBeNull()
      expect(preferredProtocol(OPENCODE, '2.3.3', null, '2.3.2')).toBe('opencode-server')
    })

    it('is nothing for a harness with one interface', () => {
      expect(
        preferredProtocol({ ...OPENCODE, preferred: undefined }, '2.3.2', null, null),
      ).toBeNull()
    })
  })

  describe('a start over the preferred interface', () => {
    let host: TestHost | null = null

    afterEach(async () => {
      await host?.stop()
      host = null
    })

    it('goes by the version of Kettu’s own install for a harness it installs from npm', async () => {
      expect(preferredProtocol(CLINE, '3.0.74', null, null)).toBe('cline-sdk')
      expect(preferredProtocol(CLINE, '3.0.73', null, null)).toBeNull()
      expect(preferredProtocol(CLINE, '3.1.0', null, null)).toBe('cline-sdk')
      expect(preferredProtocol(CLINE, '4.0.0', null, null)).toBeNull()

      let tries = 0
      const failing: HostedDriver = {
        kind: 'hosted',
        connect: () => {
          tries++
          return {
            closed: new Promise<void>(() => {}),
            isClosed: false,
            close: () => {},
            initialize: () => Promise.reject(new Error('its SDK did not load')),
          } as unknown as AgentConnection
        },
      }
      host = await startTestHost({
        fakeAs: ['cline'],
        installedVersions: { cline: '3.0.74' },
        drivers: { 'cline-sdk': failing },
      })
      const window = host.connect()
      const before = await window.request('agents.list', undefined)
      expect(before.find((a) => a.id === 'cline')?.protocol).toBe('cline-sdk')
      expect(before.find((a) => a.id === 'pi')?.protocol).toBe('pi-rpc')
      expect(before.find((a) => a.id === 'deepseek')?.protocol).toBe('dsh-sdk')
      expect(before.find((a) => a.id === 'zcode')?.protocol).toBe('zcode-cli')
      expect(before.find((a) => a.id === 'opencode')?.protocol).toBeNull()

      const { id } = await window.request('sessions.create', {
        agentId: 'cline',
        projectPath: host.project,
      })
      await window.open(id)
      await window.untilStatus(id, 'ready')
      // The launch named a version the SDK was checked on, so the start tried it first.
      expect(tries).toBe(1)
      const after = await window.request('agents.list', undefined)
      expect(after.find((a) => a.id === 'cline')?.protocol).toBe('acp')
    })

    it('falls back to the harness’s protocol when it fails, and the session opens all the same', async () => {
      let tries = 0
      const failing: HostedDriver = {
        kind: 'hosted',
        connect: () => {
          tries++
          let closed = false
          return {
            closed: new Promise<void>(() => {}),
            get isClosed() {
              return closed
            },
            close: () => {
              closed = true
            },
            initialize: () => Promise.reject(new Error('its server did not start')),
          } as unknown as AgentConnection
        },
      }
      host = await startTestHost({
        fakeAs: ['opencode'],
        programVersions: { opencode: '2.3.2' },
        drivers: { 'opencode-server': failing },
      })
      const window = host.connect()
      const before = await window.request('agents.list', undefined)
      expect(before.find((a) => a.id === 'opencode')?.protocol).toBe('opencode-server')
      expect(before.find((a) => a.id === 'cline')?.protocol).toBeNull()

      const { id } = await window.request('sessions.create', {
        agentId: 'opencode',
        projectPath: host.project,
      })
      await window.open(id)
      await window.untilStatus(id, 'ready')
      expect(tries).toBe(1)
      const after = await window.request('agents.list', undefined)
      expect(after.find((a) => a.id === 'opencode')?.protocol).toBe('acp')

      // The fake agent answers over ACP, as the harness's own protocol.
      await window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: 'hello' }],
      })
      await window.until(() => window.entries(id).some((entry) => entry.kind === 'turn_end'))
      expect(window.entries(id).some((entry) => entry.kind === 'agent')).toBe(true)
    })
  })
})

describe('model-refresh', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const models = (host: TestHost, list: string[]): Promise<void> =>
    writeFile(path.join(host.project, '.fake-agent.json'), JSON.stringify({ models: list }))

  const modelOption = (window: TestPort, id: string): ConfigOption | undefined =>
    window.thread(id).session.config.find((o) => o.category === 'model')

  const listed = (window: TestPort, id: string): string[] =>
    (modelOption(window, id)?.choices ?? []).map((c) => c.value)

  /** A session that holds its agent and has been sent a message, so it is saved. */
  async function session(window: TestPort, host: TestHost): Promise<string> {
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'hi' }],
    })
    await window.until(() => window.entries(id).some((e) => e.kind === 'agent'))
    await window.untilStatus(id, 'ready')
    return id
  }

  it('lists the models the agent offers now in a session opened before they changed', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    await models(host, ['aurora', 'comet'])
    const old = await session(window, host)
    expect(listed(window, old)).toEqual(['swift', 'balanced', 'deep', 'aurora', 'comet'])

    await models(host, ['aurora', 'borealis'])
    const fresh = await session(window, host)
    expect(listed(window, fresh)).toContain('borealis')
    // The older session still has the list it started with, and refuses the new model.
    expect(listed(window, old)).not.toContain('borealis')
    await expect(
      window.request('sessions.setConfigOption', {
        sessionId: old,
        optionId: 'model',
        value: 'borealis',
      }),
    ).rejects.toThrow('not a choice')

    await window.request('sessions.refreshModels', { sessionId: old })
    await window.until(() => listed(window, old).includes('borealis'))
    expect(listed(window, old)).toEqual(['swift', 'balanced', 'deep', 'aurora', 'borealis'])
    expect(modelOption(window, old)?.value).toBe('balanced')

    // Its agent process listed the new model only after the session attached again.
    await window.request('sessions.setConfigOption', {
      sessionId: old,
      optionId: 'model',
      value: 'borealis',
    })
    await window.until(() => modelOption(window, old)?.value === 'borealis')
  })

  it("keeps the session's own model listed when the agent no longer offers it", async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    await models(host, ['aurora', 'comet', 'dune'])
    const id = await session(window, host)
    await window.request('sessions.setConfigOption', {
      sessionId: id,
      optionId: 'model',
      value: 'comet',
    })
    await window.until(() => modelOption(window, id)?.value === 'comet')

    await models(host, ['aurora'])
    await window.request('sessions.refreshModels', { sessionId: id })
    await window.until(() => !listed(window, id).includes('dune'))
    expect(listed(window, id)).toEqual(['swift', 'balanced', 'deep', 'aurora', 'comet'])
    expect(modelOption(window, id)?.value).toBe('comet')
  })

  it('lists them in a session whose agent was let go, which then takes the new model', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    await models(host, ['aurora'])
    const id = await session(window, host)
    await window.request('sessions.close', { sessionId: id })
    await models(host, ['aurora', 'borealis'])
    await window.open(id)
    await window.untilStatus(id, 'closed')
    expect(listed(window, id)).not.toContain('borealis')

    await window.request('sessions.refreshModels', { sessionId: id })
    await window.until(() => listed(window, id).includes('borealis'))
    await window.request('sessions.setConfigOption', {
      sessionId: id,
      optionId: 'model',
      value: 'borealis',
    })
    await window.until(() => modelOption(window, id)?.value === 'borealis')
  })

  it('changes nothing for a list that did not change', () => {
    const option: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'a',
      choices: [
        { value: 'a', name: 'A' },
        { value: 'b', name: 'B' },
      ],
    }
    expect(withFreshModels([option], [{ ...option, value: 'b' }])).toBeNull()
  })
})

describe('device-images', () => {
  const hosts: TestHost[] = []
  let dir: string | null = null

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    dir = null
  })

  const DEVICE = { id: 'a'.repeat(32), name: 'Phone' }

  /** Every image ref a value holds. */
  function imagesIn(
    value: unknown,
    found: Record<string, unknown>[] = [],
  ): Record<string, unknown>[] {
    if (Array.isArray(value)) for (const item of value) imagesIn(item, found)
    else if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>
      if (record.kind === 'image') found.push(record)
      for (const item of Object.values(record)) imagesIn(item, found)
    }
    return found
  }

  function patchesOf(port: TestPort, sessionId: string): HostEvent[] {
    return port.events.filter(
      (event) => event.type === 'session.patches' && event.batch.sessionId === sessionId,
    )
  }

  it('gives a device without image refs the bytes of a stored image, never its hash', async () => {
    dir = await tempFolder('kettu-device-images-')
    const first = await startTestHost({ userDataPath: dir, sessionTimings: { checkpointMs: 10 } })
    hosts.push(first)
    const window = first.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: first.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    // Large enough for the thread store to keep it apart, by hash.
    const data = randomBytes(30_000).toString('base64')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [
        { type: 'text', text: '/error --silent' },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data } },
      ],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.cause === 'turn_failed')
    await window.until(() => window.events.some((event) => event.type === 'session.returned'))
    await window.request('sessions.takeReturned', { sessionId: id })
    await first.stop()
    hosts.splice(0)

    // After a restart the thread comes back from the store, its image by hash, and Retry sends the
    // message again, which fails again and comes back to the device that sent it.
    const second = await startTestHost({ userDataPath: dir, sessionTimings: { checkpointMs: 10 } })
    hosts.push(second)
    const phone = second.connect(DEVICE)
    const opened = await phone.open(id)
    expect(imagesIn(opened.entries).map((image) => image.data)).toEqual([data])
    await phone.request('sessions.retry', { sessionId: id })
    await phone.until(() => phone.events.some((event) => event.type === 'session.returned'))
    const returned = await phone.request('sessions.takeReturned', { sessionId: id })

    const images = [...imagesIn(returned), ...imagesIn(patchesOf(phone, id))]
    expect(images.length).toBeGreaterThan(0)
    for (const image of images)
      expect(image).toEqual({ kind: 'image', mimeType: 'image/png', data })
  })

  it('names no stored image by hash to a device that did not say it reads them', async () => {
    const hash = 'b'.repeat(64)
    const stored = { kind: 'image', mimeType: 'image/png', blob: hash }
    const message = [{ type: 'ref', ref: stored }]
    const hub = new PortHub({
      handlers: {
        'sessions.takeReturned': () => [{ sessionId: 's', content: message }],
      } as unknown as Handlers,
      validators: { 'sessions.takeReturned': (params: unknown) => params } as unknown as Validators,
      closed: () => {},
      log: () => {},
    })
    const connect = (device: PortDevice | null) => {
      const port = new TestPort()
      hub.add(port, device)
      return port
    }
    const window = connect(null)
    const desktop = connect({ id: 'c'.repeat(32), name: 'Laptop', imageRefs: true })
    const phone = connect(DEVICE)
    const event: HostEvent = {
      type: 'session.patches',
      batch: {
        sessionId: 's',
        seq: 1,
        patches: [{ op: 'entry.add', entry: { kind: 'user', id: 'u', content: message } as never }],
      },
    }
    hub.broadcast(event)
    hub.send(['port-1', 'port-2', 'port-3'], event)
    const answers = await Promise.all(
      [window, desktop, phone].map((port) => port.request('sessions.takeReturned', {})),
    )

    for (const port of [window, desktop]) expect(imagesIn(port.events)).toEqual([stored, stored])
    expect(imagesIn(phone.events)).toEqual([])
    expect(JSON.stringify(phone.events)).not.toContain(hash)
    expect(phone.events.map((sent) => JSON.stringify(sent))).toEqual(
      Array(2).fill(
        JSON.stringify(event).replace(
          JSON.stringify(stored),
          JSON.stringify({ kind: 'unsupported', label: 'image/png' }),
        ),
      ),
    )
    expect(imagesIn(answers[0])).toEqual([stored])
    expect(imagesIn(answers[1])).toEqual([stored])
    expect(answers[2]).toEqual([
      {
        sessionId: 's',
        content: [{ type: 'ref', ref: { kind: 'unsupported', label: 'image/png' } }],
      },
    ])
  })

  it('replaces large images in live session.patches with blob refs only for peers advertising patchImageRefs', async () => {
    dir = await tempFolder('kettu-patch-images-')
    const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const largeBytes = Buffer.concat([pngHead, Buffer.alloc(INLINE_MEDIA_LIMIT + 4_096, 0x42)])
    const largeBase64 = largeBytes.toString('base64')
    const largeHash = createHash('sha256').update(largeBytes).digest('hex')
    const smallBytes = Buffer.concat([pngHead, Buffer.alloc(256, 0x24)])
    const smallBase64 = smallBytes.toString('base64')

    const toolItem = {
      type: 'mcpToolCall',
      id: 'shot-1',
      server: 'browser',
      tool: 'screenshot',
      status: 'completed',
      arguments: {},
      result: {
        content: [
          { type: 'image', mimeType: 'image/png', data: largeBase64 },
          { type: 'image', mimeType: 'image/png', data: smallBase64 },
        ],
      },
      error: null,
      durationMs: 1,
    }

    const server = new FakeAppServer()
    const started: { threadId?: string; turnId?: string } = {}
    let resumed = false
    server.on('turn/start', (params, self) => {
      const turnId = self.nextTurnId()
      const input = params.input as { text?: string }[]
      if (input[0]?.text === 'take shot') {
        Object.assign(started, { threadId: params.threadId, turnId })
      }
      return { turn: turn(turnId) }
    })
    server.on('thread/resume', (params) => {
      resumed = true
      const threadId = String(params.threadId)
      const base = threadResponse(threadId)
      return {
        ...base,
        thread: {
          ...base.thread,
          turns: [
            {
              id: 'turn-replay',
              status: 'completed' as const,
              error: null,
              items: [
                {
                  type: 'userMessage' as const,
                  id: 'u-1',
                  content: [{ type: 'text' as const, text: 'take shot' }],
                },
                toolItem,
              ],
            },
          ],
        },
      }
    })

    const host = await startTestHost({
      userDataPath: dir,
      fakeAppServer: server,
      sessionTimings: { flushMs: 0, checkpointMs: 60_000 },
    })
    hosts.push(host)

    const window = host.connect()
    const modern = host.connect({
      id: `${'1'.repeat(31)}a`,
      name: 'New Desktop',
      imageRefs: true,
      patchImageRefs: true,
    })
    const legacyWithRefs = host.connect({
      id: `${'2'.repeat(31)}b`,
      name: 'Older Desktop',
      imageRefs: true,
    })
    const legacyNoRefs = host.connect({
      id: `${'3'.repeat(31)}c`,
      name: 'Oldest Phone',
    })

    const { id } = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
    })
    await Promise.all([
      window.open(id),
      modern.open(id),
      legacyWithRefs.open(id),
      legacyNoRefs.open(id),
    ])
    await window.untilStatus(id, 'ready')

    void window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'take shot' }],
    })
    await vi.waitFor(() => expect(started.turnId).toBeDefined())

    server.notify('item/started', {
      ...started,
      item: { ...toolItem, status: 'inProgress', result: null },
    })
    server.notify('item/completed', { ...started, item: toolItem })
    server.notify('turn/completed', { ...started, turn: turn(started.turnId!, 'completed') })

    const hasToolDone = (entry: ThreadEntry) =>
      entry.kind === 'tool' && entry.id === 't:shot-1' && entry.status === 'completed'
    await Promise.all([
      window.untilEntry(id, hasToolDone),
      modern.untilEntry(id, hasToolDone),
      legacyWithRefs.untilEntry(id, hasToolDone),
      legacyNoRefs.untilEntry(id, hasToolDone),
    ])

    // Modern ports receive the large image as a blob ref and the small image inline.
    for (const port of [window, modern]) {
      const patchImages = imagesIn(patchesOf(port, id))
      expect(patchImages).toContainEqual({ kind: 'image', mimeType: 'image/png', blob: largeHash })
      expect(patchImages).toContainEqual({
        kind: 'image',
        mimeType: 'image/png',
        data: smallBase64,
      })
      expect(patchImages.some((img) => img.data === largeBase64)).toBe(false)
    }

    // Legacy peers without patchImageRefs (with or without imageRefs) MUST keep receiving full inline bytes.
    for (const port of [legacyWithRefs, legacyNoRefs]) {
      const patchImages = imagesIn(patchesOf(port, id))
      expect(patchImages).toContainEqual({
        kind: 'image',
        mimeType: 'image/png',
        data: largeBase64,
      })
      expect(patchImages).toContainEqual({
        kind: 'image',
        mimeType: 'image/png',
        data: smallBase64,
      })
      expect(patchImages.some((img) => 'blob' in img)).toBe(false)
      expect(JSON.stringify(patchesOf(port, id))).not.toContain('"unsupported"')
    }

    // Stored before emitting: sessions.blob succeeds immediately even before checkpoint runs.
    const liveBlob = await modern.request('sessions.blob', { sessionId: id, hash: largeHash })
    expect(liveBlob.mimeType).toBe('image/png')
    expect(Buffer.from(liveBlob.bytes).equals(largeBytes)).toBe(true)

    // Survives session close/unload and a reconnected peer reading the blob.
    await window.request('sessions.close', { sessionId: id })
    await window.untilStatus(id, 'closed')
    const reconnected = host.connect({
      id: `${'4'.repeat(31)}d`,
      name: 'Reconnected',
      imageRefs: true,
      patchImageRefs: true,
    })
    await reconnected.open(id)
    const afterCloseBlob = await reconnected.request('sessions.blob', {
      sessionId: id,
      hash: largeHash,
    })
    expect(Buffer.from(afterCloseBlob.bytes).equals(largeBytes)).toBe(true)

    // Survives a reconnect + thread/resume replay that re-emits the large image.
    await reconnected.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'after replay' }],
    })
    await vi.waitFor(() => expect(resumed).toBe(true))
    const afterReplayBlob = await reconnected.request('sessions.blob', {
      sessionId: id,
      hash: largeHash,
    })
    expect(Buffer.from(afterReplayBlob.bytes).equals(largeBytes)).toBe(true)
  })
})

describe('tool-output-append', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const PROMPT = 'run build'

  function receivedPatches(port: TestPort, sessionId: string): Patch[] {
    return port.events.flatMap((event) =>
      event.type === 'session.patches' && event.batch.sessionId === sessionId
        ? event.batch.patches
        : [],
    )
  }

  describe('tool-output-append 能力协商与旧设备透明降级', () => {
    it('桌面窗口与新设备收到增量 entry.appendOutput，旧设备自动降级为完整 entry.update 且最终状态一致', async () => {
      const server = new FakeAppServer()
      const started: { threadId?: string; turnId?: string } = {}
      server.on('turn/start', (params, self) => {
        const turnId = self.nextTurnId()
        const input = params.input as { text?: string }[]
        if (input[0]?.text === PROMPT) Object.assign(started, { threadId: params.threadId, turnId })
        return { turn: turn(turnId) }
      })

      const host = await startTestHost({
        fakeAppServer: server,
        sessionTimings: { flushMs: 0 },
      })
      hosts.push(host)

      const window = host.connect()
      const modern = host.connect({
        id: `${'0'.repeat(31)}1`,
        name: 'New Phone',
        toolOutputAppend: true,
      })
      const legacy = host.connect({
        id: `${'0'.repeat(31)}2`,
        name: 'Old Phone',
      })

      const { id } = await window.request('sessions.create', {
        agentId: 'codex',
        projectPath: host.project,
      })
      await window.open(id)
      await modern.open(id)
      await legacy.open(id)
      await window.untilStatus(id, 'ready')

      void window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: PROMPT }],
      })
      await vi.waitFor(() => expect(started.turnId).toBeDefined())

      const item = {
        type: 'commandExecution',
        id: 'cmd1',
        command: 'make',
        cwd: host.project,
        status: 'inProgress',
        commandActions: [{ type: 'unknown', command: 'make' }],
        aggregatedOutput: null,
        exitCode: null,
      }
      server.notify('item/started', { ...started, item })
      await Promise.all([
        window.untilEntry(id, (e) => e.id === 't:cmd1'),
        modern.untilEntry(id, (e) => e.id === 't:cmd1'),
        legacy.untilEntry(id, (e) => e.id === 't:cmd1'),
      ])

      // 分两段推送流式命令输出，触发两批补丁下发
      server.notify('item/commandExecution/outputDelta', {
        ...started,
        itemId: 'cmd1',
        delta: 'line 1\n',
      })
      const hasLine1 = (e: ThreadEntry): boolean =>
        e.id === 't:cmd1' &&
        e.kind === 'tool' &&
        e.content[0]?.type === 'markdown' &&
        e.content[0].markdown.includes('line 1')
      await Promise.all([
        window.untilEntry(id, hasLine1),
        modern.untilEntry(id, hasLine1),
        legacy.untilEntry(id, hasLine1),
      ])

      server.notify('item/commandExecution/outputDelta', {
        ...started,
        itemId: 'cmd1',
        delta: 'line 2\n',
      })
      const hasLine2 = (e: ThreadEntry): boolean =>
        e.id === 't:cmd1' &&
        e.kind === 'tool' &&
        e.content[0]?.type === 'markdown' &&
        e.content[0].markdown.includes('line 2')
      await Promise.all([
        window.untilEntry(id, hasLine2),
        modern.untilEntry(id, hasLine2),
        legacy.untilEntry(id, hasLine2),
      ])

      // 桌面窗口与支持新能力的设备收到 entry.appendOutput 增量补丁
      expect(receivedPatches(window, id).filter((p) => p.op === 'entry.appendOutput')).toEqual([
        { op: 'entry.appendOutput', id: 't:cmd1', text: 'line 1\n' },
        { op: 'entry.appendOutput', id: 't:cmd1', text: 'line 2\n' },
      ])
      expect(receivedPatches(modern, id).filter((p) => p.op === 'entry.appendOutput')).toEqual([
        { op: 'entry.appendOutput', id: 't:cmd1', text: 'line 1\n' },
        { op: 'entry.appendOutput', id: 't:cmd1', text: 'line 2\n' },
      ])

      // 未声明能力的旧设备绝不收到 entry.appendOutput，而是收到降级后的 entry.update（且不含内部字段 trailingNewline）
      const legacyPatches = receivedPatches(legacy, id)
      expect(legacyPatches.some((p) => p.op === 'entry.appendOutput')).toBe(false)
      const legacyUpdates = legacyPatches.filter(
        (p) => p.op === 'entry.update' && p.id === 't:cmd1' && 'content' in p.changes,
      )
      expect(legacyUpdates.length).toBeGreaterThanOrEqual(2)
      for (const patch of legacyUpdates) {
        if (patch.op !== 'entry.update') continue
        const content = (patch.changes as Partial<ToolEntry>).content
        expect(content?.[0]).not.toHaveProperty('trailingNewline')
      }

      // 三端最终渲染的 markdown 完全一致
      const expectedMarkdown = '```\nline 1\nline 2\n```'
      for (const port of [window, modern, legacy]) {
        const tool = port.entries(id).find((e) => e.id === 't:cmd1') as ToolEntry | undefined
        expect(tool?.content[0]).toMatchObject({ type: 'markdown', markdown: expectedMarkdown })
      }

      server.notify('item/completed', {
        ...started,
        item: { ...item, status: 'completed', aggregatedOutput: 'line 1\nline 2\n', exitCode: 0 },
      })
      server.notify('turn/completed', { ...started, turn: turn(started.turnId!, 'completed') })
      await window.untilStatus(id, 'ready')
    })

    it('delivers structured diffs to desktop and structured-diff devices while expanding them for legacy devices', async () => {
      const EDIT_PROMPT = 'apply edits'
      const server = new FakeAppServer()
      const started: { threadId?: string; turnId?: string } = {}
      server.on('turn/start', (params, self) => {
        const turnId = self.nextTurnId()
        const input = params.input as { text?: string }[]
        if (input[0]?.text === EDIT_PROMPT) {
          Object.assign(started, { threadId: params.threadId, turnId })
        }
        return { turn: turn(turnId) }
      })

      const host = await startTestHost({
        fakeAppServer: server,
        sessionTimings: { flushMs: 0, checkpointMs: 10 },
      })
      hosts.push(host)

      const window = host.connect()
      const modern = host.connect({
        id: `${'0'.repeat(31)}3`,
        name: 'Modern Client',
        structuredDiff: true,
      })
      const legacy = host.connect({
        id: `${'0'.repeat(31)}4`,
        name: 'Legacy Client',
      })

      const { id } = await window.request('sessions.create', {
        agentId: 'codex',
        projectPath: host.project,
      })
      await window.open(id)
      await modern.open(id)
      await legacy.open(id)
      await window.untilStatus(id, 'ready')

      void window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: EDIT_PROMPT }],
      })
      await vi.waitFor(() => expect(started.turnId).toBeDefined())

      const filePath = `${host.project}/example.ts`
      const patchItem = {
        type: 'fileChange',
        id: 'fc-1',
        status: 'completed',
        changes: [
          {
            path: filePath,
            kind: { type: 'update', move_path: null },
            diff: '@@ -12,3 +12,3 @@\n line12\n-line13\n+LINE13\n line14\n',
          },
        ],
      }
      server.notify('item/completed', { ...started, item: patchItem })

      await Promise.all([
        window.untilEntry(id, (e) => e.id === 't:fc-1'),
        modern.untilEntry(id, (e) => e.id === 't:fc-1'),
        legacy.untilEntry(id, (e) => e.id === 't:fc-1'),
      ])
      server.notify('turn/completed', { ...started, turn: turn(started.turnId!, 'completed') })
      await window.untilStatus(id, 'ready')

      // Desktop window and structured-diff client receive real 1-based line starts.
      for (const port of [window, modern]) {
        const tool = port.entries(id).find((e) => e.id === 't:fc-1') as ToolEntry | undefined
        expect(tool?.content).toEqual([
          {
            type: 'diff',
            path: filePath,
            oldStart: 12,
            newStart: 12,
            oldText: 'line12\nline13\nline14',
            newText: 'line12\nLINE13\nline14',
          },
        ])
      }

      // Legacy client receives plain diffs stripped of structured fields, both live and via sessions.entry/open.
      const legacyTool = legacy.entries(id).find((e) => e.id === 't:fc-1') as ToolEntry | undefined
      expect(legacyTool?.content).toEqual([
        {
          type: 'diff',
          path: filePath,
          oldText: 'line12\nline13\nline14',
          newText: 'line12\nLINE13\nline14',
        },
      ])

      const legacyEntry = (await legacy.request('sessions.entry', {
        sessionId: id,
        entryId: 't:fc-1',
      })) as ToolEntry
      expect(legacyEntry.content).toEqual([
        {
          type: 'diff',
          path: filePath,
          oldText: 'line12\nline13\nline14',
          newText: 'line12\nLINE13\nline14',
        },
      ])

      const modernEntry = (await modern.request('sessions.entry', {
        sessionId: id,
        entryId: 't:fc-1',
      })) as ToolEntry
      expect(modernEntry.content).toEqual([
        {
          type: 'diff',
          path: filePath,
          oldStart: 12,
          newStart: 12,
          oldText: 'line12\nline13\nline14',
          newText: 'line12\nLINE13\nline14',
        },
      ])
    })
  })

  describe('Bot first-turn failure returned draft routing and retry clearing (#5607)', () => {
    it('returns a failed Bot first message only to the sending port and clears returned drafts on retry', async () => {
      const host = await startTestHost()
      hosts.push(host)
      const mac = host.connect()
      const win = host.connect({ id: 'win-paired-1', name: 'Windows PC' })

      const bot = await mac.request('bots.create', {
        name: 'Draft Bot',
        handle: 'draft-bot',
        agentId: 'fake-agent',
      })

      // 1. Send first Bot message from Mac that fails silently before producing agent output.
      const { sessionId } = await mac.request('bots.sendMain', {
        botId: bot.id,
        text: '/error --silent --hold 200',
      })
      await mac.open(sessionId)
      await mac.untilEntry(
        sessionId,
        (entry) => entry.kind === 'notice' && entry.cause === 'turn_failed',
      )

      // Mac (the sender) receives session.returned; Windows (other online device) does NOT.
      await mac.until(() =>
        mac.events.some(
          (event) => event.type === 'session.returned' && event.sessionId === sessionId,
        ),
      )
      expect(
        win.events.some(
          (event) => event.type === 'session.returned' && event.sessionId === sessionId,
        ),
      ).toBe(false)
      expect(await win.request('sessions.takeReturned', { sessionId })).toEqual([])

      // 2. Retrying from Mac drops the unclaimed returned record immediately and broadcasts session.returnedCleared.
      win.events.length = 0
      await mac.request('sessions.retry', { sessionId })
      // While the retried turn is still running (--hold 200), the prior unclaimed returned record is already gone.
      expect(await mac.request('sessions.takeReturned', { sessionId })).toEqual([])
      await win.until(() =>
        win.events.some(
          (event) =>
            event.type === 'session.returnedCleared' &&
            event.sessionId === sessionId &&
            event.text === '/error --silent --hold 200',
        ),
      )
      expect(
        win.events.find(
          (event) => event.type === 'session.returnedCleared' && event.sessionId === sessionId,
        ),
      ).toMatchObject({
        type: 'session.returnedCleared',
        sessionId,
        text: '/error --silent --hold 200',
        attachmentIds: [],
      })
    })
  })

  describe('agentProviders.setOfficialDisabled limit cleanup (#6702)', () => {
    it('clears cached official limits in agent.status and state/agents.json on toggle and startup restore', async () => {
      const dir = await tempFolder('kettu-official-disabled-')
      const stateDir = path.join(dir, 'state')
      const agentsJsonPath = path.join(stateDir, 'agents.json')
      await mkdir(stateDir, { recursive: true })
      await writeFile(
        agentsJsonPath,
        JSON.stringify({
          version: 1,
          agents: {
            codex: {
              account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
              limits: [
                {
                  window: 'seven_day',
                  label: 'Weekly',
                  usedPercent: 95,
                  resetsAt: 1_770_600_000_000,
                  state: 'warning',
                  observedAt: 1_770_000_000_000,
                },
              ],
            },
          },
        }),
      )

      const host1 = await startTestHost({
        userDataPath: dir,
        fakeAs: ['codex'],
        protocols: { codex: 'codex-app-server' },
      })
      hosts.push(host1)
      const port = host1.connect()

      const beforeList = await port.request('agents.list', undefined)
      const beforeCodex = beforeList.find((agent) => agent.id === 'codex')
      expect(beforeCodex?.officialDisabled).toBeUndefined()
      expect(beforeCodex?.limits).toHaveLength(1)

      port.events.length = 0
      await port.request('agentProviders.setOfficialDisabled', {
        agentId: 'codex',
        disabled: true,
      })

      await port.until(() =>
        port.events.some(
          (event) =>
            event.type === 'agent.status' &&
            event.status.id === 'codex' &&
            event.status.officialDisabled === true &&
            event.status.limits.length === 0,
        ),
      )

      const afterList = await port.request('agents.list', undefined)
      const afterCodex = afterList.find((agent) => agent.id === 'codex')
      expect(afterCodex?.officialDisabled).toBe(true)
      expect(afterCodex?.limits).toEqual([])

      await host1.stop()
      hosts.pop()

      const savedAfterToggle = JSON.parse(await readFile(agentsJsonPath, 'utf8')) as {
        agents: { codex?: { limits: unknown[] } }
      }
      expect(savedAfterToggle.agents.codex?.limits).toEqual([])

      // Simulate an upgraded host starting with pre-existing stale limits while officialDisabled is true.
      await writeFile(
        agentsJsonPath,
        JSON.stringify({
          version: 1,
          agents: {
            codex: {
              account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
              limits: [
                {
                  window: 'seven_day',
                  label: 'Weekly',
                  usedPercent: 95,
                  resetsAt: 1_770_600_000_000,
                  state: 'warning',
                  observedAt: 1_770_000_000_000,
                },
              ],
            },
          },
        }),
      )

      const host2 = await startTestHost({
        userDataPath: dir,
        fakeAs: ['codex'],
        protocols: { codex: 'codex-app-server' },
      })
      hosts.push(host2)
      const port2 = host2.connect()
      const restartedList = await port2.request('agents.list', undefined)
      const restartedCodex = restartedList.find((agent) => agent.id === 'codex')
      expect(restartedCodex?.officialDisabled).toBe(true)
      expect(restartedCodex?.limits).toEqual([])

      await host2.stop()
      hosts.pop()

      const savedAfterRestart = JSON.parse(await readFile(agentsJsonPath, 'utf8')) as {
        agents: { codex?: { limits: unknown[] } }
      }
      expect(savedAfterRestart.agents.codex?.limits).toEqual([])
    })

    it('exposes Pi as ready with custom provider MiniMax-M4 in sessions.toolCatalog when official source is disabled (#6793)', async () => {
      const dir = await tempFolder('kettu-pi-custom-provider-6793-')
      const host = await startTestHost({
        userDataPath: dir,
        fakeAs: ['pi'],
      })
      hosts.push(host)
      const port = host.connect()

      // Simulate Pi having no official/native sign-in while official source is disabled.
      await port.request('agentProviders.setOfficialDisabled', {
        agentId: 'pi',
        disabled: true,
      })

      const beforeCatalog = await port.request('sessions.toolCatalog', { agentId: 'pi' })
      expect(beforeCatalog.agents).toEqual([
        expect.objectContaining({
          id: 'pi',
          status: 'needs_sign_in',
          models: null,
        }),
      ])

      const created = await port.request('providers.create', {
        name: 'MiniMax Gateway',
        endpoints: { chat: 'https://gateway.example.com/v1' },
        authKind: 'none',
        models: [
          {
            id: 'MiniMax-M4',
            name: 'MiniMax-M4',
            contextWindow: 200_000,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      })

      await port.request('agentProviders.setSelected', {
        agentId: 'pi',
        selections: [{ providerId: created.id }],
      })

      const listWithProvider = await port.request('agents.list', undefined)
      const piWithProvider = listWithProvider.find((agent) => agent.id === 'pi')
      expect(piWithProvider?.officialDisabled).toBe(true)
      expect(piWithProvider?.hasUsableProvider).toBe(true)

      const encoded = encodeProviderModelChoice(created.id, 'MiniMax-M4')
      const readyCatalog = await port.request('sessions.toolCatalog', { agentId: 'pi' })
      expect(readyCatalog.agents).toEqual([
        expect.objectContaining({
          id: 'pi',
          status: 'ready',
          effortOptionId: 'thought_level',
          models: [
            {
              id: encoded,
              name: 'MiniMax Gateway · MiniMax-M4',
              efforts: ['off', 'minimal', 'low', 'medium', 'high'],
            },
          ],
        }),
      ])

      await port.request('agentProviders.disconnect', {
        agentId: 'pi',
        providerId: created.id,
      })

      const listAfterDisconnect = await port.request('agents.list', undefined)
      const piAfterDisconnect = listAfterDisconnect.find((agent) => agent.id === 'pi')
      expect(piAfterDisconnect?.hasUsableProvider).toBeUndefined()

      const unboundCatalog = await port.request('sessions.toolCatalog', { agentId: 'pi' })
      expect(unboundCatalog.agents).toEqual([
        expect.objectContaining({
          id: 'pi',
          status: 'needs_sign_in',
          models: null,
        }),
      ])
    })
  })
})

describe('ssh.revokeLease', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  it('rejects empty or ambiguous payloads with invalid_params instead of returning revoked: 0', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const port = host.connect()

    await expect(
      port.request('ssh.revokeLease', {} as unknown as SshRevokeLeaseParams),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      port.request('ssh.revokeLease', { all: false } as unknown as SshRevokeLeaseParams),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      port.request('ssh.revokeLease', {
        all: true,
        leaseId: 'lease-1',
      } as unknown as SshRevokeLeaseParams),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(port.request('ssh.revokeLease', buildSshRevokeLeaseParams())).resolves.toEqual({
      revoked: 0,
    })
    await expect(
      port.request('ssh.revokeLease', buildSshRevokeLeaseParams({ id: 'missing-lease' })),
    ).resolves.toEqual({ revoked: 0 })
  })
})

describe('Follow Codex permission mode end-to-end (#7378)', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  it("offers Kettu's own modes for an agent that was never used (#10794)", async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const list = await window.request('agents.options', undefined)
    const omp = list.find((entry) => entry.agentId === 'omp')
    expect(omp?.config.map((option) => option.category)).toEqual(['mode'])
    expect(omp?.config[0]?.choices?.map((choice) => choice.value)).toEqual([
      'default',
      'auto',
      'plan',
      'full-access',
    ])
    // Its models are still to be read.
    expect(omp?.provisional).toBe(true)
    // The modes of another agent are its own to name.
    expect(list.some((entry) => entry.agentId === 'opencode')).toBe(false)
    expect(list.find((entry) => entry.agentId === 'grok')?.config).toHaveLength(1)

    // An entry with nothing but what the user chose is sent with them too.
    await window.request('agents.setPinnedModels', { agentId: 'omp', models: ['some/model'] })
    const last = () =>
      window.events.findLast(
        (event) => event.type === 'agent.options' && event.options.agentId === 'omp',
      )
    await window.until(() => last() !== undefined)
    expect(last()).toMatchObject({
      options: { pinned: ['some/model'], config: [{ category: 'mode' }] },
    })
  })

  it('inherits local Codex config when startModes.codex is unset and preserves explicit overrides and restricted ceilings', async () => {
    const server = new FakeAppServer()
    let threadCount = 0
    server.on('thread/start', (params) => {
      const id = `thread-7378-${++threadCount}`
      const sandbox: ReturnType<typeof threadResponse>['sandbox'] =
        params.sandbox === 'read-only'
          ? { type: 'readOnly', networkAccess: false }
          : params.sandbox === 'workspace-write'
            ? {
                type: 'workspaceWrite',
                writableRoots: [],
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              }
            : { type: 'dangerFullAccess' }
      const approvalPolicy =
        params.approvalPolicy !== undefined
          ? (params.approvalPolicy as 'on-request' | 'never')
          : 'never'
      const approvalsReviewer =
        typeof params.approvalsReviewer === 'string'
          ? (params.approvalsReviewer as 'user' | 'auto_review')
          : 'user'
      return threadResponse(id, {
        cwd: params.cwd as string,
        approvalPolicy,
        approvalsReviewer,
        sandbox,
        thread: {
          ...threadResponse('x').thread,
          id,
          ephemeral: !!params.ephemeral,
        },
      })
    })
    server.on('config/read', () => ({
      config: {
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            sandbox_mode: 'danger-full-access',
            approval_policy: 'never',
          },
        },
      ],
    }))

    const baseSettings: HostSettings = {
      locale: 'en',
      agents: { 'fake-agent': { enabled: true }, codex: { enabled: true } },
      addedAgents: DEFAULT_SETTINGS.addedAgents,
      disabledAgents: DEFAULT_SETTINGS.disabledAgents,
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: {},
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      localizeUpstreamTitles: true,
      sessionTitleConstraints: '',
      thinkingTranslationModel: { mode: 'follow' },
      initialSetupDone: true,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const host = await startTestHost({
      fakeAppServer: server,
      settings: baseSettings,
      sessionTimings: { flushMs: 0 },
    })
    hosts.push(host)
    const window = host.connect()

    const codexOptions = async () => {
      const list = await window.request('agents.options', undefined)
      return list.find((entry) => entry.agentId === 'codex')
    }

    // 1. "Follow Codex" (default empty startModes) omits overrides and reflects dangerFullAccess + never.
    const followSession = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
    })
    await window.open(followSession.id)
    await window.untilStatus(followSession.id, 'ready')

    const followThreadStart = server.sent('thread/start').find((req) => req.ephemeral === false)
    expect(followThreadStart).toBeDefined()
    expect(followThreadStart).not.toHaveProperty('approvalPolicy')
    expect(followThreadStart).not.toHaveProperty('approvalsReviewer')
    expect(followThreadStart).not.toHaveProperty('sandbox')
    expect(window.thread(followSession.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent-full-access',
    )
    expect((await codexOptions())?.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent-full-access',
    )
    expect((await codexOptions())?.startMode).toBeUndefined()

    // 2. Explicit settings.startModes.codex = 'read-only' passes explicit overrides without clobbering
    // the cached native default observed from local Codex config.
    await host.host.updateSettings({
      ...baseSettings,
      startModes: { codex: 'read-only' },
    })
    const beforeExplicit = server.sent('thread/start').length
    const explicitSession = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
    })
    await window.open(explicitSession.id)
    await window.untilStatus(explicitSession.id, 'ready')

    const explicitStart = server
      .sent('thread/start')
      .slice(beforeExplicit)
      .find((r) => !r.ephemeral)
    expect(explicitStart).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    expect(
      window.thread(explicitSession.id).session.config.find((o) => o.id === 'mode')?.value,
    ).toBe('read-only')
    expect((await codexOptions())?.startMode).toBe('read-only')
    expect((await codexOptions())?.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent-full-access',
    )

    // 3. Clearing startModes.codex back to "Follow Codex" restores the cached native default
    // without letting explicit overrides poison it, while restricted sub-sessions, cross-scope
    // starts, and scope-gated sessions NEVER escalate via permissive local config.
    await host.host.updateSettings({
      ...baseSettings,
      startModes: {},
    })
    expect((await codexOptions())?.startMode).toBeUndefined()
    expect((await codexOptions())?.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent-full-access',
    )

    const beforeSub = server.sent('thread/start').length
    const restrictedSub = await host.host.sessions.create({
      agentId: 'codex',
      projectPath: host.project,
      parentId: explicitSession.id,
      startedBy: explicitSession.id,
      startedMode: { starter: 1, wanted: null },
    })
    await window.open(restrictedSub.id)
    await window.untilStatus(restrictedSub.id, 'ready')

    const restrictedStart = server
      .sent('thread/start')
      .slice(beforeSub)
      .find((r) => !r.ephemeral)
    expect(restrictedStart).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    expect(window.thread(restrictedSub.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'read-only',
    )

    const beforeCross = server.sent('thread/start').length
    const crossScopeSub = await host.host.sessions.create({
      agentId: 'codex',
      projectPath: host.project,
      startedBy: 'plugin:test',
      startedMode: { starter: null, wanted: null },
    })
    await window.open(crossScopeSub.id)
    await window.untilStatus(crossScopeSub.id, 'ready')
    const crossStart = server
      .sent('thread/start')
      .slice(beforeCross)
      .find((r) => !r.ephemeral)
    expect(crossStart).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })
    expect(window.thread(crossScopeSub.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent',
    )

    const beforeScoped = server.sent('thread/start').length
    const scopedSession = await host.host.sessions.create({
      agentId: 'codex',
      projectPath: host.project,
      scope: { level: 'read', web: false },
    })
    await window.open(scopedSession.id)
    await window.untilStatus(scopedSession.id, 'ready')
    const scopedStart = server
      .sent('thread/start')
      .slice(beforeScoped)
      .find((r) => !r.ephemeral)
    expect(scopedStart).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    expect(window.thread(scopedSession.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'read-only',
    )
  })

  it('keeps danger-full-access + on-request as danger-full-access-ask across Follow Codex prepare, first turn, startMode toggle, and clamping (#8544)', async () => {
    const server = new FakeAppServer()
    let threadCount = 0
    server.on('thread/start', (params) => {
      const id = `thread-8544-${++threadCount}`
      const sandbox: ReturnType<typeof threadResponse>['sandbox'] =
        params.sandbox === 'read-only'
          ? { type: 'readOnly', networkAccess: false }
          : params.sandbox === 'workspace-write'
            ? {
                type: 'workspaceWrite',
                writableRoots: [],
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              }
            : { type: 'dangerFullAccess' }
      const approvalPolicy =
        params.approvalPolicy !== undefined
          ? (params.approvalPolicy as 'on-request' | 'never')
          : 'on-request'
      const approvalsReviewer =
        typeof params.approvalsReviewer === 'string'
          ? (params.approvalsReviewer as 'user' | 'auto_review')
          : 'user'
      return threadResponse(id, {
        cwd: params.cwd as string,
        approvalPolicy,
        approvalsReviewer,
        sandbox,
        thread: {
          ...threadResponse('x').thread,
          id,
          ephemeral: !!params.ephemeral,
        },
      })
    })
    // Named after its thread, since the title's turn may come first.
    server.on('turn/start', ({ threadId }) => ({ turn: turn(`turn-of-${String(threadId)}`) }))
    server.on('config/read', () => ({
      config: {
        sandbox_mode: 'danger-full-access',
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            sandbox_mode: 'danger-full-access',
          },
        },
      ],
    }))

    const baseSettings: HostSettings = {
      locale: 'en',
      agents: { 'fake-agent': { enabled: true }, codex: { enabled: true } },
      addedAgents: DEFAULT_SETTINGS.addedAgents,
      disabledAgents: DEFAULT_SETTINGS.disabledAgents,
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: {},
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      localizeUpstreamTitles: true,
      sessionTitleConstraints: '',
      thinkingTranslationModel: { mode: 'follow' },
      initialSetupDone: true,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const host = await startTestHost({
      fakeAppServer: server,
      settings: baseSettings,
      sessionTimings: { flushMs: 0 },
    })
    hosts.push(host)
    const window = host.connect()

    const codexOptions = async () => {
      const list = await window.request('agents.options', undefined)
      return list.find((entry) => entry.agentId === 'codex')
    }

    // 1. Prepared + adopted session under Follow Codex exposes danger-full-access-ask and omits overrides.
    const prepared = await window.request('sessions.prepare', {
      agentId: 'codex',
      projectPath: host.project,
    })
    const preparedMode = prepared.prepared?.config.find((o) => o.id === 'mode')
    expect(preparedMode?.value).toBe('danger-full-access-ask')
    expect(preparedMode?.choices?.find((c) => c.value === 'danger-full-access-ask')?.name).toBe(
      'Full access (on request)',
    )
    const followStart = server.sent('thread/start').find((req) => req.ephemeral === false)
    expect(followStart).not.toHaveProperty('approvalPolicy')
    expect(followStart).not.toHaveProperty('approvalsReviewer')
    expect(followStart).not.toHaveProperty('sandbox')

    const adopted = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
      preparedId: prepared.id,
      options: { mode: 'danger-full-access-ask' },
      prompt: [{ type: 'text', text: 'check first turn' }],
    })
    expect(adopted.id).toBe(prepared.id)
    await window.open(adopted.id)
    // The thread that writes the title has a turn of its own.
    const { acpSessionId } = window.thread(adopted.id).session
    const turns = () =>
      server.sent('turn/start').filter(({ threadId }) => threadId === acpSessionId)
    await vi.waitFor(() => expect(turns()).toHaveLength(1))
    const [firstTurn] = turns()
    expect(firstTurn).not.toHaveProperty('approvalPolicy')
    expect(firstTurn).not.toHaveProperty('approvalsReviewer')
    expect(firstTurn).not.toHaveProperty('sandboxPolicy')
    const turnId = (firstTurn?.threadId as string) ?? ''
    server.notify('turn/completed', {
      threadId: turnId,
      turn: { id: `turn-of-${turnId}`, items: [], status: 'completed', error: null },
    })
    await window.untilStatus(adopted.id, 'ready')
    expect(window.thread(adopted.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'danger-full-access-ask',
    )
    expect((await codexOptions())?.config.find((o) => o.id === 'mode')?.value).toBe(
      'danger-full-access-ask',
    )

    // 2. Temporary explicit startModes.codex = 'read-only' must not clobber cached danger-full-access-ask.
    await host.host.updateSettings({
      ...baseSettings,
      startModes: { codex: 'read-only' },
    })
    const beforeExplicit = server.sent('thread/start').length
    const explicitSession = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
    })
    await window.open(explicitSession.id)
    await window.untilStatus(explicitSession.id, 'ready')
    expect(
      server
        .sent('thread/start')
        .slice(beforeExplicit)
        .find((r) => !r.ephemeral),
    ).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    expect((await codexOptions())?.config.find((o) => o.id === 'mode')?.value).toBe(
      'danger-full-access-ask',
    )
    expect(
      (await codexOptions())?.config
        .find((o) => o.id === 'mode')
        ?.choices?.some((c) => c.value === 'danger-full-access-ask'),
    ).toBe(true)

    // 3. Clearing startModes back to Follow Codex keeps danger-full-access-ask while cross-scope
    // starts clamp to agent (workspace-write + auto_review) and never inherit danger-full-access.
    await host.host.updateSettings({
      ...baseSettings,
      startModes: {},
    })
    const beforeCross = server.sent('thread/start').length
    const crossScopeSub = await host.host.sessions.create({
      agentId: 'codex',
      projectPath: host.project,
      startedBy: 'plugin:test',
      startedMode: { starter: null, wanted: null },
    })
    await window.open(crossScopeSub.id)
    await window.untilStatus(crossScopeSub.id, 'ready')
    expect(
      server
        .sent('thread/start')
        .slice(beforeCross)
        .find((r) => !r.ephemeral),
    ).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    })
    expect(window.thread(crossScopeSub.id).session.config.find((o) => o.id === 'mode')?.value).toBe(
      'agent',
    )
  })
})

describe('the last used agent (#8054, #6874)', () => {
  it('follows the sessions the user starts or switches, from any device, and no others', async () => {
    const host = await startTestHost({ fakeAs: ['pi', 'opencode'] })
    try {
      const window = host.connect()
      const phone = host.connect({
        id: 'd'.repeat(32),
        name: 'Phone',
        platform: 'ios',
      } as PortDevice)
      const used = () =>
        host.sent.flatMap((message) =>
          message.type === 'host:agent-used' ? [message.agentId] : [],
        )
      const content = [{ type: 'text' as const, text: 'hello' }]
      const start = { projectPath: host.project, prompt: content }

      const own = await window.request('sessions.create', { ...start, agentId: 'pi' })
      expect(used()).toEqual(['pi'])
      await phone.request('sessions.create', { ...start, agentId: 'opencode' })
      expect(used()).toEqual(['pi', 'opencode'])

      const child = await window.request('sessions.create', {
        ...start,
        agentId: 'pi',
        parentId: own.id,
      })
      await window.request('sessions.create', {
        ...start,
        agentId: 'pi',
        remoteStartedBy: { hostId: 'e'.repeat(32), sessionId: 's-elsewhere' },
      })
      expect(used()).toEqual(['pi', 'opencode'])

      await window.open(own.id)
      await window.open(child.id)
      await window.untilStatus(own.id, 'ready')
      await window.untilStatus(child.id, 'ready')
      await window.request('sessions.switchAgent', {
        sessionId: child.id,
        agentId: 'opencode',
        content,
      })
      expect(used()).toEqual(['pi', 'opencode'])
      await window.request('sessions.switchAgent', {
        sessionId: own.id,
        agentId: 'opencode',
        content,
      })
      expect(used()).toEqual(['pi', 'opencode', 'opencode'])
    } finally {
      await host.stop()
    }
  })
})

describe('listing translation', () => {
  it('says that no agent can translate, and logs it without the text', async () => {
    // Without deletion no session can be hidden, so nothing may run in the background.
    const host = await startTestHost({ agentEnv: { FAKE_AGENT_WITHOUT: 'delete,close' } })
    try {
      const text = 'Builds the private quarterly numbers page.'
      await expect(
        host.connect().request('market.translateListing', { text, language: 'zh-CN' }),
      ).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining('lightweight tasks') as string,
      })
      const { diagnostics } = host.host as unknown as { diagnostics: Diagnostics }
      const logged = diagnostics.logEntries().filter((entry) => entry.level === 'warn')
      expect(logged.map((entry) => entry.message)).toContainEqual(
        expect.stringMatching(/could not translate a listing: no-(?:hidden-)?agent/),
      )
      expect(JSON.stringify(diagnostics.logEntries())).not.toContain('quarterly')
    } finally {
      await host.stop()
    }
  })
})
