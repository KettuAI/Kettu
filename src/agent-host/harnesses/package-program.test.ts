// Which copy of an npm package harness runs: the program picked in Settings, the user's own install
// of its command when Kettu runs that version, and only then the copy Kettu installs.

import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { InstalledAdapter } from '../adapter-install'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CLINE } from '../agents/cline'
import { CODEBUDDY } from '../agents/codebuddy'
import { DEEPAGENTS } from '../agents/deepagents'
import { DEEPSEEK } from '../agents/deepseek'
import { KIMI } from '../agents/kimi'
import { OPENCODE } from '../agents/opencode'
import { detectAgent, type AgentDefinition, type DetectContext } from '../catalog'
import type { Env } from '../find-command'
import type { HarnessRule } from '../harness-manifest'
import type { VersionChoice } from '../harness-versions'
import type { CliFiles } from '../installed-cli'
import type { NodeProbe } from '../shell-env'

const KETTU = '/home/me/.kettu/harnesses'
const NODE: NodeProbe = {
  nodePath: '/usr/bin/node',
  nodeVersion: '24.11.0',
  npmPath: '/usr/bin/npm',
}
const NO_NODE: NodeProbe = { nodePath: null, nodeVersion: null, npmPath: null }

function kettuCopy(def: AgentDefinition, version: string): InstalledAdapter {
  const launch = def.launch as { package: string }
  const dir = `${KETTU}/${def.id}/${version}`
  return { version, dir, entry: `${dir}/node_modules/${launch.package}/bin.js`, installedAt: 1 }
}

const rule = (broken: string[]): HarnessRule => ({ kettu: '*', broken, sha256: {} })

interface Options {
  /** Each program on the machine and the version it answers, or why it cannot say. */
  programs?: Record<string, string | { error: string }>
  installs?: InstalledAdapter[]
  node?: NodeProbe
  chosen?: string
  manifest?: HarnessRule
  platform?: Platform
  env?: Env
  files?: Partial<CliFiles>
  versions?: VersionChoice
  sessionRouterPath?: string | null
}

/** A detection context over `programs`; `asked` notes every `--version` run, as its words. */
function context(
  def: AgentDefinition,
  options: Options = {},
): DetectContext & { asked: string[][] } {
  const programs = options.programs ?? {}
  const asked: string[][] = []
  const files: CliFiles = {
    isFile: async (file) => file in programs,
    realpath: async (file) => file,
    readText: async () => '',
    ...options.files,
  }
  return {
    asked,
    platform: options.platform ?? 'linux',
    env: options.env ?? { PATH: '/usr/local/bin:/usr/bin', HOME: '/home/me' },
    nodeRuntime: { command: '/kettu/electron', env: {} },
    binaryOverride: options.chosen ?? null,
    node: options.node ?? NODE,
    adaptersDir: KETTU,
    versions: options.versions ?? { wanted: '0.2.2-rc.2', floor: true },
    manifestRule: options.manifest ?? null,
    ...(options.sessionRouterPath !== undefined
      ? { sessionRouterPath: options.sessionRouterPath }
      : {}),
    isExecutable: async (file) => file in programs,
    installed: async (agentId) =>
      agentId === def.id ? (options.installs ?? []) : Promise.resolve([]),
    probeCli: async (program, _env, words = []) => {
      asked.push([program, ...words])
      const answer = programs[words.at(-1) ?? program]
      if (answer === undefined) return { error: `${program} was not found.` }
      return typeof answer === 'string' ? { version: answer } : answer
    },
    cliFiles: files,
  }
}

