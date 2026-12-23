import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { installMethodOf, updatePlan } from '../binary-install'
import { buildCatalog } from '../catalog'
import { KIMI } from '../agents/kimi'
import type { Env } from '../find-command'
import { tempFolder } from '../testing/temp'
import { outsideProject } from './program'
import { movedScriptFolders, ScriptRegions } from './script-install'

const installs = KIMI.installs!
const GLOBAL = 'https://code.kimi.ai/kimi-code/install.sh'
const MAINLAND = 'https://code.kimi.com/kimi-code/install.sh'

describe('a program its vendor script installed (#10288)', () => {
  /** The command that updates the Kimi Code at `program`, with only `up` answering. */
  async function commandFor(
    program: string,
    home: string,
    { env = {}, up = [], platform = 'linux' as const as 'linux' | 'win32' } = {} as {
      env?: Env
      up?: string[]
      platform?: 'linux' | 'win32'
    },
  ): Promise<{ command: string | undefined; asked: string[]; env: Env | undefined }> {
    const asked: string[] = []
    const fetch = async (input: string | URL | Request) => {
      asked.push(String(input))
      if (!up.includes(String(input))) throw new Error('unreachable')
      return new Response(null)
    }
    const routes = await new ScriptRegions().installsFor(installs, program, {
      platform,
      env,
      home,
      fetch,
    })
    const plan = await updatePlan(routes, 'script', {
      platform,
      env: { PATH: platform === 'win32' ? 'C:\\bin' : '/usr/bin' },
      npm: null,
      program,
      isExecutable: async () => true,
    })
    return { command: plan?.command, asked, env: plan?.run?.env }
  }

  it('tells the script install by its folder, moved or not, and leaves npm as it is', () => {
    const at = (file: string, env: Env = {}, platform: 'linux' | 'win32' = 'linux') =>
      installMethodOf(installs, file, {
        platform,
        home: platform === 'win32' ? 'C:\\Users\\a' : '/home/a',
        scriptFolders: movedScriptFolders(installs, { platform, env }),
      })
    expect(at('/home/a/.kimi-code/bin/kimi')).toBe('script')
    expect(at('C:\\Users\\a\\.kimi-code\\bin\\kimi.exe', {}, 'win32')).toBe('script')
    expect(at('/opt/kimi/bin/kimi')).toBeNull()
    expect(at('/opt/kimi/bin/kimi', { KIMI_INSTALL_DIR: '/opt/kimi' })).toBe('script')
    expect(at('/opt/kimi/bin/kimi', { KIMI_CODE_HOME: '/opt/kimi' })).toBe('script')
    expect(
      at('/usr/local/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs', {
        KIMI_INSTALL_DIR: '/usr/local',
      }),
    ).toBe('npm')
  })

  it('updates from the address the installer noted', async () => {
    const home = await tempFolder('kettu-kimi-')
    const program = path.join(home, '.kimi-code/bin/kimi')
    await mkdir(path.dirname(program), { recursive: true })
    for (const [region, url] of [
      ['global', GLOBAL],
      ['mainland-cn', MAINLAND],
    ] as const) {
      await writeFile(path.join(home, '.kimi-code/region'), `${region}\n`)
      expect(await commandFor(program, home)).toMatchObject({
        command: `curl -fsSL ${url} | bash`,
        asked: [],
      })
    }
  })

  it('takes the address that can be reached when none was noted', async () => {
    const program = '/nowhere/.kimi-code/bin/kimi'
    expect(await commandFor(program, '/nowhere', { up: [MAINLAND] })).toMatchObject({
      command: `curl -fsSL ${MAINLAND} | bash`,
      asked: [GLOBAL, MAINLAND],
    })
    expect(await commandFor(program, '/nowhere')).toMatchObject({
      command: `curl -fsSL ${GLOBAL} | bash`,
    })
  })

  it('names the folder of a copy the script would not find by itself', async () => {
    const up = [GLOBAL]
    expect((await commandFor('/opt/my kimi/bin/kimi', '/nowhere', { up })).command).toBe(
      `curl -fsSL ${GLOBAL} | KIMI_INSTALL_DIR='/opt/my kimi' bash`,
    )
    const env = { KIMI_INSTALL_DIR: '/opt/kimi' }
    expect((await commandFor('/opt/kimi/bin/kimi', '/nowhere', { up, env })).command).toBe(
      `curl -fsSL ${GLOBAL} | bash`,
    )
    const windows = await commandFor('D:\\kimi\\bin\\kimi.exe', 'C:\\Users\\a', {
      platform: 'win32',
      up: ['https://code.kimi.ai/kimi-code/install.ps1'],
    })
    expect(windows.command).toMatch(
      /^\$env:KIMI_INSTALL_DIR='D:\\kimi'; irm .+install\.ps1.* \| iex$/,
    )
    expect(windows.env).toEqual({ KIMI_INSTALL_DIR: 'D:\\kimi' })
  })

  it('has a script route for every agent found where its script puts it', () => {
    for (const def of buildCatalog(null)) {
      if (def.launch.kind !== 'package' || !def.launch.installedAt) continue
      for (const file of def.launch.installedAt) {
        expect(
          installMethodOf(def.installs!, `/home/a/${file}`, { platform: 'linux', home: '/home/a' }),
          def.id,
        ).toBe('script')
      }
    }
  })
})

describe('an npm folder with a package.json in it (#9985)', () => {
  const PACKAGE = '@openai/codex'
  const cases = [
    { platform: 'win32', dir: 'C:\\Users\\a\\AppData\\Roaming\\npm', other: 'D:\\work\\app' },
    { platform: 'linux', dir: '/usr/local', other: '/work/app' },
  ] as const

  it.each(cases)('is a project only when it lists the program, on $platform', async (item) => {
    const { platform, dir, other } = item
    const folderOf = (prefix: string): string => (platform === 'win32' ? prefix : `${prefix}/lib`)
    const placed = (prefix: string, listed: string, own: string | null = dir) =>
      outsideProject(
        { global: { manager: 'npm' as const, dir: prefix } },
        PACKAGE,
        platform,
        async () => own,
        async (file) => {
          expect(file).toBe(
            folderOf(prefix) + (platform === 'win32' ? '\\package.json' : '/package.json'),
          )
          return JSON.stringify({ dependencies: { [listed]: '1.0.0' } })
        },
      )
    const kept = (prefix: string) => ({ global: { manager: 'npm', dir: prefix } })
    expect(await placed(dir, '@deepseek-ai/dsh')).toEqual(kept(dir))
    expect(await placed(other, '@deepseek-ai/dsh')).toEqual(kept(other))
    // npm's own global folder is global, whatever is in it.
    expect(await placed(dir, PACKAGE)).toEqual(kept(dir))
    expect(await placed(other, PACKAGE)).toEqual({
      global: { manager: 'npm', dir: null, project: folderOf(other) },
    })
  })
})
