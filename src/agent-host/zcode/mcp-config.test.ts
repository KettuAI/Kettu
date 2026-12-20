import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { McpServer } from '../connection'
import {
  buildZCodeSessionConfig,
  createZCodeSessionConfigDir,
  parseZCodeMcpToolName,
  sanitizeZCodeMcpName,
  supportsZCodeMcp,
  toZCodeMcpServer,
  ZCODE_MCP_MIN_VERSION,
  zcodeAutoAllowedMcpTools,
  zcodeMcpToolName,
} from './mcp-config'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-mcp-cfg-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ZCode MCP version gating and tool naming', () => {
  it('enables MCP on ZCode CLI 0.16.9+ and gates off older or missing versions', () => {
    expect(ZCODE_MCP_MIN_VERSION).toBe('0.16.9')
    expect(supportsZCodeMcp('0.16.9')).toBe(true)
    expect(supportsZCodeMcp('0.18.4')).toBe(true)
    expect(supportsZCodeMcp('v0.18.4')).toBe(true)
    expect(supportsZCodeMcp('1.0.0')).toBe(true)
    expect(supportsZCodeMcp('4.2.1')).toBe(true)

    expect(supportsZCodeMcp('0.16.8')).toBe(false)
    expect(supportsZCodeMcp('0.15.0')).toBe(false)
    expect(supportsZCodeMcp('0.0.0')).toBe(false)
    expect(supportsZCodeMcp(null)).toBe(false)
    expect(supportsZCodeMcp(undefined)).toBe(false)
    expect(supportsZCodeMcp('')).toBe(false)
  })

  it('normalizes and parses ZCode mcp__<server>__<tool> names accurately', () => {
    expect(sanitizeZCodeMcpName('my.server__v2')).toBe('my_server_v2')
    expect(zcodeMcpToolName('kettu', 'start_session')).toBe('mcp__kettu__start_session')
    expect(zcodeMcpToolName('acme.docs', 'search_pages')).toBe('mcp__acme_docs__search_pages')

    const map = new Map([[sanitizeZCodeMcpName('acme.docs'), 'acme.docs']])
    expect(parseZCodeMcpToolName('mcp__acme_docs__search_pages', map)).toEqual({
      server: 'acme.docs',
      tool: 'search_pages',
    })
    expect(parseZCodeMcpToolName('mcp__kettu__list_targets')).toEqual({
      server: 'kettu',
      tool: 'list_targets',
    })
    expect(parseZCodeMcpToolName('Bash')).toBeNull()
    expect(parseZCodeMcpToolName('mcp__onlyserver')).toBeNull()
  })
})