describe('a package harness whose own program is on PATH', () => {
  it('runs the user dsh, which needs no Node.js', async () => {
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, { programs: { '/usr/local/bin/dsh': '0.2.2-rc.3' }, node: NO_NODE }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/usr/local/bin/dsh', args: [], shell: false },
      adapter: null,
      cli: { path: '/usr/local/bin/dsh', version: '0.2.2-rc.3', problem: null },
    })
    expect(found).not.toHaveProperty('unused')
  })

  it('runs an ACP harness program with its launch words, at any version', async () => {
    const found = await detectAgent(
      KIMI,
      context(KIMI, { programs: { '/usr/local/bin/kimi': '9.0.0' }, node: NO_NODE }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/usr/local/bin/kimi', args: ['acp'] },
      cli: { version: '9.0.0' },
    })
  })

  it('looks where the vendor installer puts it when PATH has none', async () => {
    const found = await detectAgent(
      KIMI,
      context(KIMI, { programs: { '/home/me/.kimi-code/bin/kimi': '2.7.2' }, node: NO_NODE }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/home/me/.kimi-code/bin/kimi', args: ['acp'] },
    })
  })
})

describe('a user program Kettu does not run', () => {
  it('runs the copy Kettu installed when the version is outside the range, and says why', async () => {
    const copy = kettuCopy(DEEPSEEK, '0.2.2-rc.2')
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, { programs: { '/usr/local/bin/dsh': '0.3.0' }, installs: [copy] }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/usr/bin/node', args: [copy.entry], version: '0.2.2-rc.2' },
      unused: {
        installed: { path: '/usr/local/bin/dsh', version: '0.3.0' },
        why: { kind: 'range', range: '~0.2.2-rc.2' },
      },
    })
    expect(found).not.toHaveProperty('cli')
  })

  it('offers to install Kettu copy when the manifest says the user version does not work', async () => {
    const found = await detectAgent(
      KIMI,
      context(KIMI, {
        programs: { '/usr/local/bin/kimi': '2.7.2' },
        manifest: rule(['2.7.2']),
        versions: { wanted: '2.7.1' },
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: null,
      adapter: { installed: false },
      unused: { installed: { version: '2.7.2' }, why: { kind: 'manifest' } },
    })
  })

  it('still needs Node.js for Kettu copy, and says why the user program is not used', async () => {
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, { programs: { '/usr/local/bin/dsh': '0.1.9' }, node: NO_NODE }),
    )
    expect(found).toMatchObject({
      state: 'node-missing',
      unused: { why: { kind: 'range', range: '~0.2.2-rc.2' } },
    })
  })

  it('does not run one that cannot say its version', async () => {
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        programs: { '/usr/local/bin/dsh': { error: 'dsh exited with code 1' } },
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: null,
      unused: { installed: { path: '/usr/local/bin/dsh' }, why: { kind: 'unusable' } },
    })
  })
})

describe('without a program of the user', () => {
  it('runs Kettu copy, as before', async () => {
    const copy = kettuCopy(DEEPSEEK, '0.2.2-rc.2')
    const found = await detectAgent(DEEPSEEK, context(DEEPSEEK, { installs: [copy] }))
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: '/usr/bin/node', args: [copy.entry] },
    })
    expect(found).not.toHaveProperty('cli')
    expect(found).not.toHaveProperty('unused')
  })

  it('needs Node.js for Kettu copy, as before', async () => {
    const found = await detectAgent(DEEPSEEK, context(DEEPSEEK, { node: NO_NODE }))
    expect(found).toMatchObject({ state: 'node-missing' })
  })

  it('never looks on PATH for an ACP adapter package', async () => {
    const copy = kettuCopy(DEEPAGENTS, '0.1.7')
    const found = await detectAgent(
      DEEPAGENTS,
      context(DEEPAGENTS, {
        programs: { '/usr/local/bin/deepagents-acp': '0.1.44' },
        installs: [copy],
        versions: { wanted: '0.1.7' },
      }),
    )
    expect(found).toMatchObject({ spec: { args: [copy.entry] } })
    expect(found).not.toHaveProperty('cli')
  })

  it('starts Cline with its own updater off, as Kettu keeps its version', async () => {
    const copy = kettuCopy(CLINE, '3.0.74')
    const found = await detectAgent(
      CLINE,
      context(CLINE, { installs: [copy], versions: { wanted: '3.0.74' } }),
    )
    // The SDK's process starts from the same launch, and a terminal sign-in from its display.
    expect(found).toMatchObject({
      state: 'available',
      spec: {
        command: '/usr/bin/node',
        args: [copy.entry, '--acp'],
        env: { CLINE_NO_AUTO_UPDATE: '1' },
        display: { env: { CLINE_NO_AUTO_UPDATE: '1' } },
      },
    })
  })
})

