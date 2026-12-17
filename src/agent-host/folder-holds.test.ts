import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { ACP_FOLDERS_DRIVER } from './acp/driver'
import { inspectGeminiSavedAuth } from './acp/gemini-auth'
import { GEMINI } from './agents/gemini'
import { KIRO } from './agents/kiro'
import type { HostedContext } from './driver'
import type { Env } from './find-command'
import { geminiFolderHold, qwenFolderHold } from './folder-holds'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-folder-holds-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
}

describe('geminiFolderHold', () => {
  it('prepares an isolated GEMINI_CLI_HOME with ignoreLocalEnv and folderTrust enabled while preserving user credentials and settings', async () => {
    const userHome = await tempDir()
    const holdDir = await tempDir()
    const ownGemini = path.join(userHome, '.gemini')
    await mkdir(path.join(ownGemini, 'extensions'), { recursive: true })
    await mkdir(path.join(userHome, '.agents', 'skills'), { recursive: true })

    const rawUserSettings =
      '// user settings\n{\n  "ui": { "theme": "dark" },\n  "advanced": { "excludedEnvVars": ["FOO"], "ignoreLocalEnv": false },\n  "security": { "auth": { "selectedType": "oauth-personal" }, "folderTrust": { "enabled": false } },\n  "mcpServers": { "docs": { "command": "docs-mcp" } },\n}\n'
    await writeFile(path.join(ownGemini, 'settings.json'), rawUserSettings)
    await writeFile(path.join(ownGemini, 'oauth_creds.json'), '{"refresh_token":"tok"}')
    await writeFile(path.join(ownGemini, 'google_accounts.json'), '{"active":"dev@example.com"}')
    await writeFile(path.join(ownGemini, 'gemini-credentials.json'), 'encrypted')
    await writeFile(
      path.join(ownGemini, 'trustedFolders.json'),
      JSON.stringify({ '/trusted/repo': 'TRUST_FOLDER' }),
    )
    await writeFile(path.join(ownGemini, 'GEMINI.md'), 'global memory')
    await writeFile(path.join(userHome, '.env'), 'HOME_KEY=1\n')

    const existingSystemFile = path.join(await tempDir(), 'system-settings.json')
    await writeFile(existingSystemFile, JSON.stringify({ general: { disableAutoUpdate: true } }))

    const env = await geminiFolderHold(
      holdDir,
      { HOME: userHome, GEMINI_CLI_SYSTEM_SETTINGS_PATH: existingSystemFile },
      'darwin',
    )

    const heldHome = env.GEMINI_CLI_HOME!
    expect(heldHome).toBe(path.join(holdDir, 'gemini-home'))
    const heldGemini = path.join(heldHome, '.gemini')

    // User-owned settings.json in GEMINI_CLI_HOME enforces ignoreLocalEnv + folderTrust for Gemini CLI 0.68+.
    expect(await readJson(path.join(heldGemini, 'settings.json'))).toEqual({
      ui: { theme: 'dark' },
      advanced: { excludedEnvVars: ['FOO'], ignoreLocalEnv: true },
      security: {
        auth: { selectedType: 'oauth-personal' },
        folderTrust: { enabled: true },
      },
      mcpServers: { docs: { command: 'docs-mcp' } },
    })

    // User's real settings.json is never modified.
    expect(await readFile(path.join(ownGemini, 'settings.json'), 'utf8')).toBe(rawUserSettings)

    // OAuth credentials, extensions, memory, trustedFolders.json, home .env, and .agents are preserved.
    expect(await readlink(path.join(heldGemini, 'oauth_creds.json'))).toBe(
      path.join(ownGemini, 'oauth_creds.json'),
    )
    expect(await readlink(path.join(heldGemini, 'google_accounts.json'))).toBe(
      path.join(ownGemini, 'google_accounts.json'),
    )
    expect(await readlink(path.join(heldGemini, 'gemini-credentials.json'))).toBe(
      path.join(ownGemini, 'gemini-credentials.json'),
    )
    expect(await readlink(path.join(heldGemini, 'trustedFolders.json'))).toBe(
      path.join(ownGemini, 'trustedFolders.json'),
    )
    expect(await readlink(path.join(heldGemini, 'extensions'))).toBe(
      path.join(ownGemini, 'extensions'),
    )
    expect(await readlink(path.join(heldGemini, 'GEMINI.md'))).toBe(
      path.join(ownGemini, 'GEMINI.md'),
    )
    expect(await readlink(path.join(heldHome, '.env'))).toBe(path.join(userHome, '.env'))
    expect(await readlink(path.join(heldHome, '.agents'))).toBe(path.join(userHome, '.agents'))

    // Held process gets an empty trustedFolders.json so no workspace is treated as trusted.
    expect(env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBe(
      path.join(holdDir, 'gemini-trusted-folders.json'),
    )
    expect(await readJson(env.GEMINI_CLI_TRUSTED_FOLDERS_PATH!)).toEqual({})

    // User's real trustedFolders.json stays untouched.
    expect(await readJson(path.join(ownGemini, 'trustedFolders.json'))).toEqual({
      '/trusted/repo': 'TRUST_FOLDER',
    })

    // Legacy GEMINI_CLI_SYSTEM_SETTINGS_PATH is preserved for older Gemini CLI versions (<0.68).
    expect(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(
      path.join(holdDir, 'gemini-system-settings.json'),
    )
    expect(await readJson(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!)).toEqual({
      general: { disableAutoUpdate: true },
      advanced: { ignoreLocalEnv: true },
      security: { folderTrust: { enabled: true } },
    })

    // Saved OAuth pre-check succeeds when evaluated against the held GEMINI_CLI_HOME.
    expect(await inspectGeminiSavedAuth({ env, platform: 'darwin' })).toEqual({
      ok: true,
      selectedType: 'oauth-personal',
    })
  })

  it('respects explicit GEMINI_CLI_HOME in env as the source user home and cleans up removed entries on restart', async () => {
    const defaultHome = await tempDir()
    const customHome = await tempDir()
    const holdDir = await tempDir()
    await mkdir(path.join(customHome, '.gemini'), { recursive: true })
    await writeFile(
      path.join(customHome, '.gemini', 'settings.json'),
      JSON.stringify({ general: { vimMode: true } }),
    )
    await writeFile(path.join(customHome, '.env'), 'FROM_CUSTOM=1\n')
    await writeFile(path.join(customHome, '.gemini', 'GEMINI.md'), 'custom')

    const first = await geminiFolderHold(
      holdDir,
      { HOME: defaultHome, GEMINI_CLI_HOME: customHome },
      'linux',
    )
    expect(await readJson(path.join(first.GEMINI_CLI_HOME!, '.gemini', 'settings.json'))).toEqual({
      general: { vimMode: true },
      advanced: { ignoreLocalEnv: true },
      security: { folderTrust: { enabled: true } },
    })
    expect(await readlink(path.join(first.GEMINI_CLI_HOME!, '.env'))).toBe(
      path.join(customHome, '.env'),
    )

    // Remove .env and GEMINI.md from the user's custom home and re-run hold sync.
    await rm(path.join(customHome, '.env'))
    await rm(path.join(customHome, '.gemini', 'GEMINI.md'))
    const second = await geminiFolderHold(
      holdDir,
      { HOME: defaultHome, GEMINI_CLI_HOME: customHome },
      'linux',
    )
    await expect(lstat(path.join(second.GEMINI_CLI_HOME!, '.env'))).rejects.toThrow()
    await expect(
      lstat(path.join(second.GEMINI_CLI_HOME!, '.gemini', 'GEMINI.md')),
    ).rejects.toThrow()
  })

  it('handles missing user .gemini folder and broken symlinks cleanly', async () => {
    const userHome = await tempDir()
    const holdDir = await tempDir()

    const first = await geminiFolderHold(holdDir, { HOME: userHome }, 'darwin')
    expect(await readJson(path.join(first.GEMINI_CLI_HOME!, '.gemini', 'settings.json'))).toEqual({
      advanced: { ignoreLocalEnv: true },
      security: { folderTrust: { enabled: true } },
    })

    // Add a dangling symlink inside user ~/.gemini and verify hold sync does not fail.
    await mkdir(path.join(userHome, '.gemini'), { recursive: true })
    await symlink(
      path.join(userHome, 'does-not-exist'),
      path.join(userHome, '.gemini', 'broken-link'),
    )
    const second = await geminiFolderHold(holdDir, { HOME: userHome }, 'darwin')
    await expect(
      lstat(path.join(second.GEMINI_CLI_HOME!, '.gemini', 'broken-link')),
    ).rejects.toThrow()
  })

  it('falls back to copying and refreshing credentials and home .env on Windows EPERM', async () => {
    const userHome = await tempDir()
    const holdDir = await tempDir()
    const ownGemini = path.join(userHome, '.gemini')
    await mkdir(ownGemini, { recursive: true })
    await writeFile(path.join(ownGemini, 'oauth_creds.json'), '{"refresh_token":"v1"}')
    await writeFile(path.join(userHome, '.env'), 'KEY=v1\n')

    const epermSymlink = async () => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }

    const first = await geminiFolderHold(holdDir, { USERPROFILE: userHome }, 'win32', {
      createSymlink: epermSymlink,
    })
    const copiedCreds = path.join(first.GEMINI_CLI_HOME!, '.gemini', 'oauth_creds.json')
    const copiedEnv = path.join(first.GEMINI_CLI_HOME!, '.env')
    expect((await lstat(copiedCreds)).isSymbolicLink()).toBe(false)
    expect(await readJson(copiedCreds)).toEqual({ refresh_token: 'v1' })
    expect(await readFile(copiedEnv, 'utf8')).toBe('KEY=v1\n')

    // Updated credentials and home .env are refreshed on next start; removing .env cleans the copy.
    await writeFile(path.join(ownGemini, 'oauth_creds.json'), '{"refresh_token":"v2"}')
    await rm(path.join(userHome, '.env'))
    await geminiFolderHold(holdDir, { USERPROFILE: userHome }, 'win32', {
      createSymlink: epermSymlink,
    })
    expect(await readJson(copiedCreds)).toEqual({ refresh_token: 'v2' })
    await expect(lstat(copiedEnv)).rejects.toThrow()
  })
})

describe('qwenFolderHold', () => {
  it('enables folderTrust in system settings and writes an empty trusted folders list', async () => {
    const holdDir = await tempDir()
    const existing = path.join(await tempDir(), 'qwen-system.json')
    await writeFile(existing, JSON.stringify({ ui: { theme: 'ansi' } }))

    const env = await qwenFolderHold(
      holdDir,
      { QWEN_CODE_SYSTEM_SETTINGS_PATH: existing },
      'darwin',
    )
    expect(await readJson(env.QWEN_CODE_SYSTEM_SETTINGS_PATH!)).toEqual({
      ui: { theme: 'ansi' },
      security: { folderTrust: { enabled: true } },
    })
    expect(await readJson(env.QWEN_CODE_TRUSTED_FOLDERS_PATH!)).toEqual({})
  })
})

describe('ACP_FOLDERS_DRIVER with geminiFolderHold', () => {
  it('applies folder hold on untrusted shared and provider sessions without clobbering trusted sessions or leaking Windows case variants', async () => {
    const userHome = await tempDir()
    const holdDir = await tempDir()
    const heldProviderHome = await tempDir()
    const trustedProviderHome = await tempDir()
    const off = await geminiFolderHold(holdDir, { HOME: userHome }, 'win32')

    const spawned: { env: Env; cwd?: string }[] = []
    const context = {
      def: GEMINI,
      hooks: {
        traffic: () => {},
        log: () => {},
        event: () => {},
      },
      spec: { command: 'gemini', args: ['--acp'], display: { command: 'gemini', args: ['--acp'] } },
      env: {
        USERPROFILE: userHome,
        gemini_cli_home: userHome,
        gemini_cli_trusted_folders_path: 'C:\\legacy\\trusted.json',
      },
      platform: 'win32',
      folderConfigOff: off,
      spawn: (opts: { env?: Env; cwd?: string }) => {
        spawned.push({ env: opts.env ?? {}, cwd: opts.cwd })
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let buf = ''
        stdin.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line) as { id?: number | string; method?: string }
            if (msg.method === 'initialize' && msg.id !== undefined) {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: 'gemini', version: '0.73.0' },
                    agentCapabilities: {},
                    authMethods: [],
                  },
                })}\n`,
              )
            } else if (msg.method === 'session/new' && msg.id !== undefined) {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { sessionId: `s-${spawned.length}` },
                })}\n`,
              )
            }
          }
        })
        return { stdin, stdout, pid: 1000 + spawned.length }
      },
    } as unknown as HostedContext

    const connection = ACP_FOLDERS_DRIVER.connect(context)
    try {
      // 1. Initial shared held process gets folder hold env with Windows case variants replaced.
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.env.GEMINI_CLI_HOME).toBe(off.GEMINI_CLI_HOME)
      expect(spawned[0]!.env.gemini_cli_home).toBeUndefined()
      expect(spawned[0]!.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBe(
        off.GEMINI_CLI_TRUSTED_FOLDERS_PATH,
      )
      expect(spawned[0]!.env.gemini_cli_trusted_folders_path).toBeUndefined()
      expect(spawned[0]!.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(
        off.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
      )

      // 2. Untrusted provider session keeps provider's held GEMINI_CLI_HOME AND hold's empty trust file.
      await connection.newSession('/untrusted', {
        mcpServers: [],
        providerLaunch: {
          env: { GEMINI_CLI_HOME: heldProviderHome, GEMINI_API_KEY: 'key' },
        },
      })
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.env.GEMINI_CLI_HOME).toBe(heldProviderHome)
      expect(spawned[1]!.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBe(
        off.GEMINI_CLI_TRUSTED_FOLDERS_PATH,
      )
      expect(spawned[1]!.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(
        off.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
      )

      // 3. Trusted provider session does NOT apply folder hold.
      const userTrustPath = path.join(userHome, '.gemini', 'trustedFolders.json')
      await connection.newSession('/trusted', {
        mcpServers: [],
        projectTrusted: true,
        providerLaunch: {
          env: {
            GEMINI_CLI_HOME: trustedProviderHome,
            GEMINI_CLI_TRUSTED_FOLDERS_PATH: userTrustPath,
          },
        },
      })
      expect(spawned).toHaveLength(3)
      expect(spawned[2]!.env.GEMINI_CLI_HOME).toBe(trustedProviderHome)
      expect(spawned[2]!.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBe(userTrustPath)
      expect(spawned[2]!.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBeUndefined()
    } finally {
      connection.close()
    }
  })
})

