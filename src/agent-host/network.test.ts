import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import { MINION } from './agents/minion'
import { Diagnostics } from './diagnostics'
import type { Env } from './find-command'
import { parseBundled } from './harness-versions'
import { fetchThrough, hostFetch, HostNetwork, installNetwork, loopbackFetch } from './network'
import type { SystemProxyResolver } from './proxy-resolve'
import { TextRing } from './ring'
import { EnvironmentService } from './shell-env'
import { tempFolder } from './testing/temp'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))))
})

/** A proxy that answers plain requests itself and refuses tunnels, and what it was asked for. */
async function fakeProxy(): Promise<{ url: string; pac: string; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((req, res) => {
    asked.push(req.url ?? '')
    res.end('{}')
  })
  server.on('connect', (req, socket) => {
    asked.push(req.url ?? '')
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url: `http://${host}`, pac: `PROXY ${host}`, asked }
}

async function environment(base: Env = {}): Promise<EnvironmentService> {
  const env = new EnvironmentService({
    platform: 'linux',
    nodeRuntime: { command: process.execPath, env: {} },
    baseEnv: base,
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })
  await env.ready()
  return env
}

const network = (env: EnvironmentService, resolveSystemProxy: SystemProxyResolver): HostNetwork =>
  new HostNetwork({ env, platform: 'linux', resolveSystemProxy })

describe("the host's way out", () => {
  it("takes the system's proxy only where the settings and variables name none", async () => {
    const [system, custom, variable, own] = await Promise.all([1, 2, 3, 4].map(fakeProxy))
    const env = await environment()
    const net = network(env, async () => system!.pac)
    await (await net.fetch('http://a.test/system')).text()
    expect(system!.asked).toEqual(['http://a.test/system'])

    const withVariable = network(
      await environment({ HTTP_PROXY: variable!.url }),
      async () => system!.pac,
    )
    await (await withVariable.fetch('http://a.test/variable')).text()
    expect(variable!.asked).toEqual(['http://a.test/variable'])

    env.setProxy({ mode: 'custom', url: custom!.url, noProxy: '' })
    env.setAgentProxies({ codex: { mode: 'custom', url: own!.url, noProxy: '' } })
    await (await net.fetch('http://a.test/custom')).text()
    await (await net.fetchFor('codex')('http://a.test/own')).text()
    expect(custom!.asked).toEqual(['http://a.test/custom'])
    expect(own!.asked).toEqual(['http://a.test/own'])

    expect(system!.asked).toHaveLength(1)
  })

  it('takes no proxy at all where the setting is none', async () => {
    const env = await environment({ HTTPS_PROXY: 'http://variable.test:1' })
    const net = network(env, async () => 'PROXY system.test:1')
    const url = new URL('https://a.test/')
    env.setAgentProxies({ codex: { mode: 'direct' } })
    expect((await net.proxyFor(url)).url).toBe('http://variable.test:1')
    expect((await net.proxyFor(url, 'codex')).url).toBeNull()
    env.setProxy({ mode: 'off' })
    expect((await net.proxyFor(url)).url).toBeNull()
    expect(await net.toolEnv()).toEqual({})
  })

  it('serves code that was handed none, until its host is gone', async () => {
    const system = await fakeProxy()
    const release = installNetwork(network(await environment(), async () => system.pac))
    try {
      await (await hostFetch('http://a.test/host')).text()
      await (await fetchThrough(() => ({}), 'linux')('http://a.test/through')).text()
      expect(system.asked).toEqual(['http://a.test/host', 'http://a.test/through'])
      await expect(loopbackFetch('http://a.test/')).rejects.toThrow('not on this computer')
    } finally {
      release()
    }
    const byVariable = fetchThrough(() => ({ HTTP_PROXY: system.url }), 'linux')
    await (await byVariable('http://a.test/variables')).text()
    expect(system.asked).toHaveLength(3)
  })

  it("keeps a proxy's sign-in out of the error of a failed request", async () => {
    const proxy = await fakeProxy()
    const address = proxy.url.replace('//', '//ann:p%40ss@')
    const net = network(await environment({ HTTPS_PROXY: address }), async () => null)
    const error = (await net.fetch('https://a.test/').catch((e: unknown) => e)) as Error
    const cause = error.cause as Error
    for (const text of [error.message, error.stack, cause.message, cause.stack]) {
      expect(text).not.toMatch(/ann|p%40ss/)
    }
    expect(proxy.asked).toEqual(['a.test:443'])
  })
})

describe('the variables of a program that installs or updates', () => {
  it("holds the system's proxy, and keeps a registry it is not used for direct", async () => {
    const home = await tempFolder('kettu-network-home-')
    await writeFile(path.join(home, '.npmrc'), '@corp:registry=https://npm.corp.test/api/\n')
    const env = await environment({ HOME: home, NO_PROXY: '.lan' })
    env.setConfigFolders({ codex: { variable: 'CODEX_HOME', path: '/elsewhere' } })
    const net = network(env, async (url) =>
      new URL(url).hostname === 'npm.corp.test' ? 'DIRECT' : 'PROXY system.test:7890',
    )
    const tools = await net.toolEnv('codex')
    expect(tools).toMatchObject({
      HTTP_PROXY: 'http://system.test:7890',
      https_proxy: 'http://system.test:7890',
    })
    expect(tools.NO_PROXY).toMatch(/^\.lan,localhost,127\.0\.0\.1,::1,.*,npm\.corp\.test$/)
    expect(tools).not.toHaveProperty('CODEX_HOME')
  })

  it('stays as it is where a variable or a setting names the proxy, or there is none', async () => {
    const variables = {
      HTTPS_PROXY: 'http://variable.test:1',
      HTTP_PROXY: 'http://variable.test:1',
    }
    const env = await environment(variables)
    const net = network(env, async () => 'PROXY system.test:7890')
    expect(await net.toolEnv()).toEqual(env.toolEnv())
    env.setAgentProxies({ codex: { mode: 'custom', url: 'http://own.test:2', noProxy: '' } })
    expect((await net.toolEnv('codex')).HTTPS_PROXY).toBe('http://own.test:2')

    const direct = await environment({ PATH: '/bin' })
    expect(await network(direct, async () => 'DIRECT').toolEnv()).toEqual({ PATH: '/bin' })
  })

  it('reaches the program an agent is installed with, and the listings it is found in', async () => {
    const root = await tempFolder('kettu-network-tools-')
    const windows = process.platform === 'win32'
    const uvx = path.join(root, 'bin', windows ? 'uvx.cmd' : 'uvx')
    await mkdir(path.dirname(uvx))
    await writeFile(uvx, '#!/bin/sh\nexit 0\n')
    if (!windows) await chmod(uvx, 0o755)
    const system = await fakeProxy()
    const platform = process.platform
    const env = await environment({ PATH: path.dirname(uvx), HOME: root })
    const settings: HostSettings = {
      ...(DEFAULT_SETTINGS as unknown as HostSettings),
      locale: 'en',
      agents: {},
      addedAgents: [],
      disabledAgents: [],
      downloadService: true,
    }
    const ran: Env[] = []
    const agents = new AgentManager({
      catalog: [MINION],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.0.0-test',
      env,
      network: network(env, async () => system.pac),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('nothing is launched here')
        },
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: path.join(root, 'harnesses'),
      bundled: parseBundled({
        registry: { agents: [] },
        kettu: { minion: { version: '0.1.45' } },
      }),
      probeCli: async () => ({ version: '0.13.0' }),
      runProgram: async (run) => {
        ran.push(run.env)
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: 'Python 3.12.0\n',
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    try {
      // The proxy refuses the tunnel, so the check fails; it was asked for one, though.
      await expect(agents.checkUpdates()).rejects.toThrow()
      expect(system.asked).toContain('download.kettu.sh:443')
      await agents.install('minion')
      expect(ran.at(-1)?.HTTPS_PROXY).toBe(system.url)
    } finally {
      await agents.stopAll()
    }
  })
})