describe('a program picked in Settings', () => {
  it('runs in place of the one on PATH, whatever its version', async () => {
    const chosen = '/opt/dsh/bin/dsh'
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        programs: { [chosen]: '0.9.0', '/usr/local/bin/dsh': '0.2.2-rc.3' },
        chosen,
        node: NO_NODE,
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: chosen, args: [] },
      adapter: null,
      cli: { path: chosen, version: '0.9.0' },
    })
  })

  it('runs a wrapper the user picked on Windows through the shell', async () => {
    const chosen = 'E:\\Softw\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd'
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        programs: { [chosen]: '0.2.2-rc.3' },
        chosen,
        platform: 'win32',
        env: { Path: 'C:\\Windows' },
      }),
    )
    expect(found).toMatchObject({ spec: { command: chosen, shell: true }, cli: { path: chosen } })
  })

  it('runs an adapter package that Kettu never looks for on PATH', async () => {
    const chosen = '/opt/deepagents/bin/deepagents-acp'
    const found = await detectAgent(
      DEEPAGENTS,
      context(DEEPAGENTS, { programs: { [chosen]: '0.1.44' }, chosen, node: NO_NODE }),
    )
    expect(found).toMatchObject({ state: 'available', spec: { command: chosen, args: [] } })
  })

  it('says when the picked program is gone', async () => {
    const found = await detectAgent(DEEPSEEK, context(DEEPSEEK, { chosen: '/opt/gone/dsh' }))
    expect(found).toMatchObject({ state: 'not-installed' })
  })

  it('is the CLI Claude Code runs', async () => {
    const chosen = '/opt/claude/claude'
    const found = await detectAgent(
      CLAUDE_CODE,
      context(CLAUDE_CODE, {
        programs: { [chosen]: '2.1.400' },
        chosen,
        versions: { wanted: '0.3.400', floor: true },
      }),
    )
    expect(found).toMatchObject({ state: 'available', cli: { path: chosen, version: '2.1.400' } })
  })
})