describe('ZCode MCP config schema conversion and session config merge', () => {
  it('emits only strict canonical fields for http, sse, and stdio servers', () => {
    const httpServer: McpServer = {
      type: 'http',
      name: 'kettu',
      url: 'http://127.0.0.1:43210/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer secret-token-123' }],
      autoAllow: ['list_targets', 'get_session'],
      secret: true,
    }
    const sseServer: McpServer = {
      type: 'sse',
      name: 'legacy-sse',
      url: 'https://mcp.example.com/sse',
      headers: [{ name: 'X-Api-Key', value: 'k-123' }],
    }
    const stdioServer: McpServer = {
      type: 'stdio',
      name: 'local-tool',
      command: 'npx',
      args: ['-y', '@example/mcp'],
      env: [{ name: 'TOKEN', value: 'abc' }],
    }

    expect(toZCodeMcpServer(httpServer)).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:43210/mcp',
      headers: { Authorization: 'Bearer secret-token-123' },
      enabled: true,
    })
    expect(toZCodeMcpServer(sseServer)).toEqual({
      type: 'sse',
      url: 'https://mcp.example.com/sse',
      headers: { 'X-Api-Key': 'k-123' },
      enabled: true,
    })
    expect(toZCodeMcpServer(stdioServer)).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@example/mcp'],
      env: { TOKEN: 'abc' },
      enabled: true,
    })
    expect(zcodeAutoAllowedMcpTools([httpServer, sseServer, stdioServer])).toEqual([
      'mcp__kettu__list_targets',
      'mcp__kettu__get_session',
    ])
  })

  it('merges user config, pins real storage paths, injects MCP servers, disables replaced servers, and guards disabled hooks', () => {
    const config = buildZCodeSessionConfig({
      baseConfig: {
        ui: { locale: 'zh-CN' },
        features: { mcp: false, memory: true },
        network: { httpProxy: 'http://127.0.0.1:7890', caCertFile: '~/certs/ca.pem' },
        storage: { dir: '~/.zcode' },
        mcp: {
          servers: {
            'user-kept': { type: 'http', url: 'https://kept.example.com/mcp', enabled: true },
            'replaced-one': { type: 'http', url: 'https://old.example.com/mcp', enabled: true },
          },
        },
        permission: { allowedTools: ['Read'] },
        hooks: {
          enabled: false,
          events: {
            PreToolUse: [{ hooks: [{ type: 'command', command: 'echo should-not-run' }] }],
          },
        },
      },
      realHome: '/Users/alice',
      platform: 'darwin',
      env: {},
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9999/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer tok-xyz' }],
          autoAllow: ['read_kettu_guide', 'list_targets'],
          replaces: ['replaced-one'],
          secret: true,
        },
      ],
      projectServers: ['workspace-blocked'],
      skillRoots: ['/kettu/skills'],
      permissionHook: { command: '/usr/bin/node', args: ['/tmp/hook.mjs'], timeoutMs: 120_000 },
    })

    expect(config.ui).toEqual({ locale: 'zh-CN' })
    expect(config.features).toEqual({ mcp: true, memory: true })
    expect(config.storage).toEqual({
      dir: '/Users/alice/.zcode',
      sessionDbPath: '/Users/alice/.zcode/cli/db/db.sqlite',
    })
    expect(config.network).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
      caCertFile: '/Users/alice/certs/ca.pem',
    })
    expect((config.network as { noProxy: string }).noProxy).toContain('127.0.0.1')
    expect((config.network as { noProxy: string }).noProxy).toContain('localhost')

    const servers = (config.mcp as { servers: Record<string, unknown> }).servers
    expect(servers['user-kept']).toEqual({
      type: 'http',
      url: 'https://kept.example.com/mcp',
      enabled: true,
    })
    expect(servers['replaced-one']).toMatchObject({ enabled: false })
    expect(servers['workspace-blocked']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1/disabled',
      enabled: false,
    })
    expect(servers.kettu).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:9999/mcp',
      headers: { Authorization: 'Bearer tok-xyz' },
      enabled: true,
    })

    expect(config.permission).toEqual({
      allowedTools: ['Read', 'mcp__kettu__read_kettu_guide', 'mcp__kettu__list_targets'],
    })
    expect(config.skills).toEqual({ roots: ['/kettu/skills'] })

    // Previously-disabled user hooks must NOT be enabled alongside Kettu's PreToolUse hook.
    const hooks = config.hooks as {
      enabled: boolean
      timeoutMs: number
      events: { PreToolUse: { hooks: { type: string; command: string; onError: string }[] }[] }
    }
    expect(hooks.enabled).toBe(true)
    expect(hooks.events.PreToolUse).toHaveLength(1)
    expect(hooks.events.PreToolUse[0]?.hooks[0]).toMatchObject({
      type: 'process',
      command: '/usr/bin/node',
      onError: 'deny',
    })
  })
})

describe('createZCodeSessionConfigDir', () => {
  it('creates 0o700 dir + 0o600 config.json, excludes .agents/mcp.json, and tears down cleanly', async () => {
    const root = await makeTempDir()
    const realHome = path.join(root, 'home')
    await mkdir(path.join(realHome, '.zcode', 'skills'), { recursive: true })
    await mkdir(path.join(realHome, '.agents'), { recursive: true })
    await writeFile(path.join(realHome, '.zcode', 'AGENTS.md'), '# User rules\n', 'utf8')
    await writeFile(
      path.join(realHome, '.agents', 'mcp.json'),
      JSON.stringify({ mcpServers: { leaked: { command: 'echo' } } }),
      'utf8',
    )

    const sessionDir = await createZCodeSessionConfigDir({
      parentDir: path.join(root, 'sessions'),
      realHome,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
    })
    await sessionDir.writeConfig({ features: { mcp: true }, mcp: { servers: {} } })

    if (process.platform !== 'win32') {
      expect((await stat(sessionDir.dir)).mode & 0o777).toBe(0o700)
      expect((await stat(sessionDir.configFile)).mode & 0o777).toBe(0o600)
    }
    expect(await readFile(path.join(sessionDir.dir, '.zcode', 'AGENTS.md'), 'utf8')).toBe(
      '# User rules\n',
    )
    expect(
      await stat(path.join(sessionDir.dir, '.agents', 'mcp.json')).catch(() => null),
    ).toBeNull()
    await expect(sessionDir.writePrivateFile('../escape.js', 'x')).rejects.toThrow(/outside/)

    await sessionDir.remove()
    expect(await stat(sessionDir.dir).catch(() => null)).toBeNull()
    // Idempotent second removal does not throw.
    await sessionDir.remove()
  })
})
