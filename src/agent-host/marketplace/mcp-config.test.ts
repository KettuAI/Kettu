import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseConfiguredMcpNames,
  parseMcpConfig,
  type ConfigLayout,
  type McpConfigFile,
} from './mcp-config'
import {
  McpDiscoveryService,
  readConfiguredMcpNames,
  readMcpConfig,
  readOwnMcpServers,
} from './mcp-discovery'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-mcp-config-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const ALL_LAYOUTS: readonly ConfigLayout[] = [
  'standard',
  'claude',
  'codex',
  'opencode',
  'vscode',
  'zed',
  'yaml',
]

const JSON_LAYOUTS: readonly ConfigLayout[] = ['standard', 'claude', 'opencode', 'vscode', 'zed']

function fileFor(layout: ConfigLayout, filePath = '/tmp/mcp_config.json'): McpConfigFile {
  return { path: filePath, layout, agentId: 'antigravity' }
}

describe('parseMcpConfig and parseConfiguredMcpNames empty and malformed inputs', () => {
  it.each([
    ['0-byte empty string', ''],
    ['whitespace only', '   \r\n\t  \n'],
    ['UTF-8 BOM only', '\uFEFF'],
    ['UTF-8 BOM with whitespace', '\uFEFF  \r\n\t '],
  ])('treats %s as empty config without error across all layouts', (_label, text) => {
    for (const layout of ALL_LAYOUTS) {
      const file = fileFor(layout)
      expect(parseMcpConfig(text, file)).toEqual({ servers: [] })
      expect(parseConfiguredMcpNames(text, file)).toEqual([])
    }
  })

  it('treats comment-only JSONC, TOML, and YAML configs as empty without error', () => {
    for (const layout of JSON_LAYOUTS) {
      const file = fileFor(layout)
      for (const text of [
        '// no servers yet\n',
        '/* block comment */\n',
        '\uFEFF// bom comment\n',
      ]) {
        expect(parseMcpConfig(text, file)).toEqual({ servers: [] })
        expect(parseConfiguredMcpNames(text, file)).toEqual([])
      }
    }

    const codexFile = fileFor('codex', '/tmp/config.toml')
    expect(parseMcpConfig('# no servers yet\n', codexFile)).toEqual({ servers: [] })
    expect(parseConfiguredMcpNames('# no servers yet\n', codexFile)).toEqual([])

    const yamlFile = fileFor('yaml', '/tmp/cordis.patch.yml')
    expect(parseMcpConfig('# no patches yet\n', yamlFile)).toEqual({ servers: [] })
    expect(parseConfiguredMcpNames('# no patches yet\n', yamlFile)).toEqual([])
  })

  it('parses valid JSON prefixed with a UTF-8 BOM', () => {
    const file = fileFor('standard')
    const text = '\uFEFF{"mcpServers":{"docs":{"command":"npx","args":["-y","docs-mcp"]}}}'
    const parsed = parseMcpConfig(text, file)
    expect(parsed.error).toBeUndefined()
    expect(parsed.servers).toHaveLength(1)
    expect(parsed.servers[0]?.name).toBe('docs')
    expect(parseConfiguredMcpNames(text, file)).toEqual(['docs'])
  })

  it.each([
    ['unclosed brace', '{', 1],
    ['missing property value', '{"mcpServers": }', 1],
    ['broken JSON after comment', '// header\n{\n  "mcpServers":\n}', 4],
    ['broken JSON after UTF-8 BOM', '\uFEFF{\n  bad\n}', 2],
    ['unterminated block comment', '/* unterminated', 1],
  ])('still reports invalid-json for %s', (_label, text, expectedLine) => {
    const file = fileFor('standard')
    const parsed = parseMcpConfig(text, file)
    expect(parsed.servers).toEqual([])
    expect(parsed.error).toMatchObject({ reason: 'invalid-json', line: expectedLine })
    expect(parseConfiguredMcpNames(text, file)).toEqual([])
  })

  it('still reports invalid-server for non-object JSON and YAML roots', () => {
    const jsonFile = fileFor('standard')
    for (const text of ['null', '[]', '"hello"', '123', 'true']) {
      const parsed = parseMcpConfig(text, jsonFile)
      expect(parsed.servers).toEqual([])
      expect(parsed.error).toMatchObject({ reason: 'invalid-server' })
    }

    const yamlFile = fileFor('yaml', '/tmp/cordis.patch.yml')
    for (const text of ['null\n', '"hello"\n', '123\n']) {
      const parsed = parseMcpConfig(text, yamlFile)
      expect(parsed.servers).toEqual([])
      expect(parsed.error).toMatchObject({ reason: 'invalid-server' })
    }
  })

  it('still reports invalid-toml and invalid-yaml for malformed configs', () => {
    const codexFile = fileFor('codex', '/tmp/config.toml')
    const badToml = parseMcpConfig('[mcp_servers.a\ncommand = "npx"\n', codexFile)
    expect(badToml.servers).toEqual([])
    expect(badToml.error).toMatchObject({ reason: 'invalid-toml', line: 2 })

    const yamlFile = fileFor('yaml', '/tmp/cordis.patch.yml')
    const badYaml = parseMcpConfig('mcpServers:\n  - [unclosed\n', yamlFile)
    expect(badYaml.servers).toEqual([])
    expect(badYaml.error).toMatchObject({ reason: 'invalid-yaml', line: 3 })
  })
})