describe('the user program on Windows', () => {
  const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm'
  const shim = path.win32.join(npm, 'dsh.cmd')
  const script = path.win32.join(npm, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const SHIM = [
    '@ECHO off',
    'SET dp0=%~dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    ')',
    `"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*`,
  ].join('\r\n')
  const windows: Options = {
    platform: 'win32',
    env: { Path: npm, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    node: { nodePath: 'C:\\node\\node.exe', nodeVersion: '24.11.0', npmPath: 'C:\\node\\npm.cmd' },
  }

  it('runs the script an npm shim starts on the user Node.js', async () => {
    const ctx = context(DEEPSEEK, {
      ...windows,
      programs: { [shim]: '0.2.2-rc.3', [script]: '0.2.2-rc.3' },
      files: { readText: async (file) => (file === shim ? SHIM : '') },
    })
    const found = await detectAgent(DEEPSEEK, ctx)
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: 'C:\\node\\node.exe', args: [script], shell: false },
      cli: { path: script, version: '0.2.2-rc.3' },
    })
    expect(ctx.asked).toContainEqual(['C:\\node\\node.exe', script])
  })

  it('does not run another wrapper on PATH, which can be picked in Settings instead', async () => {
    const wrapper = 'E:\\Softw\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd'
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        ...windows,
        env: { Path: path.win32.dirname(wrapper) },
        programs: { [wrapper]: '0.2.2-rc.3' },
        files: {
          readText: async () =>
            '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"E:\\Softw\\dsh\\app.exe" %*\r\n',
        },
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: null,
      unused: { installed: { path: wrapper }, why: { kind: 'unusable' } },
    })
  })

  it('可展开 Yarn Classic 双层绝对路径 .cmd shim 并在用户 Node.js 上运行', async () => {
    const yarnBin = 'C:\\Users\\me\\AppData\\Local\\Yarn\\bin'
    const outerShim = path.win32.join(yarnBin, 'dsh.cmd')
    const innerDir = 'C:\\Users\\me\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\.bin'
    const innerShim = path.win32.join(innerDir, 'dsh.cmd')
    const yarnScript =
      'C:\\Users\\me\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
    const texts: Record<string, string> = {
      [outerShim]: `@"${innerShim}" %*\r\n`,
      [innerShim]: `@"%_prog%" "%dp0%\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n`,
    }
    const found = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        ...windows,
        env: { Path: yarnBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        programs: {
          [outerShim]: '0.2.2-rc.3',
          [innerShim]: '0.2.2-rc.3',
          [yarnScript]: '0.2.2-rc.3',
        },
        files: { readText: async (file) => texts[file] ?? '' },
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: { command: 'C:\\node\\node.exe', args: [yarnScript], shell: false },
      cli: { path: yarnScript, version: '0.2.2-rc.3' },
    })
  })

  it('可解析 Scoop 绝对路径 .cmd shim 指向的 exe（如 Claude Code）并拦截循环 shim', async () => {
    const scoopShims = 'C:\\Users\\me\\scoop\\shims'
    const claudeShim = path.win32.join(scoopShims, 'claude.cmd')
    const claudeExe = 'C:\\Users\\me\\scoop\\apps\\claude\\current\\claude.exe'
    const scoopText = `@rem ${claudeExe}\r\n@"${claudeExe}" %*\r\n`
    const foundClaude = await detectAgent(
      CLAUDE_CODE,
      context(CLAUDE_CODE, {
        ...windows,
        env: { Path: scoopShims, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        versions: { wanted: '0.3.400', floor: true },
        programs: { [claudeShim]: '2.1.400', [claudeExe]: '2.1.400' },
        files: { readText: async (file) => (file === claudeShim ? scoopText : '') },
      }),
    )
    expect(foundClaude).toMatchObject({
      state: 'available',
      cli: { path: claudeExe, version: '2.1.400', problem: null },
    })

    const loopA = path.win32.join(scoopShims, 'dsh.cmd')
    const loopB = path.win32.join(scoopShims, 'dsh-next.cmd')
    const loopTexts: Record<string, string> = {
      [loopA]: `@"${loopB}" %*\r\n`,
      [loopB]: `@"${loopA}" %*\r\n`,
    }
    const foundLoop = await detectAgent(
      DEEPSEEK,
      context(DEEPSEEK, {
        ...windows,
        env: { Path: scoopShims, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        programs: { [loopA]: '0.2.2-rc.3', [loopB]: '0.2.2-rc.3' },
        files: { readText: async (file) => loopTexts[file] ?? '' },
      }),
    )
    expect(foundLoop).toMatchObject({
      state: 'available',
      spec: null,
      unused: { installed: { path: loopA }, why: { kind: 'unusable' } },
    })
  })

  it('Windows 上 OpenCode 与 packageCli（Kimi）在未加入 PATH 时可命中 USERPROFILE 默认安装目录', async () => {
    const opencodeExe = 'C:\\Users\\me\\.opencode\\bin\\opencode.exe'
    const foundOpenCode = await detectAgent(
      OPENCODE,
      context(OPENCODE, {
        ...windows,
        env: { Path: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\me' },
        programs: { [opencodeExe]: '2.3.5' },
      }),
    )
    expect(foundOpenCode).toMatchObject({
      state: 'available',
      spec: { command: opencodeExe, args: ['acp'] },
      cli: { path: opencodeExe, version: '2.3.5', problem: null },
    })

    const kimiExe = 'C:\\Users\\me\\.kimi-code\\bin\\kimi.exe'
    const foundKimi = await detectAgent(
      KIMI,
      context(KIMI, {
        ...windows,
        env: { Path: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\me' },
        programs: { [kimiExe]: '2.7.2' },
        node: NO_NODE,
      }),
    )
    expect(foundKimi).toMatchObject({
      state: 'available',
      spec: { command: kimiExe, args: ['acp'] },
      cli: { path: kimiExe, version: '2.7.2', problem: null },
    })
  })
})

describe('a per-session package harness (CodeBuddy Code)', () => {
  it('routes the user PATH binary through the session router without --folder-per-session', async () => {
    const found = await detectAgent(
      CODEBUDDY,
      context(CODEBUDDY, {
        programs: { '/usr/local/bin/codebuddy': '2.188.0' },
        node: NO_NODE,
        sessionRouterPath: '/kettu/router.js',
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: {
        command: '/kettu/electron',
        args: ['/kettu/router.js', '/usr/local/bin/codebuddy', '--acp'],
        shell: false,
        display: { command: '/usr/local/bin/codebuddy', args: ['--acp'] },
        program: '/usr/local/bin/codebuddy',
      },
      adapter: null,
      cli: { path: '/usr/local/bin/codebuddy', version: '2.188.0', problem: null },
    })
    expect(found.state === 'available' && found.spec?.args).not.toContain('--folder-per-session')
  })

  it('routes a chosen binary in Settings through the session router', async () => {
    const chosen = '/opt/codebuddy/bin/codebuddy'
    const found = await detectAgent(
      CODEBUDDY,
      context(CODEBUDDY, {
        programs: { [chosen]: '2.188.0' },
        chosen,
        node: NO_NODE,
        sessionRouterPath: '/kettu/router.js',
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: {
        command: '/kettu/electron',
        args: ['/kettu/router.js', chosen, '--acp'],
        shell: false,
        display: { command: chosen, args: ['--acp'] },
        program: chosen,
      },
      cli: { path: chosen, version: '2.188.0' },
    })
  })

  it('routes a Windows npm-shimmed codebuddy through the session router using node.exe', async () => {
    const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm'
    const shim = path.win32.join(npm, 'codebuddy.cmd')
    const script = path.win32.join(
      npm,
      'node_modules',
      '@tencent-ai',
      'codebuddy-code',
      'bin',
      'codebuddy',
    )
    const shimText = [
      '@ECHO off',
      'SET dp0=%~dp0',
      `"%_prog%" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*`,
    ].join('\r\n')
    const found = await detectAgent(
      CODEBUDDY,
      context(CODEBUDDY, {
        platform: 'win32',
        env: { Path: npm, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        node: {
          nodePath: 'C:\\node\\node.exe',
          nodeVersion: '24.11.0',
          npmPath: 'C:\\node\\npm.cmd',
        },
        programs: { [shim]: '2.188.0', [script]: '2.188.0' },
        files: { readText: async (file) => (file === shim ? shimText : '') },
        sessionRouterPath: 'C:\\kettu\\router.js',
      }),
    )
    expect(found).toMatchObject({
      state: 'available',
      spec: {
        command: '/kettu/electron',
        args: ['C:\\kettu\\router.js', 'C:\\node\\node.exe', script, '--acp'],
        shell: false,
        display: { command: 'C:\\node\\node.exe', args: [script, '--acp'] },
        program: script,
      },
    })
  })

  it('refuses to run without a session router path', async () => {
    const found = await detectAgent(
      CODEBUDDY,
      context(CODEBUDDY, {
        programs: { '/usr/local/bin/codebuddy': '2.188.0' },
        node: NO_NODE,
        sessionRouterPath: null,
      }),
    )
    expect(found).toMatchObject({
      state: 'not-installed',
      reason: { kind: 'cannot-run' },
      cli: { path: '/usr/local/bin/codebuddy', version: '2.188.0' },
    })
  })
})
