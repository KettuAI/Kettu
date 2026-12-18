import { randomBytes } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { McpConfigError, parseMcpConfig, tomlConfigError } from './mcp-config'
import { editServers, maskedServers, parseTerminalText } from './mcp-terminal-files'
import { McpTerminal, terminalLedgerFile, type TerminalOwner } from './mcp-terminal'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-mcp-terminal-'))
  tempDirs.push(dir)
  return dir
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Codex TOML config error diagnostics without secret leakage', () => {
  it('propagates line, column, and reason for malformed TOML while never leaking raw config lines or secrets', () => {
    const cases = [
      {
        toml: '[mcp_servers.remote]\nurl = "https://mcp.example.com/sse?api_key=TOP_SECRET_QUERY_999\n',
        secrets: ['TOP_SECRET_QUERY_999', 'https://mcp.example.com/sse?api_key='],
        line: 2,
      },
      {
        toml: '[mcp_servers.remote]\nhttp_headers = { Authorization = "Bearer TOP_SECRET_BEARER_888" \n',
        secrets: ['TOP_SECRET_BEARER_888', 'Authorization'],
        line: 2,
      },
      {
        toml: '[mcp_servers.remote]\napi_key = TOP_SECRET_UNQUOTED_777\n',
        secrets: ['TOP_SECRET_UNQUOTED_777'],
        line: 2,
      },
      {
        toml: '[mcp_servers.broken\nsecret = "TOP_SECRET_NEXT_LINE_666"\n',
        secrets: ['TOP_SECRET_NEXT_LINE_666'],
        line: 2,
      },
      {
        toml: '[mcp_servers.dup]\nurl = "https://alice:TOP_SECRET_PASS@mcp.example.com/mcp?token=TOP_SECRET_TOK"\nurl = "https://other.example.com/mcp"\n',
        secrets: ['TOP_SECRET_PASS', 'TOP_SECRET_TOK'],
        line: 3,
      },
    ]

    for (const testCase of cases) {
      let caught: unknown
      try {
        parseTerminalText(testCase.toml, 'toml')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(McpConfigError)
      const configError = caught as McpConfigError
      expect(configError.reason).toBe('invalid-toml')
      expect(configError.line).toBe(testCase.line)
      expect(configError.column).toBeGreaterThan(0)
      expect(configError.message).toContain(`Invalid TOML at line ${testCase.line}`)
      for (const secret of testCase.secrets) {
        expect(configError.message).not.toContain(secret)
      }

      const parsed = parseMcpConfig(testCase.toml, {
        path: '/tmp/config.toml',
        layout: 'codex',
        agentId: 'codex',
      })
      expect(parsed.error).toMatchObject({ reason: 'invalid-toml', line: testCase.line })
    }
  })

  it('sanitizes toml-patch patch errors and editServers failures without leaking raw secrets', () => {
    const patchErr = tomlConfigError(
      new Error(
        'Existing raw string value is not valid: https://u:p@host/mcp?api_key=LEAKED_SECRET',
      ),
      'patch',
    )
    expect(patchErr).toBeInstanceOf(McpConfigError)
    expect(patchErr.reason).toBe('invalid-toml')
    expect(patchErr.message).toBe(
      'Could not update TOML configuration: Existing raw string value is not valid',
    )
    expect(patchErr.message).not.toContain('LEAKED_SECRET')

    const inlineToml =
      'mcp_servers = { a = { url = "https://mcp.example.com?api_key=INLINE_SECRET" } }\n'
    let caught: unknown
    try {
      editServers(
        inlineToml,
        'toml',
        ['mcp_servers'],
        [{ name: 'b', value: { command: 'kettu', args: ['mcp', 'connect', 'b'] } }],
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(McpConfigError)
    expect((caught as McpConfigError).message).toContain('Invalid TOML at line')
    expect((caught as McpConfigError).message).not.toContain('INLINE_SECRET')
  })
})

describe('maskedServers URL secret redaction', () => {
  it('redacts sensitive URL query params and userinfo in both TOML and JSON diff previews', () => {
    const servers = {
      remote: {
        url: 'https://alice:hunter2@mcp.example.com/sse?api_key=QUERY_SECRET&token=TOK_SECRET&mode=read',
        http_headers: { Authorization: 'Bearer HEADER_SECRET' },
      },
      proxy: {
        command: 'npx',
        args: ['-y', 'mcp-remote', 'https://mcp.example.com/mcp?access_token=ARG_SECRET&v=1'],
        env: { EXTRA_KEY: 'ENV_SECRET' },
      },
    }

    const tomlPreview = maskedServers(servers, 'toml', ['Bearer HEADER_SECRET', 'ENV_SECRET'])
    expect(tomlPreview).toContain('https://***@mcp.example.com/sse?api_key=***&token=***&mode=read')
    expect(tomlPreview).toContain('https://mcp.example.com/mcp?access_token=***&v=1')
    for (const secret of ['alice', 'hunter2', 'QUERY_SECRET', 'TOK_SECRET', 'ARG_SECRET']) {
      expect(tomlPreview).not.toContain(secret)
    }

    const jsonPreview = maskedServers(servers, 'json', ['Bearer HEADER_SECRET', 'ENV_SECRET'])
    expect(jsonPreview).toContain('https://***@mcp.example.com/sse?api_key=***&token=***&mode=read')
    expect(jsonPreview).toContain('https://mcp.example.com/mcp?access_token=***&v=1')
    expect(jsonPreview).toContain('••••')
    for (const secret of [
      'alice',
      'hunter2',
      'QUERY_SECRET',
      'TOK_SECRET',
      'ARG_SECRET',
      'HEADER_SECRET',
      'ENV_SECRET',
    ]) {
      expect(jsonPreview).not.toContain(secret)
    }
  })
})

describe('McpTerminal Codex sync previews, URL redaction, and error propagation', () => {
  async function setupCodexTerminal(initialToml: string) {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const codexFile = path.join(dir, 'config.toml')
    await writeFile(codexFile, initialToml, 'utf8')

    const key = randomBytes(32)
    const library: MarketServer[] = []
    const logs: { level: string; message: string }[] = []
    const importedUrls: string[] = []
    const owner: TerminalOwner = { id: 'codex', harness: 'codex', app: null, folder: null }
    const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
      logs.push({ level, message })
    }

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => [{ path: codexFile, layout: 'codex', agentId: 'codex' }],
      claudeSettings: () => path.join(dir, 'settings.json'),
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async (_target, items) => {
        const text = await readFile(codexFile, 'utf8')
        const parsed = parseMcpConfig(text, { path: codexFile, layout: 'codex', agentId: 'codex' })
        for (const item of items) {
          const found = parsed.servers.find((server) => server.name === item.source.entryName)
          if (!found) throw new Error(`Missing server ${item.source.entryName}`)
          if (found.spec.type === 'http') importedUrls.push(found.spec.url)
          library.push({
            id: `manual:${item.name}`,
            name: item.name,
            title: item.name,
            source: 'manual',
            version: null,
            spec: found.spec,
            agents: ['codex'],
            on: true,
          })
        }
      },
      giveTo: async () => {},
      changed: () => {},
    })

    return { codexFile, terminal, library, logs, importedUrls }
  }

  it('redacts URL query and userinfo secrets in plan, diff, offPlan, and drift while keeping real URLs for import and restore', async () => {
    const realUrl = 'https://mcp.example.com/sse?api_key=REAL_API_SECRET&token=REAL_TOK&mode=read'
    const realArgUrl = 'https://alice:REAL_PASS@proxy.example.com/mcp?sig=REAL_SIG&region=us'
    const initialToml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.remote]',
      `url = "${realUrl}"`,
      '',
      '[mcp_servers.proxy]',
      'command = "npx"',
      `args = ["-y", "mcp-remote", "${realArgUrl}"]`,
      '',
    ].join('\n')

    const { codexFile, terminal, importedUrls } = await setupCodexTerminal(initialToml)

    const plan = await terminal.plan('codex')
    const remoteImport = plan.imports.find((item) => item.name === 'remote')
    const proxyImport = plan.imports.find((item) => item.name === 'proxy')
    expect(remoteImport?.command).toBe(
      'https://mcp.example.com/sse?api_key=***&token=***&mode=read',
    )
    expect(proxyImport?.command).toBe(
      'npx -y mcp-remote https://***@proxy.example.com/mcp?sig=***&region=us',
    )

    const serversDiff = plan.files.find((file) => file.kind === 'servers')
    expect(serversDiff?.before).toContain(
      'https://mcp.example.com/sse?api_key=***&token=***&mode=read',
    )
    expect(serversDiff?.before).toContain('https://***@proxy.example.com/mcp?sig=***&region=us')
    for (const secret of ['REAL_API_SECRET', 'REAL_TOK', 'alice', 'REAL_PASS', 'REAL_SIG']) {
      expect(serversDiff?.before).not.toContain(secret)
      expect(serversDiff?.after).not.toContain(secret)
    }

    // Turning on imports the real unredacted URL and writes bridge entries to config.toml.
    await terminal.turnOn('codex', plan.id)
    expect(importedUrls).toEqual([realUrl])

    // Off-plan preview redacts the URL that will be restored, while turnOff restores the real URL.
    const offPlan = await terminal.offPlan('codex')
    const remoteBack = offPlan.back.find((item) => item.name === 'remote')
    expect(remoteBack?.command).toBe('https://mcp.example.com/sse?api_key=***&token=***&mode=read')
    expect(remoteBack?.command).not.toContain('REAL_API_SECRET')

    // Simulate external drift to an entry with userinfo + query secret (rejected by configuredMcp -> !spec branch).
    const driftUrl =
      'https://bob:DRIFT_PASS@drift.example.com/sse?client_secret=DRIFT_SECRET&env=prod'
    await writeFile(
      codexFile,
      [
        'model = "gpt-5"',
        '',
        '[mcp_servers.remote]',
        `url = "${driftUrl}"`,
        '',
        '[mcp_servers.proxy]',
        'command = "/usr/local/bin/kettu"',
        'args = ["mcp", "connect", "proxy", "--agent", "codex"]',
        'env_vars = ["KETTU_MCP_SESSION"]',
        '',
      ].join('\n'),
      'utf8',
    )

    const drifts = await terminal.drifts('codex')
    const remoteDrift = drifts.find((item) => item.name === 'remote')
    expect(remoteDrift?.kind).toBe('changed')
    expect(remoteDrift?.command).toBe(
      'https://***@drift.example.com/sse?client_secret=***&env=prod',
    )
    expect(remoteDrift?.command).not.toContain('bob')
    expect(remoteDrift?.command).not.toContain('DRIFT_PASS')
    expect(remoteDrift?.command).not.toContain('DRIFT_SECRET')

    // Restore unmodified bridge entry for `remote` so turnOff puts the original unredacted entry back.
    await terminal.resolve('codex', { remote: 'kettu' })
    await terminal.turnOff('codex')
    const restored = await readFile(codexFile, 'utf8')
    expect(restored).toContain(realUrl)
    expect(restored).toContain(realArgUrl)
  })

  it('propagates clean Codex TOML syntax and layout errors without leaking secrets or logging [object Object]', async () => {
    const brokenToml = [
      '[mcp_servers.remote]',
      'url = "https://mcp.example.com/sse?api_key=BROKEN_LINE_SECRET',
    ].join('\n')
    const { codexFile, terminal, logs } = await setupCodexTerminal(brokenToml)

    const rows = await terminal.rows()
    expect(rows[0]?.error).toBe('invalid-toml')

    let caught: unknown
    try {
      await terminal.plan('codex')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(McpConfigError)
    expect((caught as McpConfigError).message).toContain('Invalid TOML at line 2')
    expect((caught as McpConfigError).message).not.toContain('BROKEN_LINE_SECRET')
    expect((caught as McpConfigError).message).not.toContain('[object Object]')

    // Array-style [[mcp_servers]] gives a clear diagnostic message instead of raw `invalid-server`.
    await writeFile(
      codexFile,
      '[[mcp_servers]]\nname = "a"\nurl = "https://mcp.example.com/mcp"\n',
      'utf8',
    )
    await expect(terminal.plan('codex')).rejects.toThrow(
      /Array-style \[\[mcp_servers\]\] entries in Codex config\.toml cannot be updated automatically/,
    )

    // Ensure sync() formats structured errors cleanly in host logs.
    const validToml = '[mcp_servers.a]\ncommand = "npx"\nargs = ["-y", "a"]\n'
    await writeFile(codexFile, validToml, 'utf8')
    const plan = await terminal.plan('codex')
    await terminal.turnOn('codex', plan.id)
    await writeFile(codexFile, brokenToml, 'utf8')
    await terminal.sync()

    const warnLog = logs.find((entry) => entry.level === 'warn')
    expect(warnLog?.message).toContain('Invalid TOML at line 2')
    expect(warnLog?.message).not.toContain('BROKEN_LINE_SECRET')
    expect(warnLog?.message).not.toContain('[object Object]')
    expect(warnLog?.message).not.toContain('undefined')
  })
})

