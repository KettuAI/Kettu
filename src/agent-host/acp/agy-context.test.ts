import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProgramRun } from '../adapter-install'
import type { McpServer } from '../connection'
import { TextRing } from '../ring'
import {
  AgyContextEstimator,
  estimateAgySkills,
  estimateMcpToolList,
  mapAgyContextBreakdown,
  parseAgySkillsReply,
  type FetchFn,
} from './agy-context'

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
    const count = estimateMcpToolList([
      {
        name: 'read_artifact',
        description: 'Read an artifact',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ])
    expect(count).toBeGreaterThan(10)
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
