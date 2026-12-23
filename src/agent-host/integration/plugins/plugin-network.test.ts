// A real script in the plugin host, against a whole agent host: what it listens on, asks, and adds.

import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { PluginWidestMode } from '@shared/plugin-controls'
import { actionTrigger } from '@shared/plugin-views'
import { processLauncher, type AgentLauncher } from '../../agent-manager/deps'
import type { Env } from '../../find-command'
import { startTestHost, type TestHost, type TestHostOptions } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const KEY = 'sk-plugin-secret-key-0123456789'

const SCRIPT = `
  exports.api = (name, args) => kettu.call(name, ...args)
  exports.say = (text) => {
    console.log('I listen on ' + text)
    throw new Error('Nobody came to ' + text)
  }
  exports.heard = () => globalThis.deltas ?? []
  kettu.on('models.delta', (delta) => {
    globalThis.deltas = [...(globalThis.deltas ?? []), delta]
  })
  kettu.on('network.request', async (request) => {
    if (request.path === '/large') {
      let size = 0
      for (;;) {
        const part = await kettu.call('network.read', request.bodyHandle, { encoding: 'base64' })
        size += (part.data.length / 4) * 3 - (part.data.match(/=*$/)[0].length)
        if (part.done) return { body: String(size) }
      }
    }
    if (request.path === '/parts') {
      setTimeout(async () => {
        await kettu.call('network.write', request.id, 'two')
        await kettu.call('network.finish', request.id)
      }, 20)
      return { headers: { 'Content-Type': 'text/event-stream' }, body: 'one ', more: true }
    }
    return { status: 201, headers: { 'X-Seen': request.query.name }, body: request.body }
  })
`