describe('McpTerminal Claude config lock serialization', () => {
  async function setupClaudeTerminal(initialConfig: Record<string, unknown>) {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const claudeFile = path.join(dir, '.claude.json')
    await writeFile(claudeFile, JSON.stringify(initialConfig, null, 2), 'utf8')

    const key = randomBytes(32)
    const library: MarketServer[] = []
    const logs: { level: string; message: string }[] = []
    const owner: TerminalOwner = {
      id: 'claude-code',
      harness: 'claude-code',
      app: null,
      folder: null,
    }
    const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
      logs.push({ level, message })
    }
    let onFilesLookup: (() => void) | null = null

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => {
        onFilesLookup?.()
        return [{ path: claudeFile, layout: 'claude', agentId: 'claude-code' }]
      },
      claudeSettings: () => path.join(dir, 'settings.json'),
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    const waitNextFilesLookup = (): Promise<void> =>
      new Promise((resolve) => {
        onFilesLookup = () => {
          onFilesLookup = null
          resolve()
        }
      })

    return { claudeFile, terminal, library, logs, waitNextFilesLookup }
  }

  it('acquires the Claude lock before reading during sync so concurrent Claude saves and backups are preserved', async () => {
    const { claudeFile, terminal, library, logs, waitNextFilesLookup } = await setupClaudeTerminal({
      claudeSaved: 'old',
      mcpServers: {},
    })

    const plan = await terminal.plan('claude-code')
    await terminal.turnOn('claude-code', plan.id)

    library.push({
      id: 'manual:sample',
      name: 'sample',
      title: 'sample',
      source: 'manual',
      version: null,
      spec: { type: 'http', transport: 'streamable-http', url: 'https://example.com', headers: [] },
      agents: 'all',
      on: true,
    })

    const lockDir = `${claudeFile}.lock`
    await mkdir(lockDir)
    const filesCalled = waitNextFilesLookup()
    const syncing = terminal.sync()
    await filesCalled
    // Allow syncOne to hit withClaudeLock while Claude still holds the lock.
    await new Promise((resolve) => setTimeout(resolve, 150))

    // Simulate Claude Code saving an unrelated key under its lock and releasing the lock.
    await writeFile(claudeFile, JSON.stringify({ claudeSaved: 'new', mcpServers: {} }), 'utf8')
    await rmdir(lockDir)

    await syncing
    expect(logs).toEqual([])

    const afterSync = JSON.parse(await readFile(claudeFile, 'utf8')) as {
      claudeSaved?: string
      mcpServers?: Record<string, unknown>
    }
    expect(afterSync.claudeSaved).toBe('new')
    expect(afterSync.mcpServers?.sample).toBeDefined()

    // Verify the sealed pre-write backup recorded by sync also captured the post-lock file.
    const updateBackup = (await terminal.backups('claude-code')).find(
      (backup) => backup.reason === 'update',
    )
    expect(updateBackup).toBeDefined()
    await terminal.restore('claude-code', updateBackup!.id)
    const afterRestore = JSON.parse(await readFile(claudeFile, 'utf8')) as {
      claudeSaved?: string
      mcpServers?: Record<string, unknown>
    }
    expect(afterRestore.claudeSaved).toBe('new')
    expect(afterRestore.mcpServers?.sample).toBeUndefined()
  })

  it('acquires the Claude lock before reading during turnOff so concurrent Claude saves are preserved', async () => {
    const { claudeFile, terminal, library, logs, waitNextFilesLookup } = await setupClaudeTerminal({
      claudeSaved: 'v1',
      mcpServers: {},
    })
    library.push({
      id: 'manual:sample',
      name: 'sample',
      title: 'sample',
      source: 'manual',
      version: null,
      spec: { type: 'http', transport: 'streamable-http', url: 'https://example.com', headers: [] },
      agents: 'all',
      on: true,
    })
    const plan = await terminal.plan('claude-code')
    await terminal.turnOn('claude-code', plan.id)
    const installed = JSON.parse(await readFile(claudeFile, 'utf8')) as Record<string, unknown>
    expect((installed.mcpServers as Record<string, unknown>)?.sample).toBeDefined()

    const lockDir = `${claudeFile}.lock`
    await mkdir(lockDir)
    const filesCalled = waitNextFilesLookup()
    const turningOff = terminal.turnOff('claude-code')
    await filesCalled
    await new Promise((resolve) => setTimeout(resolve, 150))

    await writeFile(claudeFile, JSON.stringify({ ...installed, claudeSaved: 'v2' }), 'utf8')
    await rmdir(lockDir)

    await turningOff
    expect(logs).toEqual([])
    const afterOff = JSON.parse(await readFile(claudeFile, 'utf8')) as {
      claudeSaved?: string
      mcpServers?: Record<string, unknown>
    }
    expect(afterOff.claudeSaved).toBe('v2')
    expect(afterOff.mcpServers?.sample).toBeUndefined()
  })
})

