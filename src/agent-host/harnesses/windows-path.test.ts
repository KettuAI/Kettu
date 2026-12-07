// The PATH agents get on Windows once the environment is read again, as after an install: the
// user's and the system's, read from the registry where an installer leaves them.

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { findCommand } from '../find-command'
import {
  EnvironmentService,
  parseRegistryEnvironment,
  resolveShellEnvironment,
  type RegistryEnvironment,
  type ResolveOptions,
} from '../shell-env'
import {
  DEFAULT_WINDOWS_TOOLCHAIN_FS,
  discoverWindowsToolchainPaths,
  withWindowsToolchainPaths,
  type WindowsToolchainFs,
} from '../windows-toolchain-path'

const BASE = {
  Path: 'C:\\Windows\\system32;C:\\Program Files\\nodejs;C:\\Tools',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\me',
  LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
  APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
}

/** 构造基于内存的 Windows 虚拟文件系统，避免测试依赖宿主机实际目录。 */
function virtualFs(
  options: { dirs?: readonly string[]; files?: readonly string[] } = {},
): WindowsToolchainFs {
  const norm = (value: string): string => value.toLowerCase().replace(/[\\/]+$/, '')
  const dirs = new Set<string>()
  const files = new Set<string>()
  const children = new Map<string, Set<string>>()

  const addDir = (dir: string): void => {
    const key = norm(dir)
    if (!key) return
    dirs.add(key)
    const parent = path.win32.dirname(dir)
    const parentKey = norm(parent)
    const base = path.win32.basename(dir)
    if (parentKey && parentKey !== key && base) {
      let set = children.get(parentKey)
      if (!set) {
        set = new Set<string>()
        children.set(parentKey, set)
      }
      set.add(base)
      addDir(parent)
    }
  }

  for (const dir of options.dirs ?? []) addDir(dir)
  for (const file of options.files ?? []) {
    files.add(norm(file))
    addDir(path.win32.dirname(file))
  }

  return {
    isDir: async (dir) => dirs.has(norm(dir)),
    isFile: async (file) => files.has(norm(file)),
    readDir: async (dir) => [...(children.get(norm(dir)) ?? [])],
  }
}

const EMPTY_FS = virtualFs()

const REGISTRY: RegistryEnvironment = {
  system: [
    { name: 'Path', value: '%SystemRoot%\\system32;C:\\Program Files\\nodejs\\', expand: true },
  ],
  user: [
    {
      name: 'Path',
      value:
        '%USERPROFILE%\\.local\\bin;%PNPM_HOME%;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links;%NOPE%',
      expand: true,
    },
    { name: 'PNPM_HOME', value: 'C:\\Users\\me\\AppData\\Local\\pnpm', expand: false },
  ],
}

function reread(
  registry: RegistryEnvironment | Error,
  again = true,
  options: {
    baseEnv?: Record<string, string>
    toolchainFs?: WindowsToolchainFs
    readRegistryOnStart?: boolean
  } = {},
) {
  const asked: number[] = []
  const result = resolveShellEnvironment({
    platform: 'win32',
    nodeRuntime: { command: 'C:\\Kettu\\Kettu.exe', env: {} },
    baseEnv: { ...(options.baseEnv ?? BASE), ELECTRON_RUN_AS_NODE: '1' },
    again,
    ...(options.readRegistryOnStart ? { readRegistryOnStart: true } : {}),
    toolchainFs: options.toolchainFs ?? EMPTY_FS,
    readRegistry: async () => {
      asked.push(1)
      if (registry instanceof Error) throw registry
      return registry
    },
  })
  return { result, asked }
}

