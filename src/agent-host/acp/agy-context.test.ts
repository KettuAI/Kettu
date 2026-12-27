import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProgramRun } from '../adapter-install'
import type { McpServer } from '../connection'
import { TextRing } from '../ring'
import {
  AgyContextEstimator,
  agySkillCommandNames,
  estimateAgySkills,
  estimateMcpToolList,
  mapAgyContextBreakdown,
  parseAgySkillsReply,
  readAgyContextBreakdown,
  scanAgySkillsOnDisk,
  type FetchFn,
} from './agy-context'
import { agyConversationDbFile, DEFAULT_AGY_APP_DATA_DIR } from './agy-store'

function finished(stdout: string, extra: Partial<ProgramRun> = {}): ProgramRun {
  return {
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    output: new TextRing(64),
    stdout,
    ...extra,
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('agy-context', () => {
  it('解析 /skills JSON 并过滤 model_invocable 为 false 的技能', () => {
    const parsed = parseAgySkillsReply({
      status: 'SUCCESS',
      command: {
        name: 'skills',
        data: {
          skills: [
            {
              name: 'alpha',
              description: 'Alpha skill description',
              path: '/skills/alpha/SKILL.md',
              model_invocable: true,
            },
            {
              name: 'swarm',
              description: 'Hidden from model',
              path: '/skills/swarm/SKILL.md',
              model_invocable: false,
            },
          ],
        },
      },
    })
    expect(parsed).toHaveLength(2)
    const estimates = estimateAgySkills(parsed!)
    expect(estimates.map((item) => item.name)).toEqual(['alpha'])
    expect(estimates[0]!.tokens).toBeGreaterThan(0)
  })

  it('按工具 schema 字节数估算 MCP 工具列表 token', () => {
    const tools = [
      {
        name: 'create_artifact',
        description: 'Create an artifact with full schema.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        _meta: { 'antigravity/alwaysLoad': true },
      },
      {
        name: 'read_artifact',
        description: 'Read an artifact '.repeat(20),
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ]
    const fullCount = estimateMcpToolList(tools)
    const lazyCount = estimateMcpToolList(tools, { lazy: true })
    expect(fullCount).toBeGreaterThan(100)
    expect(lazyCount).toBeGreaterThan(10)
    expect(lazyCount!).toBeLessThan(fullCount!)
    expect(estimateMcpToolList([{ bad: true }])).toBeNull()
  })

  it('结合 CLI /skills、HTTP MCP tools/list 与磁盘 mcp_config.json 生成定义估算，并缓存结果', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-ctx-'))
    tempDirs.push(home)
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true })
    await writeFile(
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          shadcn: { command: 'npx', args: ['shadcn@latest', 'mcp'] },
          disabledOne: { command: 'echo', disabled: true },
        },
      }),
    )

    let cliCalls = 0
    const run = vi.fn(async () => {
      cliCalls++
      return finished(
        JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'skills',
            data: {
              skills: [
                {
                  name: 'frontend-design',
                  description: 'Design distinctive UI',
                  path: '/home/.agents/skills/frontend-design/SKILL.md',
                  model_invocable: true,
                },
              ],
            },
          },
        }),
      )
    })

    const fetchMock: FetchFn = vi.fn(async (_url, init) => {
      const method = init?.method ?? 'POST'
      if (method === 'DELETE') return new Response(null, { status: 204 })
      const body = JSON.parse(String(init?.body)) as { method: string }
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sid-1' },
        })
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: {
            tools: [
              {
                name: 'list_sessions',
                description: 'List active sessions',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const estimator = new AgyContextEstimator({
      program: 'agy',
      args: [],
      home,
      run,
      fetch: fetchMock,
      now: () => 10_000,
    })

    const servers: McpServer[] = [
      {
        type: 'http',
        name: 'kettu',
        url: 'http://127.0.0.1:9999/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret' }],
      },
    ]

    const first = await estimator.read('/repo', servers)
    expect(first.skills).toEqual([{ name: 'frontend-design', tokens: expect.any(Number) }])
    expect(first.mcpServers).toEqual([
      { name: 'kettu', tokens: expect.any(Number) },
      { name: 'shadcn', tokens: null },
    ])

    // 缓存命中时不再重复调用 agy CLI。
    await estimator.read('/repo', servers)
    expect(cliCalls).toBe(1)
  })

  it('paginates HTTP MCP tools/list safely and stops on empty pages while logging only the server name', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-ctx-paged-'))
    tempDirs.push(home)
    const logs: string[] = []
    let listCalls = 0
    const fetchMock: FetchFn = vi.fn(async (_url, init) => {
      const method = init?.method ?? 'POST'
      if (method === 'DELETE') return new Response(null, { status: 204 })
      const body = JSON.parse(String(init?.body)) as {
        id: number
        method: string
        params?: { cursor?: string }
      }
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sid-paged' },
        })
      }
      listCalls++
      const cursor = body.params?.cursor
      const result =
        cursor === undefined
          ? {
              tools: [{ name: 'one', description: 'First', inputSchema: { type: 'object' } }],
              nextCursor: 'p2',
            }
          : cursor === 'p2'
            ? {
                tools: [
                  { name: 'one', description: 'Dup', inputSchema: { type: 'object' } },
                  { name: 'two', description: 'Second', inputSchema: { type: 'object' } },
                ],
                nextCursor: 'p3',
              }
            : { tools: [], nextCursor: `p${listCalls + 1}` }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const estimator = new AgyContextEstimator({
      home,
      fetch: fetchMock,
      log: (_level, message) => logs.push(message),
    })
    const result = await estimator.read('/repo', [
      {
        type: 'http',
        name: 'paged-http',
        url: 'http://127.0.0.1:9999/secret-path?key=dont-log',
        headers: [{ name: 'Authorization', value: 'Bearer secret-hdr' }],
      },
    ])
    const expected = estimateMcpToolList([
      { name: 'one', description: 'First', inputSchema: { type: 'object' } },
      { name: 'two', description: 'Second', inputSchema: { type: 'object' } },
    ])
    expect(listCalls).toBe(3)
    expect(result.mcpServers).toEqual([{ name: 'paged-http', tokens: expected }])
    expect(logs.some((msg) => msg.includes('paged-http'))).toBe(true)
    expect(
      logs.every(
        (msg) =>
          !msg.includes('secret-path') && !msg.includes('dont-log') && !msg.includes('secret-hdr'),
      ),
    ).toBe(true)

    const lazyEstimator = new AgyContextEstimator({
      home,
      fetch: fetchMock,
      lazyMcp: () => true,
    })
    const lazyResult = await lazyEstimator.read('/repo', [
      {
        type: 'http',
        name: 'paged-http',
        url: 'http://127.0.0.1:9999/lazy',
        headers: [],
      },
    ])
    const expectedLazy = estimateMcpToolList(
      [
        { name: 'one', description: 'First', inputSchema: { type: 'object' } },
        { name: 'two', description: 'Second', inputSchema: { type: 'object' } },
      ],
      { lazy: true },
    )
    expect(lazyResult.mcpServers).toEqual([{ name: 'paged-http', tokens: expectedLazy }])
    expect(expectedLazy!).toBeLessThan(expected!)
  })

  it('agy CLI 未登录或失败时自动回退扫描磁盘上的技能目录', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agy-ctx-disk-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    await mkdir(path.join(home, '.agents', 'skills', 'demo-skill'), { recursive: true })
    await writeFile(
      path.join(home, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Local skill fallback\n---\nBody',
    )

    const estimator = new AgyContextEstimator({
      program: 'agy',
      home,
      run: async (options) => {
        expect(options.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
        options.onOutput?.('Authentication required')
        return finished('', { code: 1, aborted: true })
      },
    })

    const result = await estimator.read(cwd, [])
    expect(result.skills).toEqual([{ name: 'demo-skill', tokens: expect.any(Number) }])
    expect(result.mcpServers).toEqual([])
  })

  it('skips spawning agy -p /skills while busy, falls back to disk scan, and probes CLI once idle', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agy-ctx-busy-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    await mkdir(path.join(home, '.agents', 'skills', 'disk-skill'), { recursive: true })
    await writeFile(
      path.join(home, '.agents', 'skills', 'disk-skill', 'SKILL.md'),
      '---\nname: disk-skill\ndescription: Scanned from disk while busy\n---\nBody',
    )

    let busy = true
    const run = vi.fn(async () =>
      finished(
        JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'skills',
            data: {
              skills: [
                {
                  name: 'cli-skill',
                  description: 'Returned by agy -p /skills once idle',
                  path: '/home/.agents/skills/cli-skill/SKILL.md',
                  model_invocable: true,
                },
              ],
            },
          },
        }),
      ),
    )

    const estimator = new AgyContextEstimator({
      program: 'agy',
      home,
      run,
      now: () => 10_000,
      canSpawnCli: () => !busy,
    })

    // While busy, skip spawning `agy -p /skills` and fall back to scanning disk.
    const duringBusy = await estimator.read(cwd, [])
    expect(run).not.toHaveBeenCalled()
    expect(duringBusy.skills).toEqual([{ name: 'disk-skill', tokens: expect.any(Number) }])

    // Once idle, the uncached fallback lets the next read query the CLI and cache it.
    busy = false
    const afterIdle = await estimator.read(cwd, [])
    expect(run).toHaveBeenCalledTimes(1)
    expect(afterIdle.skills).toEqual([{ name: 'cli-skill', tokens: expect.any(Number) }])

    // Subsequent reads while busy reuse the cached CLI result without spawning `agy`.
    busy = true
    const cachedBusy = await estimator.read(cwd, [])
    expect(run).toHaveBeenCalledTimes(1)
    expect(cachedBusy.skills).toEqual([{ name: 'cli-skill', tokens: expect.any(Number) }])
  })

  it('将本地 gen_metadata 的 10 类上下文构成映射为 Kettu ContextBreakdown 并拆分 MCP 工具', () => {
    const breakdown = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        usage: null,
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 100_000,
          maxContextTokens: 500_000,
          totalTokens: 100_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 3_000, children: [] },
            { name: 'Unspecified', type: 0, source: 1, tokens: 2_000, children: [] },
            {
              name: 'Tools',
              type: 2,
              source: 1,
              tokens: 25_000,
              children: [
                { name: 'read_file', tokens: 10_000 },
                { name: 'mcp_kettu_set_plan', tokens: 8_000 },
                { name: 'mcp_github_get_me', tokens: 5_000 },
              ],
            },
            {
              name: 'Mcp Tools',
              type: 4,
              source: 1,
              tokens: 1_000,
              children: [{ name: 'mcp_servers', tokens: 1_000 }],
            },
            {
              name: 'Skills',
              type: 5,
              source: 1,
              tokens: 4_000,
              children: [{ name: 'frontend-design', tokens: 4_000 }],
            },
            {
              name: 'Rules',
              type: 3,
              source: 1,
              tokens: 5_000,
              children: [{ name: 'user_rules', tokens: 5_000 }],
            },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 60_000, children: [] },
          ],
        },
      },
      12345,
    )

    expect(breakdown).not.toBeNull()
    expect(breakdown!.model).toBe('Gemini 4 Neon (XHigh)')
    expect(breakdown!.used).toBe(100_000)
    expect(breakdown!.size).toBe(500_000)
    const byName = Object.fromEntries(breakdown!.categories.map((c) => [c.name, c.tokens]))
    expect(byName).toEqual({
      'System prompt': 5_000,
      'MCP tools': 14_000,
      'System tools': 12_000,
      Skills: 4_000,
      'Memory files': 5_000,
      Messages: 60_000,
      'Free space': 400_000,
    })
    expect(breakdown!.lists.map((l) => l.name)).toEqual([
      'MCP tools',
      'Skills',
      'Memory files',
      'System tools',
    ])
  })

  it('calibrates overshooting local context estimates against real API input tokens', () => {
    const breakdown = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 12_450,
          outputTokens: 1_200,
          cacheReadTokens: 484_000,
          thinkingOutputTokens: 300,
          responseOutputTokens: 900,
          apiProvider: 'google-gemini',
          requestId: 'req-3128',
        },
        ttftMs: 900,
        streamingDurationMs: 4_000,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 535_321,
          maxContextTokens: 512_000,
          totalTokens: 535_321,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 3_000, children: [] },
            {
              name: 'Tools',
              type: 2,
              source: 1,
              tokens: 18_000,
              children: [
                { name: 'read_file', tokens: 10_000 },
                { name: 'mcp_kettu_set_plan', tokens: 8_000 },
              ],
            },
            {
              name: 'Skills',
              type: 5,
              source: 1,
              tokens: 3_555,
              children: [{ name: 'frontend-design', tokens: 3_555 }],
            },
            {
              name: 'Rules',
              type: 3,
              source: 1,
              tokens: 5_000,
              children: [{ name: 'user_rules', tokens: 5_000 }],
            },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 505_766, children: [] },
          ],
        },
      },
      12345,
    )

    expect(breakdown).not.toBeNull()
    expect(breakdown!.used).toBe(496_450)
    expect(breakdown!.size).toBe(512_000)

    const byName = Object.fromEntries(breakdown!.categories.map((c) => [c.name, c.tokens]))
    expect(byName).toEqual({
      'System prompt': 3_000,
      'MCP tools': 8_000,
      'System tools': 10_000,
      Skills: 3_555,
      'Memory files': 5_000,
      Messages: 466_895,
      'Free space': 15_550,
    })

    const sourceSum = breakdown!.categories
      .filter((c) => c.name !== 'Free space')
      .reduce((sum, c) => sum + c.tokens, 0)
    expect(sourceSum).toBe(496_450)

    // Static child lists stay unchanged when only Messages absorbs the delta.
    expect(breakdown!.lists).toEqual([
      { name: 'MCP tools', items: [{ name: 'kettu', detail: null, tokens: '8k tokens' }] },
      { name: 'Skills', items: [{ name: 'frontend-design', detail: null, tokens: '3.6k tokens' }] },
      { name: 'Memory files', items: [{ name: 'user_rules', detail: null, tokens: '5k tokens' }] },
      { name: 'System tools', items: [{ name: 'read_file', detail: null, tokens: '10k tokens' }] },
    ])
  })

  it('absorbs undershooting estimates (e.g. multimodal chat content) into Messages', () => {
    const breakdown = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: null,
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 50_000,
          outputTokens: 500,
          cacheReadTokens: 100_000,
          thinkingOutputTokens: null,
          responseOutputTokens: null,
          apiProvider: null,
          requestId: null,
        },
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 110_000,
          maxContextTokens: 512_000,
          totalTokens: 110_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 5_000, children: [] },
            { name: 'Tools', type: 2, source: 1, tokens: 15_000, children: [] },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 90_000, children: [] },
          ],
        },
      },
      12345,
    )

    expect(breakdown).not.toBeNull()
    expect(breakdown!.used).toBe(150_000)
    const byName = Object.fromEntries(breakdown!.categories.map((c) => [c.name, c.tokens]))
    expect(byName).toEqual({
      'System prompt': 5_000,
      'System tools': 15_000,
      Messages: 130_000,
      'Free space': 362_000,
    })
  })

  it('proportionally scales buckets when static overhead reaches apiUsed or Messages is absent', () => {
    // Case 1: static estimates alone exceed apiUsed on a tiny turn.
    const smallTurn = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: null,
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 10_001,
          outputTokens: 100,
          cacheReadTokens: 0,
          thinkingOutputTokens: null,
          responseOutputTokens: null,
          apiProvider: null,
          requestId: null,
        },
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 31_000,
          maxContextTokens: 512_000,
          totalTokens: 31_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 10_000, children: [] },
            { name: 'Tools', type: 2, source: 1, tokens: 15_000, children: [] },
            { name: 'Skills', type: 5, source: 1, tokens: 5_000, children: [] },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 1_000, children: [] },
          ],
        },
      },
      12345,
    )

    expect(smallTurn).not.toBeNull()
    expect(smallTurn!.used).toBe(10_001)
    const smallSources = smallTurn!.categories.filter((c) => c.name !== 'Free space')
    expect(smallSources.every((c) => Number.isInteger(c.tokens) && c.tokens > 0)).toBe(true)
    expect(smallSources.reduce((sum, c) => sum + c.tokens, 0)).toBe(10_001)
    expect(smallTurn!.categories.find((c) => c.name === 'Free space')?.tokens).toBe(501_999)

    // Case 2: Messages bucket is absent and a tiny bucket rounds down to zero and is dropped.
    const noMessages = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: null,
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          thinkingOutputTokens: null,
          responseOutputTokens: null,
          apiProvider: null,
          requestId: null,
        },
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 10_000,
          maxContextTokens: 100_000,
          totalTokens: 10_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 9_999, children: [] },
            { name: 'Skills', type: 5, source: 1, tokens: 1, children: [] },
          ],
        },
      },
      12345,
    )

    expect(noMessages).not.toBeNull()
    expect(noMessages!.used).toBe(100)
    expect(noMessages!.categories).toEqual([
      { name: 'System prompt', tokens: 100, share: 0.1 },
      { name: 'Free space', tokens: 99_900, share: 99.9 },
    ])
  })

  it('preserves real overflow when apiUsed genuinely exceeds maxContextTokens', () => {
    const breakdown = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: null,
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 20_000,
          outputTokens: 300,
          cacheReadTokens: 500_000,
          thinkingOutputTokens: null,
          responseOutputTokens: null,
          apiProvider: null,
          requestId: null,
        },
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 560_000,
          maxContextTokens: 512_000,
          totalTokens: 560_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 20_000, children: [] },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 540_000, children: [] },
          ],
        },
      },
      12345,
    )

    expect(breakdown).not.toBeNull()
    expect(breakdown!.used).toBe(520_000)
    expect(breakdown!.size).toBe(512_000)
    expect(breakdown!.categories.find((c) => c.name === 'Free space')).toBeUndefined()
    const byName = Object.fromEntries(breakdown!.categories.map((c) => [c.name, c.tokens]))
    expect(byName).toEqual({
      'System prompt': 20_000,
      Messages: 500_000,
    })
  })

  it('falls back to local totalTokens when gen.usage is missing or zero', () => {
    const zeroUsage = mapAgyContextBreakdown(
      {
        model: 'gemini-4-neon',
        responseModel: 'gemini-4-neon',
        modelDisplayName: null,
        usage: {
          model: 'gemini-4-neon',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          thinkingOutputTokens: null,
          responseOutputTokens: null,
          apiProvider: null,
          requestId: null,
        },
        ttftMs: null,
        streamingDurationMs: null,
        extraMeta: {},
        retries: [],
        contextWindow: {
          estimatedTokensUsed: 50_000,
          maxContextTokens: 512_000,
          totalTokens: 55_000,
          groups: [
            { name: 'System Prompt', type: 1, source: 1, tokens: 5_000, children: [] },
            { name: 'Chat Messages', type: 7, source: 0, tokens: 45_000, children: [] },
          ],
        },
      },
      12345,
    )

    expect(zeroUsage).not.toBeNull()
    expect(zeroUsage!.used).toBe(55_000)
    expect(Object.fromEntries(zeroUsage!.categories.map((c) => [c.name, c.tokens]))).toEqual({
      'System prompt': 5_000,
      Messages: 45_000,
      'Free space': 457_000,
    })
  })
})