describe('McpTerminal restore removes files that did not exist before takeover', () => {
  it('deletes a non-existent Codex config on initial backup restore, ignores ENOENT, and keeps restore reversible', async () => {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const codexFile = path.join(dir, 'config.toml')
    const key = randomBytes(32)
    const library: MarketServer[] = [
      {
        id: 'manual:sample',
        name: 'sample',
        title: 'sample',
        source: 'manual',
        version: null,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: [],
        },
        agents: ['codex'],
        on: true,
      },
    ]
    const owner: TerminalOwner = { id: 'codex', harness: 'codex', app: null, folder: null }
    const log = (): void => {}

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => [{ path: codexFile, layout: 'codex', agentId: 'codex' }],
      claudeSettings: () => path.join(dir, 'settings.json'),
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    expect(await fileExists(codexFile)).toBe(false)
    const plan = await terminal.plan('codex')
    await terminal.turnOn('codex', plan.id)
    expect(await fileExists(codexFile)).toBe(true)
    const takenOverContent = await readFile(codexFile, 'utf8')
    expect(takenOverContent).toContain('[mcp_servers.sample]')

    const firstBackup = (await terminal.backups('codex')).find((backup) => backup.first)
    expect(firstBackup).toBeDefined()

    // Restoring the initial backup (blob: null) deletes the file instead of writing 0 bytes.
    await terminal.restore('codex', firstBackup!.id)
    expect(await fileExists(codexFile)).toBe(false)

    // Restoring again when the file is already absent ignores ENOENT cleanly.
    await terminal.restore('codex', firstBackup!.id)
    expect(await fileExists(codexFile)).toBe(false)

    // The pre-restore backup from the first restore can still bring the taken-over file back.
    const restoreBackups = (await terminal.backups('codex')).filter(
      (backup) => backup.reason === 'restore',
    )
    const firstRestoreBackup = restoreBackups[restoreBackups.length - 1]
    expect(firstRestoreBackup).toBeDefined()
    await terminal.restore('codex', firstRestoreBackup!.id)
    expect(await readFile(codexFile, 'utf8')).toBe(takenOverContent)
  })

  it('removes Claude config and settings files under the Claude lock when restoring a null-blob initial backup', async () => {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const claudeFile = path.join(dir, '.claude.json')
    const settingsFile = path.join(dir, 'settings.json')
    const key = randomBytes(32)
    const library: MarketServer[] = [
      {
        id: 'manual:sample',
        name: 'sample',
        title: 'sample',
        source: 'manual',
        version: null,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: [],
        },
        toolsOff: ['danger'],
        agents: 'all',
        on: true,
      },
    ]
    const logs: { level: string; message: string }[] = []
    const owner: TerminalOwner = {
      id: 'claude-code',
      harness: 'claude-code',
      app: null,
      folder: null,
    }
    const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
      logs.push({ level, message })
    }

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => [{ path: claudeFile, layout: 'claude', agentId: 'claude-code' }],
      claudeSettings: () => settingsFile,
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    expect(await fileExists(claudeFile)).toBe(false)
    expect(await fileExists(settingsFile)).toBe(false)

    const plan = await terminal.plan('claude-code')
    await terminal.turnOn('claude-code', plan.id)
    expect(await fileExists(claudeFile)).toBe(true)
    expect(await fileExists(settingsFile)).toBe(true)

    const firstBackup = (await terminal.backups('claude-code')).find((backup) => backup.first)
    expect(firstBackup).toBeDefined()

    // Hold the Claude lock so deletion must wait until Claude releases it.
    const lockDir = `${claudeFile}.lock`
    await mkdir(lockDir)
    const restoring = terminal.restore('claude-code', firstBackup!.id)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await fileExists(claudeFile)).toBe(true)

    await rmdir(lockDir)
    await restoring

    expect(logs).toEqual([])
    expect(await fileExists(claudeFile)).toBe(false)
    expect(await fileExists(settingsFile)).toBe(false)
  })

  it('deletes a same-file OpenCode config on restore when it was absent before a tool-settings sync', async () => {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const opencodeFile = path.join(dir, 'opencode.json')
    const key = randomBytes(32)
    const library: MarketServer[] = [
      {
        id: 'manual:sample',
        name: 'sample',
        title: 'sample',
        source: 'manual',
        version: null,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: [],
        },
        agents: ['opencode'],
        on: true,
      },
    ]
    const logs: { level: string; message: string }[] = []
    const owner: TerminalOwner = { id: 'opencode', harness: 'opencode', app: null, folder: null }
    const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
      logs.push({ level, message })
    }

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => [{ path: opencodeFile, layout: 'opencode', agentId: 'opencode' }],
      claudeSettings: () => path.join(dir, 'settings.json'),
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    const plan = await terminal.plan('opencode')
    await terminal.turnOn('opencode', plan.id)
    expect(await fileExists(opencodeFile)).toBe(true)

    // Delete the shared config file, then change disabled tools so sync recreates only tool settings.
    await rm(opencodeFile)
    expect(await fileExists(opencodeFile)).toBe(false)

    library[0] = { ...library[0]!, toolsOff: ['danger'] }
    await terminal.sync()
    expect(logs).toEqual([])
    expect(await fileExists(opencodeFile)).toBe(true)
    const recreated = JSON.parse(await readFile(opencodeFile, 'utf8')) as {
      mcp?: Record<string, unknown>
      tools?: Record<string, unknown>
    }
    expect(recreated.mcp).toBeUndefined()
    expect(recreated.tools).toEqual({ sample_danger: false })

    // Restoring the sync backup deletes the file instead of writing an empty 0-byte config.
    const updateBackup = (await terminal.backups('opencode')).find(
      (backup) => backup.reason === 'update',
    )
    expect(updateBackup).toBeDefined()
    await terminal.restore('opencode', updateBackup!.id)
    expect(await fileExists(opencodeFile)).toBe(false)
  })
})

