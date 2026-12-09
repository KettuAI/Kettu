// ZCode Desktop 自带 CLI 探测、Electron runner 与 provider config 环境变量构造及端到端防拉窗测试。

import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ZCODE } from '../agents/zcode'
import { detectAgent, type DetectContext } from '../catalog'
import { isExecutableFile } from '../find-command'
import { CLI_FILES, ZCODE_CLI, findInstalledCli, type CliFiles } from '../installed-cli'
import { tempFolder } from '../testing/temp'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
} from './credentials'
import {
  resolveZCodeDesktopCli,
  zcodeBundledCliFromDesktopBinary,
  zcodeDesktopCliCandidates,
} from './desktop-cli'

/** 构造最小合法 Linux ELF64 二进制缓冲区用于模拟 ZCode Desktop 主程序。 */
function makeMinimalElf(): Buffer {
  const buf = Buffer.alloc(64, 0)
  buf[0] = 0x7f
  buf[1] = 0x45
  buf[2] = 0x4c
  buf[3] = 0x46
  buf[4] = 2
  buf[5] = 1
  buf[6] = 1
  return buf
}

/** 构造纯内存文件集，用于无磁盘依赖地测试跨平台路径解析逻辑。 */
function memoryFiles(
  entries: ReadonlySet<string>,
  symlinks: Readonly<Record<string, string>> = {},
): CliFiles {
  return {
    isFile: async (file) => entries.has(file),
    realpath: async (file) => symlinks[file] ?? file,
    readText: async () => '',
  }
}