describe('ACP_FOLDERS_DRIVER with folderConfigOffArgs', () => {
  it('starts only the held process with the arguments that turn the folder config off', async () => {
    const spawned: { args: readonly string[] }[] = []
    const context = {
      def: KIRO,
      hooks: { traffic: () => {}, log: () => {}, event: () => {} },
      spec: { command: 'kiro-cli', args: ['acp'], display: { command: 'kiro-cli', args: ['acp'] } },
      env: { HOME: '/home/user' },
      platform: 'linux',
      folderConfigOffArgs: ['--agent-engine=v3', '--workspace-trust=untrusted'],
      spawn: (opts: { args: readonly string[] }) => {
        spawned.push({ args: opts.args })
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let buf = ''
        stdin.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line) as { id?: number | string; method?: string }
            if (msg.id === undefined) continue
            const result =
              msg.method === 'initialize'
                ? {
                    protocolVersion: 1,
                    agentInfo: { name: 'kiro', version: '3.11.0' },
                    agentCapabilities: {},
                    authMethods: [],
                  }
                : msg.method === 'session/new'
                  ? { sessionId: `s-${spawned.length}` }
                  : null
            if (result) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
          }
        })
        return { stdin, stdout, pid: 2000 + spawned.length }
      },
    } as unknown as HostedContext

    const connection = ACP_FOLDERS_DRIVER.connect(context)
    try {
      expect(spawned[0]!.args).toEqual(['acp', '--agent-engine=v3', '--workspace-trust=untrusted'])
      await connection.newSession('/trusted', { mcpServers: [], projectTrusted: true })
      expect(spawned.at(-1)!.args).toEqual(['acp'])
    } finally {
      connection.close()
    }
  })
})