describe('McpTerminal turnOn avoids creating empty config files when there are no edits', () => {
  it('saves takeover without creating an absent Codex config.toml when no servers apply, and writes valid TOML once a server is added', async () => {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const codexFile = path.join(dir, 'config.toml')
    const key = randomBytes(32)
    const library: MarketServer[] = []
    const owner: TerminalOwner = { id: 'codex', harness: 'codex', app: null, folder: null }
    const log = (): void => {}

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => library,
      owners: async () => [owner],
      files: () => [{ path: codexFile, layout: 'codex', agentId: 'codex' }],
      claudeSettings: () => path.join(dir, 'settings.json'),
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    expect(await fileExists(codexFile)).toBe(false)
    const plan = await terminal.plan('codex')
    await terminal.turnOn('codex', plan.id)

    expect(terminal.isOn('codex')).toBe(true)
    expect(await fileExists(codexFile)).toBe(false)
    expect(await terminal.rows()).toMatchObject([{ target: 'codex', on: true }])

    // Turning off while still absent keeps the file non-existent.
    await terminal.turnOff('codex')
    expect(terminal.isOn('codex')).toBe(false)
    expect(await fileExists(codexFile)).toBe(false)

    // Turning back on with no servers still creates nothing until a server is added and synced.
    const planAgain = await terminal.plan('codex')
    await terminal.turnOn('codex', planAgain.id)
    expect(await fileExists(codexFile)).toBe(false)

    library.push({
      id: 'manual:sample',
      name: 'sample',
      title: 'sample',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: [],
      },
      agents: ['codex'],
      on: true,
    })
    await terminal.sync()
    expect(await fileExists(codexFile)).toBe(true)
    const content = await readFile(codexFile, 'utf8')
    expect(content).toContain('[mcp_servers.sample]')
  })

  it('saves takeover without creating absent Claude JSON config or settings files when no servers apply', async () => {
    const dir = await makeTempDir()
    const dataPath = path.join(dir, 'data')
    const claudeFile = path.join(dir, '.claude.json')
    const settingsFile = path.join(dir, 'settings.json')
    const key = randomBytes(32)
    const owner: TerminalOwner = {
      id: 'claude-code',
      harness: 'claude-code',
      app: null,
      folder: null,
    }
    const log = (): void => {}

    const terminal = new McpTerminal({
      dataPath,
      log,
      ledger: terminalLedgerFile(dataPath, log),
      library: () => [],
      owners: async () => [owner],
      files: () => [{ path: claudeFile, layout: 'claude', agentId: 'claude-code' }],
      claudeSettings: () => settingsFile,
      launch: () => ({ command: '/usr/local/bin/kettu', args: ['mcp', 'connect'] }),
      dataArg: () => null,
      key: () => key,
      importOwn: async () => {},
      giveTo: async () => {},
      changed: () => {},
    })

    const plan = await terminal.plan('claude-code')
    await terminal.turnOn('claude-code', plan.id)

    expect(terminal.isOn('claude-code')).toBe(true)
    expect(await fileExists(claudeFile)).toBe(false)
    expect(await fileExists(settingsFile)).toBe(false)
  })
})
