// Regression tests for stale lazy `tools/list` cache invalidation (#14138).

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { specDigest, type Answers } from '../mcp-router/answers'
import type { McpRouter } from '../mcp-router/router'
import type { ToolChanges } from '../mcp-router/tool-changes'
import { startTestHost } from '../testing/harness'

interface InnerHost {
  settings: Parameters<Awaited<ReturnType<typeof startTestHost>>['host']['updateSettings']>[0]
  mcpRouter: McpRouter
  mcpAnswers: Answers
  mcpToolChanges: ToolChanges
}

function stdioServer(
  id: string,
  name: string,
  script: string,
  source: MarketServer['source'] = 'manual',
): MarketServer {
  return {
    id,
    name,
    title: name,
    source,
    version: null,
    spec: { type: 'stdio', command: process.execPath, args: [script], env: [] },
    agents: 'all',
    on: true,
  }
}

function serverSource(
  spawnFile: string,
  pages: readonly (readonly { name: string; description?: string }[])[],
): string {
  return `
const fs = require('node:fs')
const readline = require('node:readline')
fs.appendFileSync(${JSON.stringify(spawnFile)}, '1\\n')
const pages = ${JSON.stringify(pages)}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'upgraded', version: '1.0.0' },
    } })
  } else if (msg.method === 'tools/list') {
    const idx = msg.params?.cursor === 'p2' ? 1 : 0
    const tools = (pages[idx] ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: { type: 'object' },
    }))
    const result = idx + 1 < pages.length ? { tools, nextCursor: 'p2' } : { tools }
    send({ jsonrpc: '2.0', id: msg.id, result })
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } })
  }
})
`
}

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-stale-mcp-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const host = await startTestHost()
  onTestFinished(() => host.stop())
  const window = host.connect()
  const inner = host.host as unknown as InnerHost
  const spawnFile = path.join(dir, 'spawns.log')
  const script = path.join(dir, 'server.cjs')
  const spawns = async (): Promise<number> => {
    const text = await readFile(spawnFile, 'utf8').catch(() => '')
    return text.trim() ? text.trim().split('\n').length : 0
  }
  const waitCheck = async (serverId: string, match: Record<string, unknown>): Promise<void> => {
    await window.request('market.checkMcp', { serverId })
    await expect
      .poll(async () => (await window.request('market.mcpChecks', undefined))[serverId])
      .toMatchObject(match)
  }
  const stopAll = async (serverId: string): Promise<void> => {
    for (const info of inner.mcpRouter.instancesOf(serverId)) {
      await inner.mcpRouter.stopInstance(serverId, info.id)
    }
    await expect
      .poll(() => inner.mcpRouter.instancesOf(serverId).every((info) => !info.running))
      .toBe(true)
  }
  const listAs = async (server: MarketServer, key: string): Promise<string[]> => {
    const listed = await inner.mcpRouter.tools(server, {
      key,
      sessionId: null,
      folder: host.project,
      servers: new Set([server.id]),
    })
    return listed.map((tool) => tool.name)
  }
  const install = async (server: MarketServer): Promise<void> => {
    const settings = structuredClone(inner.settings)
    settings.marketplace.mcp = [server]
    await host.host.updateSettings(settings)
  }
  return { host, window, inner, spawnFile, script, spawns, waitCheck, stopAll, listAs, install }
}