function pbVarint(value: number | bigint): Buffer {
  let remaining = BigInt.asUintN(64, BigInt(value))
  const bytes: number[] = []
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  bytes.push(Number(remaining))
  return Buffer.from(bytes)
}

function pbVarintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([pbVarint((BigInt(field) << 3n) | 0n), pbVarint(value)])
}

function pbBytesField(field: number, payload: Buffer): Buffer {
  return Buffer.concat([pbVarint((BigInt(field) << 3n) | 2n), pbVarint(payload.length), payload])
}

function encodeStepMeta(stepIndex: number, genMetadataIdx: number | null): Buffer {
  const parts = [pbVarintField(2, stepIndex)]
  if (genMetadataIdx !== null) parts.push(pbVarintField(3, genMetadataIdx))
  return pbBytesField(20, Buffer.concat(parts))
}

function encodeGenData(opts: {
  input: number
  cacheRead: number
  output: number
  maxContextTokens: number
}): Buffer {
  const modelUsage = Buffer.concat([
    pbVarintField(2, opts.input),
    pbVarintField(3, opts.output),
    pbVarintField(5, opts.cacheRead),
  ])
  const groupTokens = opts.input + opts.cacheRead
  const group = Buffer.concat([
    pbBytesField(1, Buffer.from('Chat Messages', 'utf8')),
    pbVarintField(2, 7),
    pbVarintField(3, 0),
    pbVarintField(4, groupTokens),
  ])
  const tokenBreakdown = Buffer.concat([pbBytesField(1, group), pbVarintField(2, groupTokens)])
  const windowMeta = Buffer.concat([
    pbVarintField(1, groupTokens),
    pbBytesField(3, tokenBreakdown),
    pbVarintField(4, opts.maxContextTokens),
  ])
  const chatModel = Buffer.concat([
    pbVarintField(3, 1),
    pbBytesField(4, modelUsage),
    pbBytesField(9, pbBytesField(10, windowMeta)),
  ])
  return pbBytesField(1, chatModel)
}