describe('a plugin that reaches the network, listens and adds models and agents', () => {
  const hosts: TestHost[] = []
  const servers: Server[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    for (const server of servers.splice(0)) server.close()
  })

  async function serve(
    answer: (
      request: IncomingMessage,
      body: string,
    ) => { status?: number; type?: string; body: string },
  ): Promise<string> {
    const server = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => (body += chunk))
      request.on('end', () => {
        const { status = 200, type = 'text/plain', body: text } = answer(request, body)
        response.writeHead(status, { 'content-type': type })
        response.end(text)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  async function started(options: TestHostOptions = {}) {
    const host = await startTestHost({ pluginHost: true, fakeAs: ['plugin'], ...options })
    hosts.push(host)
    const window = host.connect()
    const folder = path.join(await tempFolder('kettu-plugin-network-'), 'reach')
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'reach',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            actions: [{ id: 'wake', title: 'Wake' }],
            permissions: [
              'network:*',
              'network.custom',
              'network.listen',
              'models.ask',
              'providers.register',
              'providers.read',
              'agents.register',
              'usage.read',
              'tools',
              'sessions.start',
            ],
            settings: [
              { key: 'server', type: 'url', title: 'Server' },
              { key: 'apiKey', type: 'secret', title: 'API key' },
            ],
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    const { id } = await window.request('plugins.install', { token: plan.token })
    const { pluginHost } = host.host as unknown as {
      pluginHost: {
        activate(id: string, trigger: string): Promise<void>
        call(id: string, name: string, args: unknown[]): Promise<unknown>
      }
    }
    const wake = () => pluginHost.activate(id, actionTrigger('wake'))
    await wake()
    const call = <T>(name: string, ...args: unknown[]): Promise<T> =>
      pluginHost.call(id, 'api', [name, args]) as Promise<T>
    const heard = () => pluginHost.call(id, 'heard', [])
    const say = (text: string) => pluginHost.call(id, 'say', [text])
    const page = async () =>
      (await window.request('plugins.list', undefined)).plugins.find((item) => item.id === id)!
    return { host, window, id, call, heard, say, page, wake }
  }

  it('answers requests of programs on this computer, in parts too, until it stops', async () => {
    const { window, id, call, say, page, wake } = await started()
    const { url, port } = await call<{ url: string; port: number }>('network.listen', {
      name: 'Hook',
    })
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{32}$/)
    expect((await page()).listeners).toEqual([{ name: 'Hook', address: url, lanAddress: null }])

    // What the plugin logs of its address, the page shows without its secret.
    await expect(say(url)).rejects.toThrow('Nobody came')
    await vi.waitFor(async () => {
      const { logs } = await window.request('plugins.logs', { pluginId: id })
      const text = logs.map((line) => line.text).join('\n')
      expect(text).toContain(`I listen on http://127.0.0.1:${port}/<redacted>`)
      expect(text).not.toContain(new URL(url).pathname.slice(1))
    })

    const said = await fetch(`${url}/hello?name=Ada`, { method: 'POST', body: 'hi' })
    expect([said.status, said.headers.get('x-seen'), await said.text()]).toEqual([201, 'Ada', 'hi'])
    const large = Buffer.alloc(3 * 1024 * 1024, 7)
    const counted = await fetch(`${url}/large`, { method: 'POST', body: large })
    expect(await counted.text()).toBe(String(large.length))
    expect(await (await fetch(`${url}/parts`)).text()).toBe('one two')
    expect((await fetch(`http://127.0.0.1:${port}/guess`)).status).toBe(404)

    await window.request('plugins.setEnabled', { pluginId: id, enabled: false })
    await expect(fetch(url)).rejects.toThrow()
    // Its address is the same once it is back.
    await window.request('plugins.setEnabled', { pluginId: id, enabled: true })
    await wake()
    expect(await call('network.listen', { name: 'Hook' })).toMatchObject({ url })
  })

  it('adds a model provider with the key the user entered, which it never gets back', async () => {
    const seen: { authorization: string | undefined; body: string }[] = []
    const server = await serve((request, body) => {
      seen.push({ authorization: request.headers.authorization, body })
      const delta = (text: string) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
      const usage = { prompt_tokens: 12, completion_tokens: 5 }
      return {
        type: 'text/event-stream',
        body: `${delta('{"yes"')}${delta(':1}')}data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`,
      }
    })
    const { window, id, call, heard } = await started()
    const provider = {
      id: 'mine',
      name: 'Mine',
      protocol: 'chat',
      baseUrl: `${server}/v1`,
      models: ['small', { id: 'large', name: 'Large', contextWindow: 200_000 }],
      keySetting: 'apiKey',
    }
    // The address is on this computer, so the user has to have typed it.
    await expect(call('providers.register', provider)).rejects.toThrow('private network')
    await window.request('plugins.setSetting', { pluginId: id, key: 'server', value: server })
    await window.request('plugins.setSecret', { pluginId: id, key: 'apiKey', value: KEY })
    const added = await call('providers.register', provider)
    expect(added).toEqual({ provider: `${id}-mine` })

    const providers = async () =>
      (await window.request('providers.list', undefined)).filter((item) => item.id === `${id}-mine`)
    expect(await providers()).toMatchObject([{ kind: 'plugin', name: 'Mine', key: { set: true } }])
    const listed = await call('providers.list')
    expect(
      JSON.stringify([
        added,
        listed,
        await call('providers.update', { id: 'mine', name: 'My own' }),
      ]),
    ).not.toContain(KEY)
    expect(await providers()).toMatchObject([
      { name: 'My own', models: [{ id: 'small' }, { id: 'large' }] },
    ])

    // Which models are in the menu is the user's choice and outlives what the plugin says next; the
    // name, address and key are the plugin's to say.
    const providerId = `${id}-mine`
    const [mine] = await providers()
    const models = mine!.models.map((model) => ({ ...model, enabled: model.id !== 'large' }))
    const own = { ...models[0]!, id: 'by-hand', name: 'By hand' }
    await window.request('providers.update', { providerId, patch: { models: [...models, own] } })
    await call('providers.update', { id: 'mine', models: ['small', 'large', 'new'] })
    expect((await providers())[0]!.models.map((model) => [model.id, model.enabled])).toEqual([
      ['small', true],
      ['large', false],
      ['new', true],
      ['by-hand', true],
    ])
    await call('providers.update', { id: 'mine', models: ['small', 'large'] })
    expect((await providers())[0]!.models.map((model) => model.id)).toEqual([
      'small',
      'large',
      'by-hand',
    ])
    for (const refused of [
      window.request('providers.update', { providerId, patch: { name: 'Yours' } }),
      window.request('providers.setKey', { providerId, apiKey: 'sk-of-the-user' }),
      window.request('providers.clearKey', { providerId }),
    ]) {
      await expect(refused).rejects.toMatchObject({ code: 'restricted' })
    }

    const answer = await call('models.ask', {
      prompt: 'Is it?',
      provider: `${id}-mine`,
      format: 'json',
      stream: true,
      id: 'q1',
    })
    expect(answer).toMatchObject({
      json: { yes: 1 },
      model: 'small',
      usage: { input: 12, output: 5 },
    })
    expect(seen[0]?.authorization).toBe(`Bearer ${KEY}`)
    await vi.waitFor(async () => {
      const deltas = (await heard()) as { id: string; text: string }[]
      expect(deltas.map((delta) => delta.text).join('')).toBe('{"yes":1}')
    })
    // The usage page names the plugin; to a plugin reading use, no project was worked in.
    const to = Date.now() + 3_600_000
    const range = { dayStarts: [0, to], from: 0, to, scope: 'kettu' as const }
    await vi.waitFor(async () => {
      const { projects } = await window.request('usage.summary', range)
      expect(projects).toMatchObject([{ plugin: 'reach', input: 12, output: 5 }])
    })
    const { buckets } = await call<{ buckets: unknown[] }>('usage.buckets.list', { from: 0, to })
    expect(buckets).toMatchObject([{ projectKey: null, inputTokens: 12, outputTokens: 5 }])

    // The user takes the plugin away, not its provider; off it goes, and back on it comes back.
    await expect(
      window.request('providers.remove', { providerId: `${id}-mine` }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await window.request('plugins.setEnabled', { pluginId: id, enabled: false })
    await vi.waitFor(async () => expect(await providers()).toEqual([]))
    await window.request('plugins.setEnabled', { pluginId: id, enabled: true })
    expect(await providers()).toMatchObject([{ name: 'My own' }])
    await window.request('plugins.uninstall', { pluginId: id })
    await vi.waitFor(async () => expect(await providers()).toEqual([]))
  })

  it('asks the next small model of a provider when its account cannot use one', async () => {
    const asked: string[] = []
    const server = await serve((_request, body) => {
      const { model } = JSON.parse(body) as { model: string }
      asked.push(model)
      if (model === 'one-mini') {
        const error = { code: 'model_not_found', message: 'No such model for this key' }
        return { status: 404, type: 'application/json', body: JSON.stringify({ error }) }
      }
      const chunk = { choices: [{ delta: { content: 'yes' } }] }
      return {
        type: 'text/event-stream',
        body: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
      }
    })
    const { window, id, call } = await started()
    await window.request('plugins.setSetting', { pluginId: id, key: 'server', value: server })
    await window.request('plugins.setSecret', { pluginId: id, key: 'apiKey', value: KEY })
    await call('providers.register', {
      id: 'mine',
      name: 'Mine',
      protocol: 'chat',
      baseUrl: `${server}/v1`,
      models: ['large', 'one-mini', 'two-mini'],
      keySetting: 'apiKey',
    })
    expect(await call('models.ask', { prompt: 'Is it?' })).toMatchObject({
      text: 'yes',
      model: 'two-mini',
    })
    expect(await call('models.ask', { prompt: 'Is it?' })).toMatchObject({
      text: 'yes',
      model: 'two-mini',
    })
    expect(asked).toEqual(['one-mini', 'two-mini', 'two-mini'])
  })

  it('adds an agent that a session runs on, and that leaves with the plugin', async () => {
    const { host, window, id, call } = await started()
    const agentId = `plugin~${id}-helper` as AgentId
    await expect(
      call('agents.register', { id: 'helper', name: 'Helper', command: 'helper --acp' }),
    ).rejects.toThrow('args')
    expect(
      await call('agents.register', {
        id: 'helper',
        name: 'Helper',
        command: 'helper',
        args: ['acp'],
      }),
    ).toEqual({ agent: agentId, available: true })
    const agent = async () =>
      (await window.request('agents.list', undefined)).find((item) => item.id === agentId)
    expect(await agent()).toMatchObject({
      name: 'Helper',
      registered: true,
      isDefault: false,
      plugin: { id, name: 'reach' },
    })

    const session = await window.request('sessions.create', {
      agentId,
      projectPath: host.project,
    })
    await window.open(session.id)
    await window.untilStatus(session.id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Hello' }],
    })
    await window.until(() => window.entries(session.id).some((entry) => entry.kind === 'agent'))
    await window.untilStatus(session.id, 'ready')

    // Another name for the same program ends no session.
    await call('agents.register', {
      id: 'helper',
      name: 'Helper two',
      command: 'helper',
      args: ['acp'],
    })
    expect(await agent()).toMatchObject({ name: 'Helper two', state: 'ready' })

    await window.request('plugins.setEnabled', { pluginId: id, enabled: false })
    await vi.waitFor(async () => expect(await agent()).toBeUndefined())
    await expect(
      window.request('sessions.prompt', {
        sessionId: session.id,
        content: [{ type: 'text', text: 'Still there?' }],
      }),
    ).rejects.toThrow('The plugin that added this agent')
    // Turned on again, it is back before anything wakes its script.
    await window.request('plugins.setEnabled', { pluginId: id, enabled: true })
    expect(await agent()).toMatchObject({ name: 'Helper two' })
  })

  const HELPER = { id: 'helper', name: 'Helper', command: 'helper' }

  it('holds the sessions it starts on its own agent to the widest mode the user lets it have', async () => {
    const { host, window, id, call } = await started()
    const { project } = host
    await window.request('projects.add', { path: project })
    const { agent } = await call<{ agent: AgentId }>('agents.register', HELPER)
    // The agent itself would edit without asking, in modes that Kettu cannot rank.
    await writeFile(path.join(project, '.fake-agent.json'), JSON.stringify({ mode: 'code' }))
    const widest = (widestMode: PluginWidestMode) =>
      window.request('plugins.setControls', { pluginId: id, controls: { widestMode } })
    const modeOf = async (sessionId: string) => {
      await window.open(sessionId)
      await window.untilStatus(sessionId, 'ready')
      return window.thread(sessionId).session.config.find(({ id }) => id === 'mode')?.value
    }
    const byCall = async () =>
      (await call<{ id: string }>('sessions.start', { prompt: 'Go', project, agent })).id
    const byTool = async () => {
      const input = { prompt: 'Go', agent }
      const answer = await call<{ data: { id: string } }>('tools.call', 'start_session', input, {
        project,
      })
      return answer.data.id
    }

    await widest('auto')
    expect(await modeOf(await byCall())).toBe('ask')
    expect(await modeOf(await byTool())).toBe('ask')

    await widest('full-access')
    expect(await modeOf(await byCall())).toBe('code')
    expect(await modeOf(await byTool())).toBe('code')
  })

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it.skipIf(process.platform === 'win32')(
    'starts its agent without the credentials of the user, and ends what that left behind',
    async () => {
      const real = processLauncher(process.platform)
      const environments: Env[] = []
      const children: number[] = []
      const launcher: AgentLauncher = {
        launch: (def, spec, env, output) => {
          environments.push(env)
          const stderr = (text: string): void => {
            const pid = /child pid (\d+)/.exec(text)?.[1]
            if (pid) children.push(Number(pid))
            output.stderr(text)
          }
          return real.launch(def, spec, env, { ...output, stderr })
        },
      }
      // The agent starts a program in a group of its own, which goes on after the agent has ended.
      const agentEnv = { FAKE_AGENT_SPAWN_CHILD: 'detached', OPENAI_API_KEY: KEY }
      const { host, window, id, call } = await started({ launcher, agentEnv })
      await window.request('plugins.setSecret', { pluginId: id, key: 'apiKey', value: 'my-own' })
      const { agent: agentId } = await call<{ agent: AgentId }>('agents.register', {
        ...HELPER,
        env: { HELPER_TOKEN: { secret: 'apiKey' } },
      })
      const run = async () => {
        const { id: sessionId } = await window.request('sessions.create', {
          agentId,
          projectPath: host.project,
        })
        await window.open(sessionId)
        await window.untilStatus(sessionId, 'ready')
        await vi.waitFor(() => expect(children).toHaveLength(environments.length))
        return children.at(-1)!
      }
      const gone = (pid: number) =>
        vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 })

      const first = await run()
      expect(environments[0]).toMatchObject({ HELPER_TOKEN: 'my-own', KETTU_MCP_SESSION: '1' })
      expect(JSON.stringify(environments[0])).not.toContain(KEY)
      expect(alive(first)).toBe(true)
      await window.request('plugins.setEnabled', { pluginId: id, enabled: false })
      await gone(first)

      await window.request('plugins.setEnabled', { pluginId: id, enabled: true })
      const second = await run()
      expect(alive(second)).toBe(true)
      await host.stop()
      await gone(second)
    },
  )
})