describe('reading the environment again on Windows', () => {
  it('takes the system PATH, then the user PATH, then what only the inherited one had', async () => {
    const { env } = await reread(REGISTRY).result
    expect(env.Path).toBe(
      [
        'C:\\Windows\\system32',
        'C:\\Program Files\\nodejs\\',
        'C:\\Users\\me\\.local\\bin',
        'C:\\Users\\me\\AppData\\Local\\pnpm',
        'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links',
        '%NOPE%',
        'C:\\Tools',
      ].join(';'),
    )
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH')).toEqual(['Path'])
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('keeps the inherited PATH when the registry names none', async () => {
    const { env } = await reread({ system: [], user: [] }).result
    expect(env.Path).toBe(BASE.Path)
  })

  it('keeps the inherited environment and says why when the registry cannot be read', async () => {
    const found = await reread(new Error('powershell.exe did not finish')).result
    expect(found.env.Path).toBe(BASE.Path)
    expect(found.warning).toMatchObject({
      key: 'environment.registryFailed',
      params: { error: 'powershell.exe did not finish' },
    })
  })

  it('reads nothing at start, when the inherited environment is current', async () => {
    const { result, asked } = reread(REGISTRY, false)
    expect((await result).env.Path).toBe(BASE.Path)
    expect(asked).toEqual([])
  })
})

describe('Windows 版本管理器与工具链 PATH 探测', () => {
  const MINIMAL_BASE = {
    Path: 'C:\\Windows\\system32',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\me',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
  }

  it('首次启动即可自动探测 APPDATA 下的 fnm default 别名并找到 node/npm 与全局 CLI', async () => {
    const fnmDefault = 'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default'
    const fs = virtualFs({
      files: [`${fnmDefault}\\node.exe`, `${fnmDefault}\\npm.cmd`, `${fnmDefault}\\codex.cmd`],
    })
    const { result, asked } = reread(REGISTRY, false, { baseEnv: MINIMAL_BASE, toolchainFs: fs })
    const { env } = await result
    expect(asked).toEqual([])
    expect(env.Path).toBe(`C:\\Windows\\system32;${fnmDefault}`)

    const lookup = { platform: 'win32' as const, env, isExecutable: fs.isFile }
    expect(await findCommand('node', lookup)).toBe(`${fnmDefault}\\node.exe`)
    expect(await findCommand('npm', lookup)).toBe(`${fnmDefault}\\npm.cmd`)
    expect(await findCommand('codex', lookup)).toBe(`${fnmDefault}\\codex.cmd`)
  })

  it('FNM_DIR（含引号）优先级高于 APPDATA 与 USERPROFILE 下的 fnm 目录', async () => {
    const customDefault = 'D:\\Dev\\fnm\\aliases\\default'
    const fs = virtualFs({
      files: [
        `${customDefault}\\node.exe`,
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe',
      ],
    })
    const found = await discoverWindowsToolchainPaths(
      { ...MINIMAL_BASE, FNM_DIR: '"D:\\Dev\\fnm"' },
      fs,
    )
    expect(found).toEqual([customDefault])
  })

  it('fnm 未设置 default 别名时自动回退至 node-versions 下最高可用语义化版本', async () => {
    const fs = virtualFs({
      dirs: [
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\not-a-version',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v24.0.0\\installation',
      ],
      files: [
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v18.20.4\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.14.0\\installation\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v20.19.0\\installation\\node.exe',
      ],
    })
    const found = await discoverWindowsToolchainPaths(MINIMAL_BASE, fs)
    expect(found).toEqual([
      'C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v22.14.0\\installation',
    ])
  })

  it('支持 fnm aliases\\default\\installation 与 lts-latest 布局', async () => {
    const fs = virtualFs({
      files: ['C:\\Users\\me\\AppData\\Local\\fnm\\aliases\\lts-latest\\installation\\node.exe'],
    })
    const found = await discoverWindowsToolchainPaths(MINIMAL_BASE, fs)
    expect(found).toEqual(['C:\\Users\\me\\AppData\\Local\\fnm\\aliases\\lts-latest\\installation'])
  })

  it('可同时探测 nvm-windows、Volta、mise、proto、Scoop、Chocolatey 与常见全局 CLI 目录', async () => {
    const fs = virtualFs({
      files: ['D:\\nvm4w\\nodejs\\node.exe'],
      dirs: [
        'C:\\Users\\me\\AppData\\Local\\Volta\\bin',
        'C:\\Users\\me\\AppData\\Local\\mise\\shims',
        'C:\\Users\\me\\.proto\\shims',
        'C:\\Users\\me\\.proto\\bin',
        'C:\\Users\\me\\scoop\\shims',
        'D:\\ProgramData\\chocolatey\\bin',
        'C:\\Users\\me\\AppData\\Roaming\\npm',
        'C:\\Users\\me\\AppData\\Local\\pnpm',
        'C:\\Users\\me\\AppData\\Local\\Yarn\\bin',
        'C:\\Users\\me\\.bun\\bin',
        'C:\\Users\\me\\.cargo\\bin',
        'C:\\Users\\me\\go\\bin',
        'C:\\Users\\me\\.local\\bin',
        'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links',
      ],
    })
    const found = await discoverWindowsToolchainPaths({ ...MINIMAL_BASE, SystemDrive: 'D:' }, fs)
    expect(found).toEqual([
      'D:\\nvm4w\\nodejs',
      'C:\\Users\\me\\AppData\\Local\\Volta\\bin',
      'C:\\Users\\me\\AppData\\Local\\mise\\shims',
      'C:\\Users\\me\\.proto\\shims',
      'C:\\Users\\me\\.proto\\bin',
      'C:\\Users\\me\\scoop\\shims',
      'D:\\ProgramData\\chocolatey\\bin',
      'C:\\Users\\me\\AppData\\Roaming\\npm',
      'C:\\Users\\me\\AppData\\Local\\pnpm',
      'C:\\Users\\me\\AppData\\Local\\Yarn\\bin',
      'C:\\Users\\me\\.bun\\bin',
      'C:\\Users\\me\\.cargo\\bin',
      'C:\\Users\\me\\go\\bin',
      'C:\\Users\\me\\.local\\bin',
      'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links',
    ])
  })

  it('未设置 NVM_HOME 与 NVM_SYMLINK 时，老版 nvm-windows 可回退至 APPDATA\\nvm 最新版本', async () => {
    const fs = virtualFs({
      files: [
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v18.20.0\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.15.0\\node.exe',
      ],
    })
    const found = await discoverWindowsToolchainPaths(MINIMAL_BASE, fs)
    expect(found).toEqual(['C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.15.0'])
  })

  it('ChocolateyInstall、CARGO_HOME 与 GOPATH 自定义目录优先于默认目录', async () => {
    const fs = virtualFs({
      dirs: ['E:\\choco\\bin', 'C:\\ProgramData\\chocolatey\\bin', 'E:\\cargo\\bin', 'E:\\go\\bin'],
    })
    const found = await discoverWindowsToolchainPaths(
      {
        ...MINIMAL_BASE,
        ChocolateyInstall: 'E:\\choco',
        CARGO_HOME: 'E:\\cargo',
        GOPATH: 'E:\\go',
      },
      fs,
    )
    expect(found).toEqual(['E:\\choco\\bin', 'E:\\cargo\\bin', 'E:\\go\\bin'])
  })

  it('全新安装首次启动（readRegistryOnStart）自动读一次注册表 PATH 与工具链变量', async () => {
    const fnmDefault = 'E:\\fnm\\aliases\\default'
    const registry: RegistryEnvironment = {
      system: [{ name: 'Path', value: '%SystemRoot%\\system32;C:\\CustomCli\\bin', expand: true }],
      user: [{ name: 'FNM_DIR', value: 'E:\\fnm', expand: false }],
    }
    const fs = virtualFs({ files: [`${fnmDefault}\\node.exe`] })
    const { result, asked } = reread(registry, false, {
      baseEnv: MINIMAL_BASE,
      toolchainFs: fs,
      readRegistryOnStart: true,
    })
    const { env } = await result
    expect(asked).toEqual([1])
    expect(env.Path).toBe(`C:\\Windows\\system32;C:\\CustomCli\\bin;${fnmDefault}`)

    const calls: ResolveOptions[] = []
    const service = new EnvironmentService({
      platform: 'win32',
      nodeRuntime: { command: 'C:\\Kettu\\Kettu.exe', env: {} },
      baseEnv: MINIMAL_BASE,
      readRegistryOnStart: true,
      resolve: async (opts) => {
        calls.push(opts)
        return { env: MINIMAL_BASE, source: 'inherited', shell: null, durationMs: 0, warning: null }
      },
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    await service.ready()
    await service.reload()
    expect(calls[0]?.readRegistryOnStart).toBe(true)
    expect(calls[0]?.again).toBeUndefined()
    expect(calls[1]?.again).toBe(true)
    expect(calls[1]?.readRegistryOnStart).toBeUndefined()
  })

  it('nvm-windows 未激活符号链接时可回退至 NVM_HOME 下最新版本', async () => {
    const fs = virtualFs({
      files: ['C:\\nvm\\v20.18.0\\node.exe', 'C:\\nvm\\v22.11.0\\node.exe'],
    })
    const found = await discoverWindowsToolchainPaths({ ...MINIMAL_BASE, NVM_HOME: 'C:\\nvm' }, fs)
    expect(found).toEqual(['C:\\nvm\\v22.11.0'])
  })

  it('追加路径时按大小写不敏感去重、忽略相对路径，且不覆盖原有 PATH 优先级', async () => {
    const fnmDefault = 'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default'
    const voltaBin = 'C:\\Users\\me\\AppData\\Local\\Volta\\bin'
    const fs = virtualFs({
      files: [`${fnmDefault}\\node.exe`],
      dirs: [voltaBin],
    })
    const withoutPath = {
      SystemRoot: MINIMAL_BASE.SystemRoot,
      USERPROFILE: MINIMAL_BASE.USERPROFILE,
      LOCALAPPDATA: MINIMAL_BASE.LOCALAPPDATA,
      APPDATA: MINIMAL_BASE.APPDATA,
    }
    const env = await withWindowsToolchainPaths(
      {
        ...withoutPath,
        PATH: `C:\\Custom\\node;${fnmDefault.toLowerCase()}\\`,
        FNM_DIR: 'relative\\fnm',
      },
      fs,
    )
    expect(env.PATH).toBe(`C:\\Custom\\node;${fnmDefault.toLowerCase()}\\;${voltaBin}`)
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH')).toEqual(['PATH'])

    const created = await withWindowsToolchainPaths(withoutPath, fs)
    expect(created.Path).toBe(`${fnmDefault};${voltaBin}`)
  })

  it('注册表刷新时可感知新写入的 FNM_DIR，且注册表读取失败仍保留探测到的工具链路径', async () => {
    const fnmDefault = 'E:\\fnm\\aliases\\default'
    const registryWithFnm: RegistryEnvironment = {
      system: [{ name: 'Path', value: '%SystemRoot%\\system32', expand: true }],
      user: [{ name: 'FNM_DIR', value: 'E:\\fnm', expand: false }],
    }
    const fs = virtualFs({
      files: [
        `${fnmDefault}\\node.exe`,
        'C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe',
      ],
    })
    const refreshed = await reread(registryWithFnm, true, {
      baseEnv: MINIMAL_BASE,
      toolchainFs: fs,
    }).result
    expect(refreshed.env.Path).toBe(`C:\\Windows\\system32;${fnmDefault}`)

    const failed = await reread(new Error('powershell failed'), true, {
      baseEnv: MINIMAL_BASE,
      toolchainFs: fs,
    }).result
    expect(failed.env.Path).toBe(
      'C:\\Windows\\system32;C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default',
    )
  })

  it('默认文件系统探测器可正确区分目录、文件与不存在的路径', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-win-toolchain-'))
    try {
      const sub = path.join(dir, 'v22.14.0')
      const file = path.join(sub, 'node.exe')
      await mkdir(sub)
      await writeFile(file, '')
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.isDir(sub)).toBe(true)
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.isDir(file)).toBe(false)
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.isFile(file)).toBe(true)
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.isFile(sub)).toBe(false)
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.readDir(dir)).toEqual(['v22.14.0'])
      expect(await DEFAULT_WINDOWS_TOOLCHAIN_FS.readDir(path.join(dir, 'missing'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('what the registry script prints', () => {
  const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')

  it('decodes each value, a non-ASCII one and an empty one included', () => {
    const text = [
      `system e ${b64('Path')} ${b64('%SystemRoot%\\system32')}`,
      `user s ${b64('Path')} ${b64('C:\\Users\\张三\\.local\\bin')}`,
      `user s ${b64('EMPTY')} `,
      'WARNING: something PowerShell said',
      '',
    ].join('\r\n')
    expect(parseRegistryEnvironment(text)).toEqual({
      system: [{ name: 'Path', value: '%SystemRoot%\\system32', expand: true }],
      user: [
        { name: 'Path', value: 'C:\\Users\\张三\\.local\\bin', expand: false },
        { name: 'EMPTY', value: '', expand: false },
      ],
    })
  })
})