describe('MCP discovery and firstOf handling for empty config files', () => {
  it('silently skips empty and BOM-only mcp_config.json while surfacing valid servers and broken JSON', async () => {
    const dir = await makeTempDir()
    const emptyFile = path.join(dir, 'empty-mcp_config.json')
    const blankFile = path.join(dir, 'blank-mcp_config.json')
    const bomFile = path.join(dir, 'bom-mcp_config.json')
    const validFile = path.join(dir, 'valid-mcp_config.json')
    const brokenFile = path.join(dir, 'broken-mcp_config.json')
    const missingFile = path.join(dir, 'missing-mcp_config.json')

    await writeFile(emptyFile, Buffer.alloc(0))
    await writeFile(blankFile, '   \r\n\t  ', 'utf8')
    await writeFile(bomFile, Buffer.from([0xef, 0xbb, 0xbf]))
    await writeFile(
      validFile,
      JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['-y', 'docs-mcp'] } } }),
      'utf8',
    )
    await writeFile(brokenFile, '{\n  "mcpServers": \n}', 'utf8')

    expect(
      await readMcpConfig({ path: missingFile, layout: 'standard', agentId: 'antigravity' }),
    ).toBeNull()
    expect(
      await readMcpConfig({ path: emptyFile, layout: 'standard', agentId: 'antigravity' }),
    ).toEqual({ servers: [] })

    const files: McpConfigFile[] = [
      { path: emptyFile, layout: 'standard', agentId: 'antigravity' },
      { path: blankFile, layout: 'standard', agentId: 'antigravity' },
      { path: bomFile, layout: 'standard', agentId: 'antigravity' },
      { path: validFile, layout: 'standard', agentId: 'antigravity' },
      { path: brokenFile, layout: 'standard', agentId: 'antigravity' },
      { path: missingFile, layout: 'standard', agentId: 'antigravity' },
    ]
    const service = new McpDiscoveryService({
      files: () => files,
      library: () => [],
      changed: () => {},
    })
    try {
      const summary = await service.scan()
      expect(summary.servers).toHaveLength(1)
      expect(summary.servers[0]?.name).toBe('docs')
      expect(summary.errors).toEqual([
        {
          source: {
            path: brokenFile,
            agentId: 'antigravity',
            app: undefined,
            project: undefined,
          },
          reason: 'invalid-json',
          line: 3,
        },
      ])
    } finally {
      service.stop()
    }
  })

  it('preserves firstOf semantics when the first existing file is empty', async () => {
    const dir = await makeTempDir()
    const firstFile = path.join(dir, '.mcp.json')
    const secondFile = path.join(dir, 'mcp.json')

    await writeFile(firstFile, Buffer.alloc(0))
    await writeFile(
      secondFile,
      JSON.stringify({ mcpServers: { fallback: { command: 'npx', args: ['-y', 'fallback'] } } }),
      'utf8',
    )

    const files: McpConfigFile[] = [
      { path: firstFile, layout: 'standard', agentId: 'codebuddy', firstOf: 'codebuddy' },
      { path: secondFile, layout: 'standard', agentId: 'codebuddy', firstOf: 'codebuddy' },
    ]

    const service = new McpDiscoveryService({
      files: () => files,
      library: () => [],
      changed: () => {},
    })
    try {
      const summary = await service.scan()
      expect(summary.servers).toEqual([])
      expect(summary.errors).toEqual([])
    } finally {
      service.stop()
    }

    expect(await readOwnMcpServers(files)).toEqual([])
    expect(await readConfiguredMcpNames(files)).toEqual([])

    const missingFirst: McpConfigFile[] = [
      {
        path: path.join(dir, 'missing.json'),
        layout: 'standard',
        agentId: 'codebuddy',
        firstOf: 'codebuddy',
      },
      { path: secondFile, layout: 'standard', agentId: 'codebuddy', firstOf: 'codebuddy' },
    ]
    expect((await readOwnMcpServers(missingFirst)).map((s) => s.name)).toEqual(['fallback'])
    expect(await readConfiguredMcpNames(missingFirst)).toEqual(['fallback'])
  })
})