describe('ZCode Desktop 自带 CLI 探测与环境变量构造', () => {
  it('为 Linux / macOS / Windows 生成标准 ZCode Desktop 自带 CLI 候选路径', () => {
    const linux = zcodeDesktopCliCandidates({ HOME: '/home/alice' }, 'linux')
    expect(linux).toContain('/opt/ZCode/resources/glm/zcode.cjs')
    expect(linux).toContain('/home/alice/.local/opt/ZCode/resources/glm/zcode.cjs')

    const darwin = zcodeDesktopCliCandidates({ HOME: '/Users/alice' }, 'darwin')
    expect(darwin).toEqual([
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      '/Users/alice/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    ])

    const win32 = zcodeDesktopCliCandidates(
      { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files' },
      'win32',
    )
    expect(win32).toContain(
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs',
    )
    expect(win32).toContain('C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs')
  })

  it('在 Linux 上解析 /opt/ZCode/resources/glm/zcode.cjs 为 Electron Node runner 并注入 provider config', async () => {
    const entry = '/opt/ZCode/resources/glm/zcode.cjs'
    const electronBin = '/opt/ZCode/zcode'
    const builtinConfig = '/opt/ZCode/resources/config/provider/zcode-builtin.json'
    const files = memoryFiles(new Set([entry, electronBin, builtinConfig]))

    const resolved = await resolveZCodeDesktopCli(entry, 'linux', files, '/usr/bin/node', {
      HOME: '/home/alice',
    })
    expect(resolved).toEqual({
      path: entry,
      runner: electronBin,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: '/home/alice/.zcode/v2/provider_config.json',
      },
    })

    // 若用户环境已显式配置内置或个人 provider config，不得覆盖用户配置；隔离目录按 ZCODE_DATA_BASE_DIR 推导。
    const respected = await resolveZCodeDesktopCli(entry, 'linux', files, '/usr/bin/node', {
      HOME: '/home/alice',
      ZCODE_DATA_BASE_DIR: '/data/zcode-work',
      [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: '/custom/builtin.json',
    })
    expect(respected).toEqual({
      path: entry,
      runner: electronBin,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: '/data/zcode-work/.zcode/v2/provider_config.json',
      },
    })
  })

  it('在 macOS 与 Windows 上正确定位 Electron Helper / ZCode.exe，缺失时回退至 Node.js', async () => {
    // macOS：优先使用 ZCode Helper.app 避免跳出 Dock 图标。
    const macEntry = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
    const macHelper =
      '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper'
    const macMain = '/Applications/ZCode.app/Contents/MacOS/ZCode'
    const macBuiltin =
      '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json'
    const macResolved = await resolveZCodeDesktopCli(
      macEntry,
      'darwin',
      memoryFiles(new Set([macEntry, macHelper, macMain, macBuiltin])),
      '/usr/local/bin/node',
      { HOME: '/Users/alice' },
    )
    expect(macResolved?.runner).toBe(macHelper)
    expect(macResolved?.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(macResolved?.env[ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]).toBe(macBuiltin)

    // Windows：直接路径 zcode.cjs（不经 .cmd shim）也能被 ZCODE_CLI.resolve 解析出 ZCode.exe runner。
    const winEntry = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs'
    const winBin = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\ZCode\\ZCode.exe'
    const winBuiltin =
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\ZCode\\resources\\config\\provider\\zcode-builtin.json'
    const winResolved = await ZCODE_CLI.resolve(
      winEntry,
      'win32',
      memoryFiles(new Set([winEntry, winBin, winBuiltin])),
      'C:\\Program Files\\nodejs\\node.exe',
      { USERPROFILE: 'C:\\Users\\Alice' },
    )
    expect(winResolved).toEqual({
      path: winEntry,
      runner: winBin,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: winBuiltin,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: 'C:\\Users\\Alice\\.zcode\\v2\\provider_config.json',
      },
    })

    // 缺少 Electron 主二进制时回退用户 Node.js 且不设置 ELECTRON_RUN_AS_NODE。
    const fallback = await resolveZCodeDesktopCli(
      '/opt/ZCode/resources/glm/zcode.cjs',
      'linux',
      memoryFiles(new Set(['/opt/ZCode/resources/glm/zcode.cjs'])),
      '/usr/bin/node',
      { HOME: '/home/alice' },
    )
    expect(fallback).toEqual({
      path: '/opt/ZCode/resources/glm/zcode.cjs',
      runner: '/usr/bin/node',
      env: {
        NODE_NO_WARNINGS: '1',
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: '/home/alice/.zcode/v2/provider_config.json',
      },
    })
  })

  it('端到端复现 #4760：Linux PATH 命中 ZCode Desktop GUI 时绝不拉窗，自动切换至 0644 自带 CLI', async () => {
    const root = await tempFolder('kettu-zcode-4760-')
    const home = path.join(root, 'home')
    const usrBin = path.join(root, 'usr', 'bin')
    const desktopDir = path.join(root, 'custom', 'ZCode')
    await mkdir(home, { recursive: true })
    await mkdir(usrBin, { recursive: true })
    await mkdir(path.join(desktopDir, 'resources', 'glm'), { recursive: true })
    await mkdir(path.join(desktopDir, 'resources', 'config', 'provider'), { recursive: true })

    // 构造真实布局：/custom/ZCode/zcode（Electron ELF + resources/app.asar），PATH 上 /usr/bin/zcode 软链指向它。
    const desktopBin = path.join(desktopDir, 'zcode')
    await writeFile(desktopBin, makeMinimalElf())
    await chmod(desktopBin, 0o755)
    await writeFile(path.join(desktopDir, 'resources', 'app.asar'), 'asar-payload')
    const usrBinZcode = path.join(usrBin, 'zcode')
    await symlink(desktopBin, usrBinZcode)

    // 自带 CLI 为 0644 非可执行普通文件（复现 Linux 桌面包真实权限）+ 内置 provider config。
    const bundledCli = path.join(desktopDir, 'resources', 'glm', 'zcode.cjs')
    const builtinConfig = path.join(
      desktopDir,
      'resources',
      'config',
      'provider',
      'zcode-builtin.json',
    )
    await writeFile(bundledCli, 'module.exports = {}', 'utf8')
    await chmod(bundledCli, 0o644)
    await writeFile(builtinConfig, '{"providers":[]}', 'utf8')

    const probe = vi.fn(async () => ({ version: '0.18.4' }))
    const ctx: DetectContext = {
      platform: 'linux',
      env: { PATH: usrBin, HOME: home },
      node: { nodePath: '/usr/bin/node', nodeVersion: '24.0.0', npmPath: null },
      nodeRuntime: { command: '/usr/bin/node', env: {} },
      adaptersDir: path.join(root, 'adapters'),
      binaryOverride: null,
      versions: null,
      isExecutable: (file) => isExecutableFile(file, 'linux'),
      cliFiles: CLI_FILES,
      probeCli: probe,
    }

    const detected = await detectAgent(ZCODE, ctx)

    // 1. 绝不对无参桌面 GUI（/usr/bin/zcode 或 /custom/ZCode/zcode）发起 --version 探测。
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(
      desktopBin,
      expect.objectContaining({
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: path.join(
          home,
          '.zcode',
          'v2',
          'provider_config.json',
        ),
      }),
      [bundledCli],
    )

    // 2. detectAgent 返回完整可用的 LaunchSpec（包含 runner、入口脚本参数、环境变量与 display）。
    expect(detected.state).toBe('available')
    if (detected.state === 'available') {
      expect(detected.cli).toEqual({
        path: bundledCli,
        version: '0.18.4',
        variable: null,
        problem: null,
      })
      expect(detected.spec?.command).toBe(desktopBin)
      expect(detected.spec?.args).toEqual([bundledCli])
      expect(detected.spec?.env).toMatchObject({
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: path.join(
          home,
          '.zcode',
          'v2',
          'provider_config.json',
        ),
      })
      expect(detected.spec?.display.command).toBe(desktopBin)
      expect(detected.spec?.display.args).toEqual([bundledCli])
    }
  })

  it('同时存在独立 ZCode CLI 与 ZCode Desktop GUI 时优先选用独立 CLI，且支持 shell wrapper 推导自带 CLI', async () => {
    const root = await tempFolder('kettu-zcode-priority-')
    const home = path.join(root, 'home')
    const usrBin = path.join(root, 'usr', 'bin')
    const localBin = path.join(home, '.local', 'bin')
    const desktopDir = path.join(root, 'opt', 'ZCode')
    await mkdir(usrBin, { recursive: true })
    await mkdir(localBin, { recursive: true })
    await mkdir(path.join(desktopDir, 'resources', 'glm'), { recursive: true })

    // 构造桌面 GUI 及 shell wrapper。
    const desktopBin = path.join(desktopDir, 'zcode')
    await writeFile(desktopBin, makeMinimalElf())
    await chmod(desktopBin, 0o755)
    await writeFile(path.join(desktopDir, 'resources', 'app.asar'), 'asar')
    const bundledCli = path.join(desktopDir, 'resources', 'glm', 'zcode.cjs')
    await writeFile(bundledCli, 'module.exports = {}', 'utf8')

    const wrapper = path.join(usrBin, 'zcode')
    await writeFile(wrapper, `#!/bin/sh\nexec "${desktopBin}" "$@"\n`, 'utf8')
    await chmod(wrapper, 0o755)

    // 先验证 shell wrapper 可推导到自带 CLI。
    expect(await zcodeBundledCliFromDesktopBinary(wrapper, 'linux', CLI_FILES)).toBe(bundledCli)

    // 在 ~/.local/bin/zcode 安装独立 CLI（未在 PATH 中，通过 installedAt 命中）。
    const standaloneCli = path.join(localBin, 'zcode')
    await writeFile(standaloneCli, makeMinimalElf())
    await chmod(standaloneCli, 0o755)

    const probe = vi.fn(async () => ({ version: '0.20.0' }))
    const found = await findInstalledCli(ZCODE_CLI, {
      platform: 'linux',
      env: { PATH: usrBin, HOME: home },
      isExecutable: (file) => isExecutableFile(file, 'linux'),
      files: CLI_FILES,
      probe,
    })

    // PATH 上的 GUI wrapper 被拦截跳过，优先选中独立 CLI（~/.local/bin/zcode），而非桌面自带 CLI。
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(standaloneCli, expect.any(Object))
    expect(found?.installed.path).toBe(standaloneCli)
    expect(found?.runner).toBeUndefined()
  })

  it('无自带 CLI 的 ZCode Desktop 清晰报 desktopApp 错误；ZCODE_EXECUTABLE 指向 zcode.cjs 自动补全 runner 与环境', async () => {
    const root = await tempFolder('kettu-zcode-edge-')
    const home = path.join(root, 'home')
    const usrBin = path.join(root, 'usr', 'bin')
    const desktopDir = path.join(root, 'ZCodeOnlyGui')
    await mkdir(home, { recursive: true })
    await mkdir(usrBin, { recursive: true })
    await mkdir(path.join(desktopDir, 'resources'), { recursive: true })

    const guiBin = path.join(desktopDir, 'zcode')
    await writeFile(guiBin, makeMinimalElf())
    await chmod(guiBin, 0o755)
    await writeFile(path.join(desktopDir, 'resources', 'app.asar'), 'asar')
    const usrBinZcode = path.join(usrBin, 'zcode')
    await symlink(guiBin, usrBinZcode)

    // 无 resources/glm/zcode.cjs 时，绝不探测 GUI 并清晰报错。
    const probeNever = vi.fn(async () => ({ version: '0.18.4' }))
    const blocked = await findInstalledCli(ZCODE_CLI, {
      platform: 'linux',
      env: { PATH: usrBin, HOME: home },
      isExecutable: (file) => isExecutableFile(file, 'linux'),
      files: CLI_FILES,
      probe: probeNever,
    })
    expect(probeNever).not.toHaveBeenCalled()
    expect(blocked?.installed.problem?.kind).toBe('failed')

    // 若随后补上 bundled CLI 且用户通过 ZCODE_EXECUTABLE 显式指定它，应自动用 Electron runner 探测。
    await mkdir(path.join(desktopDir, 'resources', 'glm'), { recursive: true })
    await mkdir(path.join(desktopDir, 'resources', 'config', 'provider'), { recursive: true })
    const bundledCli = path.join(desktopDir, 'resources', 'glm', 'zcode.cjs')
    const builtinConfig = path.join(
      desktopDir,
      'resources',
      'config',
      'provider',
      'zcode-builtin.json',
    )
    await writeFile(bundledCli, 'module.exports = {}', 'utf8')
    await writeFile(builtinConfig, '{}', 'utf8')

    const probeExplicit = vi.fn(async () => ({ version: '0.18.4' }))
    const explicit = await findInstalledCli(ZCODE_CLI, {
      platform: 'linux',
      env: { PATH: '', HOME: home, ZCODE_EXECUTABLE: bundledCli },
      isExecutable: (file) => isExecutableFile(file, 'linux'),
      files: CLI_FILES,
      probe: probeExplicit,
    })
    expect(probeExplicit).toHaveBeenCalledWith(
      guiBin,
      expect.objectContaining({
        ELECTRON_RUN_AS_NODE: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
      }),
      [bundledCli],
    )
    expect(explicit?.runner).toBe(guiBin)
    expect(explicit?.installed.version).toBe('0.18.4')
  })
})
