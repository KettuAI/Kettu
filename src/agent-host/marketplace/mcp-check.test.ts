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
})