describe('readAgyContextBreakdown', () => {
  it('returns null after CHECKPOINT until a post-compaction PLANNER_RESPONSE writes gen_metadata', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-ctx-'))
    tempDirs.push(home)
    const sessionId = '11111111-1111-1111-1111-111111111111'
    const dbFile = agyConversationDbFile(sessionId, home, DEFAULT_AGY_APP_DATA_DIR)!
    await mkdir(path.dirname(dbFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    try {
      db.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `)
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        3,
        encodeGenData({
          input: 40_000,
          cacheRead: 450_000,
          output: 500,
          maxContextTokens: 512_000,
        }),
      )
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        10,
        15,
        'DONE',
        encodeStepMeta(10, 3),
      )
      // Manual or automatic compaction writes CHECKPOINT (step_type 23) with next slot 4, no gen_metadata yet.
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        11,
        23,
        'DONE',
        encodeStepMeta(11, 4),
      )
    } finally {
      db.close()
    }

    expect(
      await readAgyContextBreakdown(sessionId, home, DEFAULT_AGY_APP_DATA_DIR, 1000),
    ).toBeNull()

    // Even a post-checkpoint PLANNER_RESPONSE still waiting on its gen_metadata flush must not leak row 3.
    const db2 = new DatabaseSync(dbFile)
    try {
      db2
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(12, 15, 'DONE', encodeStepMeta(12, 4))
    } finally {
      db2.close()
    }
    expect(
      await readAgyContextBreakdown(sessionId, home, DEFAULT_AGY_APP_DATA_DIR, 2000),
    ).toBeNull()

    // Once row 4 lands in gen_metadata, readAgyContextBreakdown returns the fresh post-compaction count.
    const db3 = new DatabaseSync(dbFile)
    try {
      db3.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        4,
        encodeGenData({
          input: 12_000,
          cacheRead: 6_000,
          output: 200,
          maxContextTokens: 512_000,
        }),
      )
    } finally {
      db3.close()
    }
    const post = await readAgyContextBreakdown(sessionId, home, DEFAULT_AGY_APP_DATA_DIR, 3000)
    expect(post).toMatchObject({ used: 18_000, size: 512_000 })
  })

  it('returns null when CHECKPOINT has null genMetadataIdx or when a newer PLANNER_RESPONSE lags on gen_metadata', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-ctx-legacy-'))
    tempDirs.push(home)
    const sessionId = '22222222-2222-2222-2222-222222222222'
    const dbFile = agyConversationDbFile(sessionId, home, DEFAULT_AGY_APP_DATA_DIR)!
    await mkdir(path.dirname(dbFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    try {
      db.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `)
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        1,
        encodeGenData({
          input: 80_000,
          cacheRead: 400_000,
          output: 100,
          maxContextTokens: 512_000,
        }),
      )
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        5,
        15,
        'DONE',
        encodeStepMeta(5, 1),
      )
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        6,
        23,
        'DONE',
        encodeStepMeta(6, null),
      )
    } finally {
      db.close()
    }

    expect(
      await readAgyContextBreakdown(sessionId, home, DEFAULT_AGY_APP_DATA_DIR, 1000),
    ).toBeNull()
  })

  it('returns null when both legacy CHECKPOINT and post-compaction PLANNER_RESPONSE have NULL metadata, or when CHECKPOINT owns row N ahead of N+1', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-ctx-nullmeta-'))
    tempDirs.push(home)
    const legacyId = '33333333-3333-3333-3333-333333333333'
    const legacyDb = agyConversationDbFile(legacyId, home, DEFAULT_AGY_APP_DATA_DIR)!
    await mkdir(path.dirname(legacyDb), { recursive: true })
    const db1 = new DatabaseSync(legacyDb)
    try {
      db1.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `)
      db1.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        1,
        encodeGenData({
          input: 80_000,
          cacheRead: 400_000,
          output: 100,
          maxContextTokens: 512_000,
        }),
      )
      db1
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(1, 15, 'DONE', null)
      // Pre-planner, CHECKPOINT, and subsequent PLANNER_RESPONSE all lack metadata completely (meta === null).
      db1
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(2, 23, 'DONE', null)
      db1
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(3, 15, 'DONE', null)
    } finally {
      db1.close()
    }
    expect(await readAgyContextBreakdown(legacyId, home, DEFAULT_AGY_APP_DATA_DIR, 1000)).toBeNull()

    // Case 2: CHECKPOINT wrote its own gen_metadata idx 2, a post-compaction PLANNER_RESPONSE points to idx 3,
    // and an even newer post-compaction step has NULL metadata (so laggingGenIdx is null, oldestPostWithIdx is 3).
    const ownRowId = '44444444-4444-4444-4444-444444444444'
    const ownRowDb = agyConversationDbFile(ownRowId, home, DEFAULT_AGY_APP_DATA_DIR)!
    await mkdir(path.dirname(ownRowDb), { recursive: true })
    const db2 = new DatabaseSync(ownRowDb)
    try {
      db2.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `)
      db2
        .prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
        .run(
          2,
          encodeGenData({ input: 420_000, cacheRead: 0, output: 100, maxContextTokens: 512_000 }),
        )
      db2
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(1, 23, 'DONE', encodeStepMeta(1, 2))
      db2
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(2, 15, 'DONE', encodeStepMeta(2, 3))
      db2
        .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)')
        .run(3, 15, 'DONE', null)
    } finally {
      db2.close()
    }
    expect(await readAgyContextBreakdown(ownRowId, home, DEFAULT_AGY_APP_DATA_DIR, 1000)).toBeNull()
  })

  it('scans agy skill directories including cwd/home .gemini/config/skills, .agent/skills, explicit geminiDir, and builtin skills', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-skills-'))
    tempDirs.push(root)
    const cwd = path.join(root, 'repo')
    const home = path.join(root, 'home')
    const geminiDir = path.join(root, 'custom-gemini')

    const fixtures = [
      { dir: path.join(cwd, '.agents', 'skills', 'cwd-agents'), name: 'cwd-agents' },
      { dir: path.join(cwd, '.agent', 'skills', 'cwd-agent'), name: 'cwd-agent' },
      { dir: path.join(cwd, '.gemini', 'skills', 'cwd-gemini'), name: 'cwd-gemini' },
      {
        dir: path.join(cwd, '.gemini', 'config', 'skills', 'cwd-gemini-config'),
        name: 'cwd-gemini-config',
      },
      { dir: path.join(geminiDir, 'skills', 'custom-gemini-skill'), name: 'custom-gemini-skill' },
      {
        dir: path.join(geminiDir, 'config', 'skills', 'custom-gemini-config'),
        name: 'custom-gemini-config',
      },
      { dir: path.join(home, '.agents', 'skills', 'home-agents'), name: 'home-agents' },
      { dir: path.join(home, '.agent', 'skills', 'home-agent'), name: 'home-agent' },
      { dir: path.join(home, '.gemini', 'skills', 'home-gemini'), name: 'home-gemini' },
      {
        dir: path.join(home, '.gemini', 'config', 'skills', 'home-gemini-config'),
        name: 'home-gemini-config',
      },
      {
        dir: path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'builtin_dir'),
        name: 'builtin-skill',
      },
    ]

    for (const fixture of fixtures) {
      await mkdir(fixture.dir, { recursive: true })
      await writeFile(
        path.join(fixture.dir, 'SKILL.md'),
        `---\nname: ${fixture.name}\ndescription: Desc for ${fixture.name}\n---\nBody`,
      )
    }

    // Missing frontmatter name falls back to directory name; hidden folders are skipped.
    await mkdir(path.join(cwd, '.agents', 'skills', 'dir-fallback'), { recursive: true })
    await writeFile(
      path.join(cwd, '.agents', 'skills', 'dir-fallback', 'SKILL.md'),
      '---\ndescription: No explicit name\n---\nBody',
    )
    await mkdir(path.join(cwd, '.agents', 'skills', '.ignored'), { recursive: true })
    await writeFile(
      path.join(cwd, '.agents', 'skills', '.ignored', 'SKILL.md'),
      '---\nname: should-skip\ndescription: Hidden\n---\nBody',
    )

    const withoutGeminiDir = await scanAgySkillsOnDisk(cwd, home)
    expect(withoutGeminiDir.map((entry) => entry.name)).toEqual([
      'cwd-agents',
      'dir-fallback',
      'cwd-agent',
      'cwd-gemini',
      'cwd-gemini-config',
      'home-agents',
      'home-agent',
      'home-gemini',
      'home-gemini-config',
      'builtin-skill',
    ])

    const withGeminiDir = await scanAgySkillsOnDisk(cwd, home, geminiDir)
    expect(withGeminiDir.map((entry) => entry.name)).toEqual([
      'cwd-agents',
      'dir-fallback',
      'cwd-agent',
      'cwd-gemini',
      'cwd-gemini-config',
      'custom-gemini-skill',
      'custom-gemini-config',
      'home-agents',
      'home-agent',
      'home-gemini',
      'home-gemini-config',
      'builtin-skill',
    ])
  })

  it('discovers agy plugin-provided skills, ancestor git-root customizations, skills.json/plugins.json, and config.json overrides (#7234)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-plugins-'))
    tempDirs.push(root)
    const repo = path.join(root, 'repo')
    const sub = path.join(repo, 'packages', 'app')
    const home = path.join(root, 'home')
    const geminiDir = path.join(root, 'profile-gemini')
    const externalSkills = path.join(root, 'external-skills')
    const inheritedSkills = path.join(root, 'inherited-skills')
    const externalPlugins = path.join(root, 'external-plugins')
    const noGitParent = path.join(root, 'outside-git')
    const noGitChild = path.join(noGitParent, 'child')

    await mkdir(path.join(repo, '.git'), { recursive: true })
    await mkdir(sub, { recursive: true })
    await mkdir(noGitChild, { recursive: true })

    const writeSkill = async (dir: string, name: string, description = `Desc for ${name}`) => {
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\nBody`,
      )
    }

    // Ancestor skill and workspace plugin under repo/.agents (must be discovered from sub-cwd).
    await writeSkill(path.join(repo, '.agents', 'skills', 'ancestor-skill'), 'ancestor-skill')
    await mkdir(path.join(repo, '.agents', 'plugins', 'ws-plug-dir'), { recursive: true })
    await writeFile(
      path.join(repo, '.agents', 'plugins', 'ws-plug-dir', 'plugin.json'),
      '{\n  // JSONC comment\n  "name": "ws-plug",\n}\n',
    )
    await writeSkill(
      path.join(repo, '.agents', 'plugins', 'ws-plug-dir', 'skills', 'ws-s'),
      'ws-plug-skill',
    )

    // Underscore dot-dir plugin with nested .gemini-plugin/plugin.json manifest.
    await mkdir(path.join(sub, '_agents', 'plugins', 'nested-plug', '.gemini-plugin'), {
      recursive: true,
    })
    await writeFile(
      path.join(sub, '_agents', 'plugins', 'nested-plug', '.gemini-plugin', 'plugin.json'),
      JSON.stringify({ name: 'nested-plug' }),
    )
    await writeSkill(
      path.join(sub, '_agents', 'plugins', 'nested-plug', 'skills', 'ns'),
      'nested-plug-skill',
    )

    // Directory inside plugins/ without any manifest must be ignored.
    await writeSkill(
      path.join(sub, '.agents', 'plugins', 'not-a-plugin', 'skills', 'orphan'),
      'orphan-skill',
    )

    // Global installed plugins in ~/.gemini/config/plugins (numeric catalog ID, disabled, overridden).
    await mkdir(path.join(home, '.gemini', 'config', 'plugins', '-1870732469773246571'), {
      recursive: true,
    })
    await writeFile(
      path.join(home, '.gemini', 'config', 'plugins', '-1870732469773246571', 'plugin.json'),
      JSON.stringify({ name: 'marketplace-kit' }),
    )
    await writeSkill(
      path.join(
        home,
        '.gemini',
        'config',
        'plugins',
        '-1870732469773246571',
        'skills',
        'release-notes',
      ),
      'release-notes',
    )

    // Shipped disabled in plugin.json -> skipped unless enabled in config.json.
    await mkdir(path.join(home, '.gemini', 'config', 'plugins', 'shipped-off'), { recursive: true })
    await writeFile(
      path.join(home, '.gemini', 'config', 'plugins', 'shipped-off', 'plugin.json'),
      JSON.stringify({ name: 'shipped-off', disabled: true }),
    )
    await writeSkill(
      path.join(home, '.gemini', 'config', 'plugins', 'shipped-off', 'skills', 'off-s'),
      'shipped-off-skill',
    )

    // Shipped disabled in plugin.json but enabled in config.json -> included.
    await mkdir(path.join(home, '.gemini', 'config', 'plugins', 're-enabled'), { recursive: true })
    await writeFile(
      path.join(home, '.gemini', 'config', 'plugins', 're-enabled', 'plugin.json'),
      JSON.stringify({ name: 're-enabled', disabled: true }),
    )
    await writeSkill(
      path.join(home, '.gemini', 'config', 'plugins', 're-enabled', 'skills', 'on-s'),
      're-enabled-skill',
    )

    // Enabled by default in plugin.json but disabled in config.json -> skipped.
    await mkdir(path.join(home, '.gemini', 'config', 'plugins', 'user-muted'), { recursive: true })
    await writeFile(
      path.join(home, '.gemini', 'config', 'plugins', 'user-muted', 'plugin.json'),
      JSON.stringify({ name: 'user-muted' }),
    )
    await writeSkill(
      path.join(home, '.gemini', 'config', 'plugins', 'user-muted', 'skills', 'muted-s'),
      'user-muted-skill',
    )

    await writeFile(
      path.join(home, '.gemini', 'config', 'config.json'),
      JSON.stringify({
        plugins: {
          're-enabled': { enabled: true },
          'user-muted': { enabled: false },
        },
      }),
    )

    // Explicit geminiDir builtin plugin.
    await mkdir(
      path.join(geminiDir, 'antigravity-cli', 'builtin', 'plugins', 'builtin-plug', 'skills'),
      { recursive: true },
    )
    await writeFile(
      path.join(geminiDir, 'antigravity-cli', 'builtin', 'plugins', 'builtin-plug', 'plugin.json'),
      JSON.stringify({ name: 'builtin-plug' }),
    )
    await writeSkill(
      path.join(
        geminiDir,
        'antigravity-cli',
        'builtin',
        'plugins',
        'builtin-plug',
        'skills',
        'bp-s',
      ),
      'builtin-plug-skill',
    )

    // skills.json with inherits + entries + exclude, and plugins.json.
    await writeSkill(path.join(externalSkills, 'kept-ext'), 'kept-ext')
    await writeSkill(path.join(externalSkills, 'drop-ext'), 'drop-ext')
    await writeSkill(path.join(inheritedSkills, 'inh-ext'), 'inh-ext')
    await mkdir(path.join(externalPlugins, 'json-plug'), { recursive: true })
    await writeFile(
      path.join(externalPlugins, 'json-plug', 'plugin.json'),
      JSON.stringify({ name: 'json-plug' }),
    )
    await writeSkill(path.join(externalPlugins, 'json-plug', 'skills', 'jp-s'), 'json-plug-skill')

    const baseSkillsJson = path.join(root, 'base-skills.json')
    await writeFile(baseSkillsJson, JSON.stringify({ entries: [{ path: inheritedSkills }] }))
    await writeFile(
      path.join(repo, '.agents', 'skills.json'),
      JSON.stringify({
        inherits: [{ path: baseSkillsJson }],
        entries: [{ path: externalSkills, exclude: ['drop-ext'] }],
      }),
    )
    await writeFile(
      path.join(home, '.gemini', 'config', 'plugins.json'),
      JSON.stringify({ entries: [{ path: externalPlugins }] }),
    )

    const discovered = await scanAgySkillsOnDisk(sub, home, geminiDir)
    const names = discovered.map((entry) => entry.name)
    expect(names).toEqual([
      'ancestor-skill',
      'inh-ext',
      'kept-ext',
      'nested-plug-skill',
      'ws-plug-skill',
      'builtin-plug-skill',
      'release-notes',
      're-enabled-skill',
      'json-plug-skill',
    ])
    expect(names).not.toContain('orphan-skill')
    expect(names).not.toContain('shipped-off-skill')
    expect(names).not.toContain('user-muted-skill')
    expect(names).not.toContain('drop-ext')

    const commandNames = agySkillCommandNames(discovered)
    expect(commandNames.has('ws-plug-skill')).toBe(true)
    expect(commandNames.has('ws-plug-dir:ws-plug-skill')).toBe(true)
    expect(commandNames.has('ws-plug:ws-plug-skill')).toBe(true)
    expect(commandNames.has('release-notes')).toBe(true)
    expect(commandNames.has('-1870732469773246571:release-notes')).toBe(true)
    expect(commandNames.has('marketplace-kit:release-notes')).toBe(true)
    expect(commandNames.has('json-plug-skill')).toBe(true)
    expect(commandNames.has('json-plug:json-plug-skill')).toBe(true)
    expect(commandNames.has('compact')).toBe(false)

    // Outside a git repo, ancestor directories above cwd are not scanned.
    await writeSkill(
      path.join(noGitParent, '.agents', 'skills', 'parent-outside-git'),
      'parent-outside-git',
    )
    await writeSkill(
      path.join(noGitChild, '.agents', 'skills', 'child-outside-git'),
      'child-outside-git',
    )
    const noGit = await scanAgySkillsOnDisk(noGitChild, path.join(root, 'empty-home'))
    expect(noGit.map((entry) => entry.name)).toEqual(['child-outside-git'])
  })
})