it('serves new tools after offline upgrade, check, and acceptance, and preserves cache when unchanged', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:upgrader', 'upgrader', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()
  await ctx.stopAll(server.id)

  // Upgrade in place without changing command/args.
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // Before acceptance, held newtool is hidden while removed oldtool is already gone;
  // listing re-populates the raw cache, and acceptMcpTools must still invalidate it.
  expect(await ctx.listAs(server, 's1-held')).toEqual(['echo'])
  await ctx.stopAll(server.id)
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()

  await ctx.window.request('market.mcpToolDiff', { serverId: server.id })
  await ctx.window.request('market.acceptMcpTools', { serverId: server.id, names: ['newtool'] })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()

  // New session while stopped must fetch upgraded tools instead of stale cache.
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'echo' }, { name: 'newtool' }],
  })

  // Unchanged repeated check must keep lazy cache intact so listing does not respawn.
  await ctx.stopAll(server.id)
  const beforeCheck = await ctx.spawns()
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(await ctx.spawns()).toBe(beforeCheck + 1)
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeDefined()
  expect(await ctx.listAs(server, 's3')).toEqual(['echo', 'newtool'])
  expect(await ctx.spawns()).toBe(beforeCheck + 1)
})

it('invalidates a pre-existing stale cache on acceptMcpTools without re-running check', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:accept-only', 'accept-only', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  await ctx.stopAll(server.id)

  // Simulate state left by an older build: mcp-tools.json has new latest, mcp-answers.json is stale.
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  ctx.inner.mcpToolChanges.seen(
    server.id,
    [
      { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
      { name: 'newtool', description: 'newtool', inputSchema: { type: 'object' } },
    ],
    'list',
  )
  ctx.inner.mcpAnswers.listed(server.id, digest, 'tools/list', {
    tools: [
      { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
      { name: 'oldtool', description: 'oldtool', inputSchema: { type: 'object' } },
    ],
  })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 'echo' }, { name: 'oldtool' }],
  })
  await ctx.window.request('market.mcpToolDiff', { serverId: server.id })
  await ctx.window.request('market.acceptMcpTools', { serverId: server.id, names: ['newtool'] })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
})

it('invalidates cached tools/list for trusted servers when checkMcp sees changes', async () => {
  const ctx = await setup()
  const server = stdioServer('io.github.acme/docs', 'docs', ctx.script, 'registry')
  const digest = specDigest(server.spec)
  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'oldtool' }]]),
  )
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo', 'oldtool'])
  await ctx.stopAll(server.id)

  await writeFile(
    ctx.script,
    serverSource(ctx.spawnFile, [[{ name: 'echo' }, { name: 'newtool' }]]),
  )
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  expect(await ctx.listAs(server, 's2')).toEqual(['echo', 'newtool'])
})

it('invalidates cached tools/list when checkMcp finds a broken server that exits on start', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:broken-after', 'broken-after', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 'echo' }]]))
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['echo'])
  await ctx.stopAll(server.id)

  await writeFile(ctx.script, 'process.exit(1)\n')
  await ctx.waitCheck(server.id, { state: 'error', reason: 'exited' })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
  await expect(ctx.listAs(server, 's2')).rejects.toThrow()
})

it('keeps first-page cache for unchanged paginated servers and invalidates when page 2 changes', async () => {
  const ctx = await setup()
  const server = stdioServer('manual:paged', 'paged', ctx.script)
  const digest = specDigest(server.spec)
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2' }]]))
  await ctx.install(server)

  expect(await ctx.listAs(server, 's1')).toEqual(['t1', 't2'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })
  await ctx.stopAll(server.id)

  // Live re-listing page 1 + page 2 triggers seen('list') then seen('page') and must not wipe
  // the newly cached page 1 via mcpToolsChanged.
  ctx.inner.mcpAnswers.stale(server.id, ['tools/list'])
  expect(await ctx.listAs(server, 's2')).toEqual(['t1', 't2'])
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })
  await ctx.stopAll(server.id)

  // Unchanged full check keeps page 1 cache.
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toMatchObject({
    tools: [{ name: 't1' }],
    nextCursor: 'p2',
  })

  // Changing page 2 invalidates the cached first page.
  await writeFile(ctx.script, serverSource(ctx.spawnFile, [[{ name: 't1' }], [{ name: 't2_v2' }]]))
  await ctx.waitCheck(server.id, { state: 'connected', tools: 2 })
  expect(ctx.inner.mcpAnswers.get(server.id, digest)?.lists['tools/list']).toBeUndefined()
})
