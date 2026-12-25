import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import { checkMcp } from './mcp-check'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

// Answers each request with the next page, its tools given as the JSON the server writes.
const SERVER = `
const pages = JSON.parse(process.argv[2])
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const at = Number(params?.cursor ?? 0)
  const next = at + 1 < pages.length ? ',"nextCursor":"' + (at + 1) + '"' : ''
  const result = method === 'initialize'
    ? JSON.stringify({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } })
    : '{"tools":' + pages[at] + next + '}'
  process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"result":' + result + '}\\n')
})
`

async function check(pages: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-'))
  dirs.push(dir)
  const file = path.join(dir, 'server.cjs')
  await writeFile(file, SERVER)
  const server: MarketServer = {
    id: 'manual:s',
    name: 's',
    title: 's',
    source: 'manual',
    version: null,
    spec: {
      type: 'stdio',
      command: process.execPath,
      args: [file, JSON.stringify(pages)],
      env: [],
    },
    agents: 'all',
    on: true,
  }
  let listed: readonly unknown[] | null = null
  const result = await checkMcp(server, new Map(), {
    env: process.env,
    home: dir,
    platform: process.platform as Platform,
    listed: (tools) => (listed = tools),
  })
  return { result, listed: JSON.stringify(listed) }
}

describe('checkMcp', () => {
  it('hands on the tools of every page as the server wrote them', async () => {
    const first =
      '{"name":"a","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}'
    const second = '{"name":"b","inputSchema":{"type":"object"}}'
    const { result, listed } = await check([`[${first}]`, `[${second}]`])
    expect(result).toMatchObject({ state: 'connected', tools: 2 })
    expect(listed).toBe(`[${first},${second}]`)
  })

  it('takes nothing from a server whose tools are not what the protocol says', async () => {
    const { result, listed } = await check(['[{"name":"a"}]'])
    expect(result).toMatchObject({ state: 'error' })
    expect(listed).toBe('null')
  })

  it('stops on a repeated cursor, keeps already-read tools deduplicated, and logs the server name only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-loop-'))
    dirs.push(dir)
    const file = path.join(dir, 'loop.cjs')
    await writeFile(
      file,
      `
let calls = 0
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'loop', version: '1' } } }) + '\\n')
    return
  }
  calls++
  const cursor = params?.cursor
  const result = cursor === undefined
    ? { tools: [{ name: 'a', inputSchema: { type: 'object' } }], nextCursor: 'c1' }
    : cursor === 'c1' && calls < 10
      ? { tools: [{ name: 'a', inputSchema: { type: 'object' } }, { name: 'b', inputSchema: { type: 'object' } }], nextCursor: 'c1' }
      : { tools: [] }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})
`,
    )
    const server: MarketServer = {
      id: 'manual:loopy',
      name: 'loopy-server',
      title: 'Loopy',
      source: 'manual',
      version: null,
      spec: {
        type: 'stdio',
        command: process.execPath,
        args: [file, '--secret-arg=super-secret-token'],
        env: [],
      },
      agents: 'all',
      on: true,
    }
    const logs: string[] = []
    let listed: readonly unknown[] | null = null
    const result = await checkMcp(server, new Map(), {
      env: process.env,
      home: dir,
      platform: process.platform as Platform,
      listed: (tools) => (listed = tools),
      log: (_level, message) => logs.push(message),
    })
    expect(result).toMatchObject({ state: 'connected', tools: 2 })
    expect((listed as Array<{ name: string }> | null)?.map((t) => t.name)).toEqual(['a', 'b'])
    expect(logs.some((msg) => msg.includes('loopy-server'))).toBe(true)
    expect(logs.every((msg) => !msg.includes('super-secret-token') && !msg.includes(file))).toBe(
      true,
    )
  })

  it('stops on empty pages with a nextCursor and keeps tools already collected', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-check-empty-'))
    dirs.push(dir)
    const file = path.join(dir, 'empty.cjs')
    await writeFile(
      file,
      `
let calls = 0
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'empty', version: '1' } } }) + '\\n')
    return
  }
  calls++
  const result = calls === 1
    ? { tools: [{ name: 'first', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
    : { tools: [], nextCursor: 'p' + (calls + 1) }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})
`,
    )
    const server: MarketServer = {
      id: 'manual:empty',
      name: 'empty-check-server',
      title: 'Empty',
      source: 'manual',
      version: null,
      spec: {
        type: 'stdio',
        command: process.execPath,
        args: [file],
        env: [],
      },
      agents: 'all',
      on: true,
    }
    const logs: string[] = []
    let listed: readonly unknown[] | null = null
    const result = await checkMcp(server, new Map(), {
      env: process.env,
      home: dir,
      platform: process.platform as Platform,
      listed: (tools) => (listed = tools),
      log: (_level, message) => logs.push(message),
    })
    expect(result).toMatchObject({ state: 'connected', tools: 1 })
    expect((listed as Array<{ name: string }> | null)?.map((t) => t.name)).toEqual(['first'])
    expect(logs.some((msg) => msg.includes('empty-check-server'))).toBe(true)
  })
})
