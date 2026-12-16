import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import {
  resolveZCodeDesktopCli,
  zcodeKeyringImportArg,
  type ZCodeDesktopFiles,
} from './desktop-cli'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

function makeFiles(entries: readonly string[], platform: Platform): ZCodeDesktopFiles {
  const keys = new Set(entries.map((entry) => (platform === 'win32' ? entry.toLowerCase() : entry)))
  return {
    isFile: async (file) => keys.has(platform === 'win32' ? file.toLowerCase() : file),
    realpath: async (file) => file,
    readText: async () => {
      throw new Error('unexpected readText')
    },
  }
}

function decodeImportHook(arg: string): string {
  const prefix = '--import=data:text/javascript;base64,'
  expect(arg.startsWith(prefix)).toBe(true)
  return Buffer.from(arg.slice(prefix.length), 'base64').toString('utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('resolveZCodeDesktopCli keyring ESM hook', () => {
  it('adds base64 --import hook resolving @napi-rs/keyring from macOS app.asar (plain Node and Electron fs)', async () => {
    const cli = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
    const helper =
      '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper'
    const asar = '/Applications/ZCode.app/Contents/Resources/app.asar'
    const asarKeyring =
      '/Applications/ZCode.app/Contents/Resources/app.asar/node_modules/@napi-rs/keyring/index.js'

    // Plain Node host sees app.asar as a regular file.
    const fromPlainNodeHost = await resolveZCodeDesktopCli(
      cli,
      'darwin',
      makeFiles([cli, helper, asar], 'darwin'),
      '/usr/local/bin/node',
      { HOME: '/Users/alice' },
    )
    expect(fromPlainNodeHost?.runner).toBe(helper)
    expect(fromPlainNodeHost?.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(fromPlainNodeHost?.runnerArgs).toEqual([zcodeKeyringImportArg(asarKeyring)])

    const source = decodeImportHook(fromPlainNodeHost!.runnerArgs![0]!)
    expect(source).toContain('typeof m.registerHooks==="function"')
    expect(source).toContain('existsSync(p)')
    expect(source).toContain('@napi-rs/keyring')
    expect(source).toContain(JSON.stringify(asarKeyring))

    // Electron host patches fs so app.asar is a virtual directory and only the inner file reports isFile=true.
    const fromElectronHost = await resolveZCodeDesktopCli(
      cli,
      'darwin',
      makeFiles([cli, helper, asarKeyring], 'darwin'),
      '/usr/local/bin/node',
      { HOME: '/Users/alice' },
    )
    expect(fromElectronHost?.runnerArgs).toEqual([zcodeKeyringImportArg(asarKeyring)])
  })

  it('adds base64 --import hook on Linux and Windows for packaged app.asar', async () => {
    const linuxCli = '/opt/ZCode/resources/glm/zcode.cjs'
    const linuxRunner = '/opt/ZCode/zcode'
    const linuxAsar = '/opt/ZCode/resources/app.asar'
    const linuxKeyring = '/opt/ZCode/resources/app.asar/node_modules/@napi-rs/keyring/index.js'
    const linux = await resolveZCodeDesktopCli(
      linuxCli,
      'linux',
      makeFiles([linuxCli, linuxRunner, linuxAsar], 'linux'),
      null,
      { HOME: '/home/alice' },
    )
    expect(linux?.runner).toBe(linuxRunner)
    expect(linux?.runnerArgs).toEqual([zcodeKeyringImportArg(linuxKeyring)])

    const winCli = 'C:\\Users\\alice\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs'
    const winRunner = 'C:\\Users\\alice\\AppData\\Local\\Programs\\ZCode\\ZCode.exe'
    const winAsar = 'C:\\Users\\alice\\AppData\\Local\\Programs\\ZCode\\resources\\app.asar'
    const winKeyring =
      'C:\\Users\\alice\\AppData\\Local\\Programs\\ZCode\\resources\\app.asar\\node_modules\\@napi-rs\\keyring\\index.js'
    const win = await resolveZCodeDesktopCli(
      winCli,
      'win32',
      makeFiles([winCli, winRunner, winAsar], 'win32'),
      null,
      { USERPROFILE: 'C:\\Users\\alice' },
    )
    expect(win?.runner).toBe(winRunner)
    expect(win?.runnerArgs).toEqual([zcodeKeyringImportArg(winKeyring)])
    expect(decodeImportHook(win!.runnerArgs![0]!)).toContain(JSON.stringify(winKeyring))
  })

  it('supports unpacked resources/app keyring for both Electron and plain Node runners, and omits hook for plain Node with app.asar only', async () => {
    const cli = '/opt/ZCode/resources/glm/zcode.cjs'
    const asar = '/opt/ZCode/resources/app.asar'
    const unpackedKeyring = '/opt/ZCode/resources/app/node_modules/@napi-rs/keyring/index.js'

    // Plain Node fallback cannot read inside app.asar, so no hook should be added when only app.asar exists.
    const plainAsarOnly = await resolveZCodeDesktopCli(
      cli,
      'linux',
      makeFiles([cli, asar], 'linux'),
      '/usr/bin/node',
      { HOME: '/home/alice' },
    )
    expect(plainAsarOnly?.runner).toBe('/usr/bin/node')
    expect(plainAsarOnly?.runnerArgs).toBeUndefined()

    // Unpacked resources/app keyring works even when falling back to plain Node.
    const plainUnpacked = await resolveZCodeDesktopCli(
      cli,
      'linux',
      makeFiles([cli, unpackedKeyring], 'linux'),
      '/usr/bin/node',
      { HOME: '/home/alice' },
    )
    expect(plainUnpacked?.runner).toBe('/usr/bin/node')
    expect(plainUnpacked?.runnerArgs).toEqual([zcodeKeyringImportArg(unpackedKeyring)])
  })

  it('resolves dynamic ESM import("@napi-rs/keyring") from a CJS script in Node without NODE_OPTIONS', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-hook-'))
    tempDirs.push(root)
    const keyringDir = path.join(root, 'app', 'node_modules', '@napi-rs', 'keyring')
    const keyringEntry = path.join(keyringDir, 'index.js')
    const glmDir = path.join(root, 'glm')
    const script = path.join(glmDir, 'zcode.cjs')
    await mkdir(keyringDir, { recursive: true })
    await mkdir(glmDir, { recursive: true })
    await writeFile(keyringEntry, 'exports.Entry = class Entry { static ok = "from-app-dir" }\n')
    await writeFile(
      script,
      'import("@napi-rs/keyring").then((m) => console.log(m.Entry.ok || m.default?.Entry?.ok))\n',
    )

    const { stdout } = await execFileAsync(
      process.execPath,
      [zcodeKeyringImportArg(keyringEntry), script],
      { cwd: root },
    )
    expect(stdout.trim()).toBe('from-app-dir')
  })
})
