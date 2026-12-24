// The system's proxy on a whole host: an agent's session, a command MCP server and git each get it
// when they start, and the services around this computer do not go through it.

import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import type { Env } from '../find-command'
import { createGitService } from '../git/service'
import { inProcessLauncher, loadFakeAgent, startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const server of servers.splice(0)) server.close()
})

const NO_VARIABLES: Env = Object.fromEntries(
  ['http', 'https', 'all', 'no'].flatMap((name) => [
    [`${name}_proxy`, ''],
    [`${name}_PROXY`.toUpperCase(), ''],
  ]),
)

async function fakeProxy(): Promise<{ pac: string; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((req, res) => {
    asked.push(req.url ?? '')
    res.writeHead(404).end()
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { pac: `PROXY 127.0.0.1:${(server.address() as AddressInfo).port}`, asked }
}

it('reaches sessions, command MCP servers and git, each as it starts', async () => {
  const [first, second] = [await fakeProxy(), await fakeProxy()]
  let pac: string | null = first.pac
  const base = inProcessLauncher(await loadFakeAgent())
  const started: Env[] = []
  const folder = await tempFolder('kettu-system-proxy-host-')
  const seen = path.join(folder, 'mcp-env.json')
  const script = path.join(folder, 'server.cjs')
  await writeFile(
    script,
    `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env))`,
  )
  const host = await startTestHost({
    agentEnv: NO_VARIABLES,
    resolveSystemProxy: async () => pac,
    git: createGitService,
    launcher: {
      launch: (def, spec, env, output) => {
        started.push(env)
        return base.launch(def, spec, env, output)
      },
    },
  })
  hosts.push(host)
  const window = host.connect()
  const { path: projectPath } = await window.request('projects.add', { path: host.project })

  const { id } = await window.request('sessions.create', { agentId: 'fake-agent', projectPath })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const proxy = (from: { pac: string }): string => from.pac.replace('PROXY ', 'http://')
  expect(started.at(-1)).toMatchObject({ HTTPS_PROXY: proxy(first) })
  expect(started.at(-1)!.NO_PROXY).toContain('192.168.0.0/16')

  const server: MarketServer = {
    id: 'server-1',
    name: 'command',
    spec: { type: 'stdio', command: process.execPath, args: [script], env: [] },
    agents: 'all',
    on: true,
  } as unknown as MarketServer
  const { settings } = host.host as unknown as {
    settings: Parameters<TestHost['host']['updateSettings']>[0]
  }
  await host.host.updateSettings({
    ...settings,
    marketplace: { ...settings.marketplace, mcp: [server] },
  })
  await window.request('market.checkMcp', { serverId: 'server-1' })
  await vi.waitFor(async () => {
    expect(JSON.parse(await readFile(seen, 'utf8'))).toMatchObject({ HTTPS_PROXY: proxy(first) })
  })

  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: host.project, stdio: 'ignore' })
  }
  git('init', '-b', 'main')
  git('remote', 'add', 'origin', 'http://git.example.test/a.git')
  // The system's proxy is another one now: what starts next takes it, and what runs keeps its own.
  pac = second.pac
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  await window.request('git.fetch', { projectPath }).catch(() => {})
  expect(second.asked.join()).toContain('http://git.example.test/a.git/')
  expect(first.asked.join()).not.toContain('git.example.test')
  expect(started.at(-1)).toMatchObject({ HTTPS_PROXY: proxy(first) })
})
