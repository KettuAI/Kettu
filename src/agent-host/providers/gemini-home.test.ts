import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { geminiProviderHome, syncGeminiHome } from './gemini-home'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-gemini-home-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
}

describe('geminiProviderHome', () => {
  it('selects gateway auth in its own copy and never writes the user settings', async () => {
    const user = await tempDir()
    const kettu = await tempDir()
    const own = path.join(user, '.gemini')
    await mkdir(path.join(own, 'tmp'), { recursive: true })
    const settings =
      '// mine\n{"general":{"disableAutoUpdate":true},"security":{"auth":{"selectedType":"oauth-personal"}},"mcpServers":{"x":{"command":"x"}}}\n'
    await writeFile(path.join(own, 'settings.json'), settings)
    await writeFile(path.join(own, 'oauth_creds.json'), '{"refresh_token":"secret"}')
    await writeFile(path.join(own, 'google_accounts.json'), '{"active":"a@example.com"}')
    await writeFile(path.join(own, 'GEMINI.md'), 'memory')

    const home = await geminiProviderHome(kettu, user)
    const copy = path.join(home, '.gemini')

    expect(await readJson(path.join(copy, 'settings.json'))).toEqual({
      general: { disableAutoUpdate: true },
      security: { auth: { selectedType: 'gateway' } },
      mcpServers: { x: { command: 'x' } },
    })
    // What Gemini CLI saves there stays in Kettu's copy.
    await writeFile(path.join(copy, 'settings.json'), '{"security":{"auth":{"selectedType":"x"}}}')
    expect(await readFile(path.join(own, 'settings.json'), 'utf8')).toBe(settings)

    expect(await readlink(path.join(copy, 'GEMINI.md'))).toBe(path.join(own, 'GEMINI.md'))
    expect(await readlink(path.join(copy, 'tmp'))).toBe(path.join(own, 'tmp'))
    // The sign-in files are left out, so clearing them there never reaches the user's.
    await expect(lstat(path.join(copy, 'oauth_creds.json'))).rejects.toThrow()
    await expect(lstat(path.join(copy, 'google_accounts.json'))).rejects.toThrow()
  })

  it('follows the user folder on the next start', async () => {
    const user = await tempDir()
    const kettu = await tempDir()
    const own = path.join(user, '.gemini')
    await mkdir(own, { recursive: true })
    await writeFile(path.join(own, 'GEMINI.md'), 'memory')

    const home = await geminiProviderHome(kettu, user)
    await rm(path.join(own, 'GEMINI.md'))
    await writeFile(path.join(own, 'settings.json'), '{"ui":{"theme":"x"}}')
    await geminiProviderHome(kettu, user)

    await expect(lstat(path.join(home, '.gemini', 'GEMINI.md'))).rejects.toThrow()
    expect(await readJson(path.join(home, '.gemini', 'settings.json'))).toEqual({
      ui: { theme: 'x' },
      security: { auth: { selectedType: 'gateway' } },
    })
  })

  it('starts from empty settings when the user has none', async () => {
    const home = await geminiProviderHome(await tempDir(), await tempDir())
    expect(await readJson(path.join(home, '.gemini', 'settings.json'))).toEqual({
      security: { auth: { selectedType: 'gateway' } },
    })
  })

  it('pins model.name to the selected model and overrides conflicting user model settings (#5278)', async () => {
    const user = await tempDir()
    const kettu = await tempDir()
    const own = path.join(user, '.gemini')
    await mkdir(own, { recursive: true })
    const rawUserSettings = JSON.stringify({
      security: { auth: { selectedType: 'oauth-personal' } },
      model: { name: 'gemini-3.8-flash', maxSessionTurns: 40 },
    })
    await writeFile(path.join(own, 'settings.json'), rawUserSettings)

    const home = await geminiProviderHome(kettu, user, 'gemini-3.5-flash')
    expect(await readJson(path.join(home, '.gemini', 'settings.json'))).toEqual({
      security: { auth: { selectedType: 'gateway' } },
      model: { name: 'gemini-3.5-flash', maxSessionTurns: 40 },
    })
    // User settings stay untouched.
    expect(await readFile(path.join(own, 'settings.json'), 'utf8')).toBe(rawUserSettings)

    // Without an explicit model, stale model.name is stripped while non-conflicting keys remain.
    await geminiProviderHome(kettu, user)
    expect(await readJson(path.join(home, '.gemini', 'settings.json'))).toEqual({
      security: { auth: { selectedType: 'gateway' } },
      model: { maxSessionTurns: 40 },
    })
  })

  it('refreshes copied trustedFolders.json on Windows when symlink fails with EPERM', async () => {
    const user = await tempDir()
    const kettu = await tempDir()
    const own = path.join(user, '.gemini')
    await mkdir(own, { recursive: true })
    await writeFile(path.join(own, 'trustedFolders.json'), JSON.stringify({ '/a': 'TRUST_FOLDER' }))

    const epermSymlink = async () => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }

    const home = await geminiProviderHome(kettu, user, undefined, {
      platform: 'win32',
      createSymlink: epermSymlink,
    })
    const copiedTrust = path.join(home, '.gemini', 'trustedFolders.json')
    expect((await lstat(copiedTrust)).isSymbolicLink()).toBe(false)
    expect(await readJson(copiedTrust)).toEqual({ '/a': 'TRUST_FOLDER' })

    // User later trusts another folder; next start must refresh the copied file instead of keeping stale data.
    await writeFile(
      path.join(own, 'trustedFolders.json'),
      JSON.stringify({ '/a': 'TRUST_FOLDER', '/b': 'TRUST_FOLDER' }),
    )
    await geminiProviderHome(kettu, user, undefined, {
      platform: 'win32',
      createSymlink: epermSymlink,
    })
    expect(await readJson(copiedTrust)).toEqual({
      '/a': 'TRUST_FOLDER',
      '/b': 'TRUST_FOLDER',
    })
  })

  it('enforces ignoreLocalEnv and folderTrust and mirrors root .env/.agents when requested for held provider runs', async () => {
    const user = await tempDir()
    const kettu = await tempDir()
    const own = path.join(user, '.gemini')
    await mkdir(own, { recursive: true })
    await mkdir(path.join(user, '.agents'), { recursive: true })
    await writeFile(
      path.join(own, 'settings.json'),
      JSON.stringify({
        advanced: { ignoreLocalEnv: false, excludedEnvVars: ['X'] },
        security: { auth: { selectedType: 'oauth-personal' }, folderTrust: { enabled: false } },
      }),
    )
    await writeFile(path.join(own, 'oauth_creds.json'), '{"refresh_token":"secret"}')
    await writeFile(path.join(user, '.env'), 'HOME_ENV=1\n')

    const home = await geminiProviderHome(kettu, user, 'gemini-3.5-flash', {
      ignoreLocalEnv: true,
      enforceFolderTrust: true,
    })

    expect(await readJson(path.join(home, '.gemini', 'settings.json'))).toEqual({
      advanced: { ignoreLocalEnv: true, excludedEnvVars: ['X'] },
      security: { auth: { selectedType: 'gateway' }, folderTrust: { enabled: true } },
      model: { name: 'gemini-3.5-flash' },
    })
    expect(await readlink(path.join(home, '.env'))).toBe(path.join(user, '.env'))
    expect(await readlink(path.join(home, '.agents'))).toBe(path.join(user, '.agents'))
    await expect(lstat(path.join(home, '.gemini', 'oauth_creds.json'))).rejects.toThrow()
  })

  it('refuses to overwrite userHome directly and ignores dangling symlinks in syncGeminiHome', async () => {
    const user = await tempDir()
    await expect(
      syncGeminiHome(user, user, { transformSettings: (settings) => settings }),
    ).rejects.toThrow(/must not match/i)

    const kettu = await tempDir()
    await mkdir(path.join(user, '.gemini'), { recursive: true })
    await symlink(path.join(user, 'missing'), path.join(user, '.gemini', 'dangling'))
    const home = await syncGeminiHome(kettu, user, {
      transformSettings: (settings) => settings,
    })
    await expect(lstat(path.join(home, '.gemini', 'dangling'))).rejects.toThrow()
  })
})
