import { describe, expect, it } from 'vitest'
import { fetchProgramLatest } from './agent-updates'
import { ANTIGRAVITY } from './agents/antigravity'
import { AUTOHAND } from './agents/autohand'
import { CLAUDE_CODE, claudeReleaseUrl, claudeUpdateChannel } from './agents/claude-code'
import { CODEX, parseCodexReleaseVersion } from './agents/codex'
import { DOUBAO } from './agents/doubao'
import { GEMINI } from './agents/gemini'
import { GITLAB_DUO } from './agents/gitlab-duo'
import { GROK } from './agents/grok'
import { KILO } from './agents/kilo'
import { MINIMAX } from './agents/minimax'
import { MUSE } from './agents/muse'
import { OPENCODE } from './agents/opencode'
import { PI } from './agents/pi'
import { detectAgent, hasBuild } from './catalog'
import {
  brewCaskOf,
  decodePnpmNativeShimTarget,
  globalInstallOf,
  installMethodOf,
  otherManagerOf,
  installPlans,
  isAppManagedBinaryPath,
  packageGlobalInstallOf,
  pnpmNativeShimSidecars,
  printedFailure,
  routeFolder,
  selfUpdatePlan,
  shellShimTarget,
  uninstallPlan,
  updatePlan,
  type BinaryInstalls,
  type PlanContext,
} from './binary-install'
import { BUNDLED, targetRelease } from './harness-versions'
import { installOffer } from './install-offer'
import { followsRegistry, registryRelease } from './registry'

function planContext(
  overrides: Partial<PlanContext> & { executables?: readonly string[] } = {},
): PlanContext {
  const { executables = [], platform = 'win32', ...rest } = overrides
  const allowed = new Set(
    executables.map((file) => (platform === 'win32' ? file.toLowerCase() : file)),
  )
  return {
    platform,
    env:
      platform === 'win32'
        ? {
            PATH: 'C:\\Program Files\\PowerShell\\7;C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps',
            PATHEXT: '.COM;.EXE;.BAT;.CMD',
            SystemRoot: 'C:\\Windows',
          }
        : { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    npm: platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/opt/homebrew/bin/npm',
    root:
      platform === 'win32'
        ? 'C:\\Users\\alice\\.kettu\\harnesses'
        : '/Users/alice/.kettu/harnesses',
    agentId: 'claude-code',
    isExecutable: async (file) => allowed.has(platform === 'win32' ? file.toLowerCase() : file),
    ...rest,
  }
}

describe('installPlans for CLAUDE_CODE', () => {
  it('omits broken npm and offers scriptWin and winget on Windows', async () => {
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const winget = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe'

    const plans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({ platform: 'win32', executables: [pwsh, winget] }),
    )

    expect(plans.map((plan) => plan.id)).toEqual(['script', 'winget'])

    const [script, wingetPlan] = plans
    expect(script).toMatchObject({
      id: 'script',
      label: 'irm https://claude.ai/install.ps1 | iex',
      command: 'irm https://claude.ai/install.ps1 | iex',
      available: true,
      tool: pwsh,
    })
    expect(script?.run?.program).toBe(pwsh)
    expect(script?.run?.args.at(-1)).toContain('https://claude.ai/install.ps1')

    expect(wingetPlan).toEqual({
      id: 'winget',
      label: 'winget install --id Anthropic.ClaudeCode -e',
      command: 'winget install --id Anthropic.ClaudeCode -e',
      available: true,
      run: {
        program: winget,
        args: ['install', '--id', 'Anthropic.ClaudeCode', '-e', '--disable-interactivity'],
      },
      tool: winget,
    })
  })

  it('marks Windows scriptWin and winget plans unavailable when tools are missing', async () => {
    const plans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({ platform: 'win32', executables: [] }),
    )

    expect(plans.map((plan) => plan.id)).toEqual(['script', 'winget'])
    expect(plans[0]).toMatchObject({
      id: 'script',
      command: 'irm https://claude.ai/install.ps1 | iex',
      available: false,
      run: null,
      tool: null,
    })
    expect(plans[1]).toMatchObject({
      id: 'winget',
      command: 'winget install --id Anthropic.ClaudeCode -e',
      available: false,
      run: null,
      tool: null,
    })
  })

  it('keeps script, brew and npm on macOS, and script and npm on Linux', async () => {
    const macPlans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'darwin',
        executables: ['/opt/homebrew/bin/brew', '/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(macPlans.map((plan) => plan.id)).toEqual(['script', 'brew', 'npm'])
    expect(macPlans[0]?.command).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(macPlans[1]?.command).toBe('brew install --cask claude-code')
    expect(macPlans[2]?.command).toBe('npm install -g @anthropic-ai/claude-code')

    const linuxPlans = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'linux',
        executables: ['/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(linuxPlans.map((plan) => plan.id)).toEqual(['script', 'npm'])
    expect(linuxPlans[0]?.command).toBe('curl -fsSL https://claude.ai/install.sh | bash')
    expect(linuxPlans[1]?.command).toBe('npm install -g @anthropic-ai/claude-code')
  })

  it('still offers npm on Windows for harnesses without npmUnsupportedOnWindows', async () => {
    const installs: BinaryInstalls = { npm: '@openai/codex' }
    const plans = await installPlans(installs, planContext({ platform: 'win32' }))

    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({
      id: 'npm',
      command: "npm install -g '@openai/codex'",
      available: true,
    })
  })
})

describe('CLAUDE_CODE install metadata, routeFolder and updatePlan on Windows', () => {
  it('resolves script routeFolder to USERPROFILE\\.local\\bin on Windows', async () => {
    const [script] = await installPlans(
      CLAUDE_CODE.installs!,
      planContext({
        platform: 'win32',
        executables: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
      }),
    )

    expect(
      routeFolder(script!, CLAUDE_CODE.installs!, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
        npmPrefix: null,
      }),
    ).toBe('C:\\Users\\alice\\.local\\bin')
  })

  it('updates an npm install on Windows once it brings claude.exe (#10734)', async () => {
    const npmPrefix = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
    const program = `${npmPrefix}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`
    const ctx = { ...planContext({ platform: 'win32' }), program, npmPrefix }

    const plan = await updatePlan(CLAUDE_CODE.installs!, 'npm', ctx)
    expect(plan?.command).toBe(
      `npm install -g --prefix ${npmPrefix} '@anthropic-ai/claude-code@latest'`,
    )
    expect(plan?.run?.program).toBe(ctx.npm)
    expect(plan?.run?.args.slice(0, 5)).toEqual([
      'install',
      '-g',
      '--prefix',
      npmPrefix,
      '@anthropic-ai/claude-code@latest',
    ])
    // Other package managers may skip the script that puts claude.exe in place.
    for (const manager of ['pnpm', 'bun', 'yarn'] as const) {
      expect(await updatePlan(CLAUDE_CODE.installs!, manager, ctx)).toBeNull()
    }
  })

  it('still detects legacy npm installs while suppressing npm updates on Windows', async () => {
    const installs = CLAUDE_CODE.installs!

    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('npm')
    expect(
      installMethodOf(installs, 'C:\\Users\\alice\\.local\\bin\\claude.exe', {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('winget')

    const baseCtx = planContext({
      platform: 'win32',
      executables: ['C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe'],
    })

    for (const manager of ['npm', 'pnpm', 'bun', 'yarn'] as const) {
      expect(
        await updatePlan(installs, manager, {
          ...baseCtx,
          program: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd',
          npmPrefix: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        }),
      ).toBeNull()
    }

    const scriptUpdate = await updatePlan(installs, 'script', {
      ...baseCtx,
      program: 'C:\\Users\\alice\\.local\\bin\\claude.exe',
    })
    expect(scriptUpdate).toEqual({
      command: 'claude.exe update',
      run: { program: 'C:\\Users\\alice\\.local\\bin\\claude.exe', args: ['update'] },
    })

    const wingetUpdate = await updatePlan(installs, 'winget', {
      ...baseCtx,
      program:
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe',
    })
    expect(wingetUpdate).toEqual({
      command: 'winget upgrade --id Anthropic.ClaudeCode -e',
      run: {
        program: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe',
        args: ['upgrade', '--id', 'Anthropic.ClaudeCode', '-e', '--disable-interactivity'],
      },
    })

    const macNpmUpdate = await updatePlan(installs, 'npm', {
      ...planContext({ platform: 'darwin' }),
      program: '/opt/homebrew/bin/claude',
      npmPrefix: '/opt/homebrew',
    })
    expect(macNpmUpdate?.command).toBe(
      'npm install -g --prefix /opt/homebrew @anthropic-ai/claude-code@latest',
    )
  })
})

describe('ANTIGRAVITY install detection, selfUpdatePlan and updatePlan', () => {
  it('recognizes default and ~/.gemini/bin script installs across platforms', () => {
    const installs = ANTIGRAVITY.installs!

    expect(
      installMethodOf(installs, '/Users/alice/.local/bin/agy', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/Users/alice/.gemini/bin/agy', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, 'C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, 'C:\\Users\\alice\\.gemini\\bin\\agy.exe', {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/opt/custom/bin/agy', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBeNull()
  })

  it('builds agy self-update commands for standard and custom paths', async () => {
    const installs = ANTIGRAVITY.installs!

    const macScript = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'darwin' }),
      program: '/Users/alice/.local/bin/agy',
    })
    expect(macScript).toEqual({
      command: 'agy update',
      run: { program: '/Users/alice/.local/bin/agy', args: ['update'] },
    })

    const winScript = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'win32' }),
      program: 'C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe',
    })
    expect(winScript).toEqual({
      command: 'agy.exe update',
      run: { program: 'C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe', args: ['update'] },
    })

    expect(selfUpdatePlan(installs, '/opt/custom/bin/agy', 'darwin', true)).toEqual({
      command: '/opt/custom/bin/agy update',
      run: { program: '/opt/custom/bin/agy', args: ['update'] },
    })
    expect(selfUpdatePlan(installs, 'D:\\my tools\\agy.exe', 'win32', true)).toEqual({
      command: "& 'D:\\my tools\\agy.exe' update",
      run: { program: 'D:\\my tools\\agy.exe', args: ['update'] },
    })
  })

  it('keeps the manifest route for fresh Windows installs of ANTIGRAVITY', async () => {
    const plans = await installPlans(
      ANTIGRAVITY.installs!,
      planContext({ platform: 'win32', agentId: 'antigravity' }),
    )
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({
      id: 'script',
      available: true,
      run: null,
    })
    expect(plans[0]?.manifest?.spec).toBe(ANTIGRAVITY.installs?.manifestUpdate)
  })
})

describe('CLAUDE_CODE legacy ~/.claude/local classification (#5189)', () => {
  it('does not classify legacy ~/.claude/local npm trees or wrappers as script installs', () => {
    const installs = CLAUDE_CODE.installs!

    expect(
      installMethodOf(
        installs,
        '/Users/alice/.claude/local/node_modules/@anthropic-ai/claude-code/cli.js',
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).toBe('npm')
    expect(
      installMethodOf(installs, '/Users/alice/.claude/local/claude', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBeNull()
    expect(
      installMethodOf(installs, '/Users/alice/.local/share/claude/versions/2.1.345', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/Users/alice/.local/bin/claude', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
  })
})

describe('CODEX and PI native selfUpdate & managed install detection (#5191)', () => {
  it('uses codex update for standalone/script Codex installs and detects script paths', async () => {
    const installs = CODEX.installs!

    expect(
      installMethodOf(installs, '/Users/alice/.codex/packages/standalone/codex', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/Users/alice/.local/bin/codex', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('npm')

    const macScript = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'darwin' }),
      program: '/Users/alice/.local/bin/codex',
    })
    expect(macScript).toEqual({
      command: 'codex update',
      run: { program: '/Users/alice/.local/bin/codex', args: ['update'] },
    })
  })

  it('detects Pi managed ~/.pi/agent installs across platforms and updates via pi update --self', async () => {
    const installs = PI.installs!

    expect(
      installMethodOf(installs, '/Users/alice/.pi/agent/bin/pi', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        '/Users/alice/.pi/agent/install/releases/1.9.1/node_modules/@earendil-works/pi-coding-agent/dist/cli.js',
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).toBe('script')
    expect(
      installMethodOf(installs, '/Users/alice/.local/bin/pi', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\.pi\\agent\\install\\releases\\1.9.1\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('script')
    expect(
      installMethodOf(
        installs,
        '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js',
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).toBe('npm')
    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js',
        { platform: 'win32', home: 'C:\\Users\\alice' },
      ),
    ).toBe('npm')

    // Fresh installs still only offer npm (no interactive install script route).
    const freshPlans = await installPlans(
      installs,
      planContext({
        platform: 'darwin',
        agentId: 'pi',
        executables: ['/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(freshPlans.map((plan) => plan.id)).toEqual(['npm'])

    const macScript = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'darwin' }),
      program: '/Users/alice/.local/bin/pi',
    })
    expect(macScript).toEqual({
      command: 'pi update --self',
      run: { program: '/Users/alice/.local/bin/pi', args: ['update', '--self'] },
    })
  })
})

describe('KILO updates by install route (#9272)', () => {
  const installs = KILO.installs!
  const mac = { platform: 'darwin', home: '/Users/alice' } as const
  const windows = { platform: 'win32', home: 'C:\\Users\\alice' } as const

  it('tells its install routes apart, and guesses none for another folder', () => {
    const npmFile = 'node_modules/@kilocode/cli/bin/kilo'
    const methodOf = (file: string) => installMethodOf(installs, file, mac)
    expect(methodOf('/Users/alice/.kilo/bin/kilo')).toBe('script')
    expect(methodOf('/opt/homebrew/Cellar/kilo/7.10.0/bin/kilo')).toBe('brew')
    expect(methodOf(`/opt/homebrew/lib/${npmFile}`)).toBe('npm')
    expect(methodOf(`/Users/alice/Library/pnpm/global/5/${npmFile}`)).toBe('pnpm')
    expect(methodOf(`/Users/alice/.bun/install/global/${npmFile}`)).toBe('bun')
    expect(methodOf('/Users/alice/.local/bin/kilo')).toBeNull()
    expect(installMethodOf(installs, 'C:\\Users\\alice\\.kilo\\bin\\kilo.exe', windows)).toBe(
      'script',
    )
    expect(selfUpdatePlan(installs, '/Users/alice/.local/bin/kilo', 'darwin', true)).toBeNull()
  })

  it('upgrades a script install to the version found and a formula through brew', async () => {
    const program = '/Users/alice/.kilo/bin/kilo'
    const ctx = planContext({ platform: 'darwin', executables: ['/opt/homebrew/bin/brew'] })
    const script = await updatePlan(installs, 'script', { ...ctx, program, version: '7.10.1' })
    expect(script).toMatchObject({
      command: 'kilo upgrade 7.10.1 --method curl',
      run: { program, args: ['upgrade', '7.10.1', '--method', 'curl'] },
    })
    const brew = await updatePlan(installs, 'brew', { ...ctx, program })
    expect(brew?.run).toEqual({
      program: '/opt/homebrew/bin/brew',
      args: ['upgrade', 'Kilo-Org/tap/kilo'],
    })
  })

  it('reads a failure from the output, since kilo upgrade exits with 0', () => {
    const plan = selfUpdatePlan(installs, 'kilo', 'linux')!
    const failed = 'Upgrading...\nUpgrade failed\nUpgrade failed for curl (exit code 1).\nDone\n'
    expect(printedFailure(plan, failed)).toBe('Upgrade failed for curl (exit code 1)')
    expect(printedFailure(plan, 'Upgrading...\nUpgrade complete\nDone\n')).toBeNull()
  })
})

describe('CLAUDE_CODE update channel URLs and version-pinned selfUpdate (#6044)', () => {
  it('resolves latest and stable release URLs from Claude settings channel', () => {
    expect(claudeUpdateChannel({})).toBe('latest')
    expect(claudeUpdateChannel({ autoUpdatesChannel: 'latest' })).toBe('latest')
    expect(claudeUpdateChannel({ autoUpdatesChannel: 'stable' })).toBe('stable')
    expect(claudeUpdateChannel({ autoUpdatesChannel: 'unknown' })).toBe('latest')

    expect(claudeReleaseUrl('latest')).toBe(
      'https://downloads.claude.ai/claude-code-releases/latest',
    )
    expect(claudeReleaseUrl('stable')).toBe(
      'https://downloads.claude.ai/claude-code-releases/stable',
    )
    expect(CLAUDE_CODE.installs?.versionCheck?.urls('linux', 'x64')).toEqual([
      'https://downloads.claude.ai/claude-code-releases/latest',
    ])
    expect(CLAUDE_CODE.installs?.versionCheck?.urls('linux', 'x64', 'stable')).toEqual([
      'https://downloads.claude.ai/claude-code-releases/stable',
    ])
  })

  it('pins claude install <version> when a valid target version is supplied and ignores unsafe values', async () => {
    const installs = CLAUDE_CODE.installs!
    const linuxPinned = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'linux' }),
      program: '/home/alice/.local/bin/claude',
      version: '2.1.347',
    })
    expect(linuxPinned).toEqual({
      command: 'claude install 2.1.347',
      run: { program: '/home/alice/.local/bin/claude', args: ['install', '2.1.347'] },
    })

    const winPinned = await updatePlan(installs, 'script', {
      ...planContext({ platform: 'win32' }),
      program: 'C:\\Users\\alice\\.local\\bin\\claude.exe',
      version: '2.1.345',
    })
    expect(winPinned).toEqual({
      command: 'claude.exe install 2.1.345',
      run: { program: 'C:\\Users\\alice\\.local\\bin\\claude.exe', args: ['install', '2.1.345'] },
    })

    const customPinned = selfUpdatePlan(
      installs,
      '/opt/custom/bin/claude',
      'linux',
      true,
      '2.1.345',
    )
    expect(customPinned).toEqual({
      command: '/opt/custom/bin/claude install 2.1.345',
      run: { program: '/opt/custom/bin/claude', args: ['install', '2.1.345'] },
    })

    // Rejects non-semver strings and falls back safely to `claude update`.
    const unsafeFallback = selfUpdatePlan(
      installs,
      '/home/alice/.local/bin/claude',
      'linux',
      false,
      '2.1.347; rm -rf /',
    )
    expect(unsafeFallback).toEqual({
      command: 'claude update',
      run: { program: '/home/alice/.local/bin/claude', args: ['update'] },
    })
  })
})

describe('GROK installer, update command, and versionCheck channel consistency (#6133, #7375)', () => {
  it('uses unified install.ps1 on Windows and stable install.sh on Unix across installPlans, updatePlan, and installOffer', async () => {
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const winHome = 'C:\\Users\\alice'
    const winCtx = planContext({ platform: 'win32', agentId: 'grok', executables: [pwsh] })
    const installs = GROK.installs!

    const winInstall = await installPlans(installs, winCtx)
    expect(winInstall).toHaveLength(1)
    expect(winInstall[0]).toMatchObject({
      id: 'script',
      label: 'irm https://x.ai/cli/unified/install.ps1 | iex',
      command: 'irm https://x.ai/cli/unified/install.ps1 | iex',
      available: true,
      tool: pwsh,
    })
    const winInstallScript = winInstall[0]?.run?.args.at(-1) ?? ''
    expect(winInstallScript).toContain('https://x.ai/cli/unified/install.ps1')
    expect(winInstallScript).not.toContain('https://x.ai/cli/install.ps1')
    expect(winInstallScript).not.toContain('https://grok.com/')

    expect(
      installMethodOf(installs, `${winHome}\\.grok\\bin\\grok.exe`, {
        platform: 'win32',
        home: winHome,
      }),
    ).toBe('script')
    expect(
      routeFolder(winInstall[0]!, installs, {
        platform: 'win32',
        home: winHome,
        npmPrefix: null,
      }),
    ).toBe(`${winHome}\\.grok\\bin`)

    const winOffer = installOffer({
      def: GROK,
      platform: 'win32',
      home: winHome,
      root: winCtx.root,
      plans: winInstall,
      copy: null,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      uv: false,
      npm: null,
    })
    expect(winOffer.routes).toHaveLength(1)
    expect(winOffer.routes[0]).toMatchObject({
      id: 'script',
      command: 'irm https://x.ai/cli/unified/install.ps1 | iex',
      available: true,
      details: {
        source: { kind: 'vendor', url: 'https://x.ai/cli/unified/install.ps1' },
        folder: `${winHome}\\.grok\\bin`,
      },
    })

    const winUpdate = await updatePlan(installs, 'script', {
      ...winCtx,
      program: `${winHome}\\.grok\\bin\\grok.exe`,
    })
    expect(winUpdate?.command).toBe('irm https://x.ai/cli/unified/install.ps1 | iex')
    expect(winUpdate?.run?.program).toBe(pwsh)
    const winUpdateScript = winUpdate?.run?.args.at(-1) ?? ''
    expect(winUpdateScript).toContain('https://x.ai/cli/unified/install.ps1')
    expect(winUpdateScript).not.toContain('https://x.ai/cli/install.ps1')

    for (const platform of ['darwin', 'linux'] as const) {
      const unixHome = platform === 'darwin' ? '/Users/alice' : '/home/alice'
      const unixCtx = planContext({
        platform,
        agentId: 'grok',
        executables: ['/bin/bash', '/usr/bin/curl'],
      })
      const unixInstall = await installPlans(installs, unixCtx)
      expect(unixInstall).toHaveLength(1)
      expect(unixInstall[0]?.command).toBe('curl -fsSL https://x.ai/cli/install.sh | bash')
      const unixInstallScript = unixInstall[0]?.run?.args.at(-1) ?? ''
      expect(unixInstallScript).toContain('https://x.ai/cli/install.sh')
      expect(unixInstallScript).not.toContain('/cli/unified/')

      expect(
        installMethodOf(installs, `${unixHome}/.grok/bin/grok`, { platform, home: unixHome }),
      ).toBe('script')
      expect(
        routeFolder(unixInstall[0]!, installs, { platform, home: unixHome, npmPrefix: null }),
      ).toBe(`${unixHome}/.grok/bin`)

      const unixOffer = installOffer({
        def: GROK,
        platform,
        home: unixHome,
        root: unixCtx.root,
        plans: unixInstall,
        copy: null,
        node: { nodePath: null, nodeVersion: null, npmPath: null },
        uv: false,
        npm: null,
      })
      expect(unixOffer.routes[0]?.details.source).toEqual({
        kind: 'vendor',
        url: 'https://x.ai/cli/install.sh',
      })

      const unixUpdate = await updatePlan(installs, 'script', {
        ...unixCtx,
        program: `${unixHome}/.grok/bin/grok`,
      })
      expect(unixUpdate?.command).toBe('curl -fsSL https://x.ai/cli/install.sh | bash')
      expect(unixUpdate?.run?.args.at(-1)).toContain('https://x.ai/cli/install.sh')
    }
  })

  it('keeps versionCheck URLs aligned with the installer channel on Windows (unified) and POSIX (stable)', async () => {
    const installs = GROK.installs!
    const check = installs.versionCheck!

    for (const arch of ['x64', 'arm64'] as const) {
      const winUrls = check.urls('win32', arch)
      expect(winUrls).toEqual([
        'https://x.ai/cli/unified/latest-windows',
        'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest-windows',
      ])
      // Windows installer and version check must both point at the unified channel.
      expect(new URL(installs.scriptWin!).pathname).toBe('/cli/unified/install.ps1')
      expect(winUrls.every((url) => new URL(url).pathname.includes('/cli/unified/'))).toBe(true)
    }

    for (const platform of ['darwin', 'linux'] as const) {
      for (const arch of ['x64', 'arm64'] as const) {
        const unixUrls = check.urls(platform, arch)
        expect(unixUrls).toEqual([
          'https://x.ai/cli/stable',
          'https://storage.googleapis.com/grok-build-public-artifacts/cli/stable',
        ])
        expect(new URL(installs.script!).pathname).toBe('/cli/install.sh')
        expect(unixUrls.every((url) => !new URL(url).pathname.includes('/cli/unified/'))).toBe(true)
      }
    }

    expect(check.parse('2.0.21\r\n')).toBe('2.0.21')
    expect(check.parse('1.0.112\n')).toBe('1.0.112')

    const seenWin: string[] = []
    await expect(
      fetchProgramLatest({
        name: GROK.name,
        urls: check.urls('win32', 'x64'),
        parse: check.parse,
        timeoutMs: 5_000,
        fetch: async (input) => {
          const url = String(input)
          seenWin.push(url)
          if (seenWin.length === 1) return new Response('unavailable', { status: 503 })
          return new Response('2.0.25\n', { status: 200 })
        },
      }),
    ).resolves.toBe('2.0.25')
    expect(seenWin).toEqual([
      'https://x.ai/cli/unified/latest-windows',
      'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest-windows',
    ])

    const seenUnix: string[] = []
    await expect(
      fetchProgramLatest({
        name: GROK.name,
        urls: check.urls('linux', 'x64'),
        parse: check.parse,
        timeoutMs: 5_000,
        fetch: async (input) => {
          const url = String(input)
          seenUnix.push(url)
          return new Response('1.0.116\n', { status: 200 })
        },
      }),
    ).resolves.toBe('1.0.116')
    expect(seenUnix).toEqual(['https://x.ai/cli/stable'])
  })
})

describe('CODEX HTTP versionCheck (#6423)', () => {
  it('exposes official release channel and npm registry fallback URLs and parses both response shapes', () => {
    const check = CODEX.installs?.versionCheck
    expect(check?.urls('linux', 'x64')).toEqual([
      'https://releases.openai.com/codex/channels/latest',
      'https://registry.npmjs.org/@openai/codex/latest',
    ])
    expect(check?.parse('{"tag_name":"rust-v0.178.0","assets":[]}')).toBe('0.178.0')
    expect(check?.parse('{"version":"0.178.0","name":"@openai/codex"}')).toBe('0.178.0')
    expect(parseCodexReleaseVersion('{"tag_name":"v0.179.0"}')).toBe('0.179.0')
    expect(parseCodexReleaseVersion('{"tag_name":"invalid"}')).toBeNull()
    expect(parseCodexReleaseVersion('not-json')).toBeNull()
  })
})

describe('CODEX Windows install plans, hoisted packages, and app-managed bundles (#6413)', () => {
  it('prefers the official PowerShell installer before npm on Windows', async () => {
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const plans = await installPlans(
      CODEX.installs!,
      planContext({ platform: 'win32', agentId: 'codex', executables: [pwsh] }),
    )

    expect(plans.map((plan) => plan.id)).toEqual(['script', 'npm'])
    expect(plans[0]).toMatchObject({
      id: 'script',
      label: 'irm https://chatgpt.com/codex/install.ps1 | iex',
      command: 'irm https://chatgpt.com/codex/install.ps1 | iex',
      available: true,
      tool: pwsh,
    })
    expect(plans[0]?.run?.args.at(-1)).toContain('https://chatgpt.com/codex/install.ps1')
    expect(plans[1]).toMatchObject({
      id: 'npm',
      command: "npm install -g '@openai/codex'",
      available: true,
    })
  })

  it('recognizes Windows standalone realpaths and nested or hoisted npm/pnpm/yarn/bun platform packages', () => {
    const installs = CODEX.installs!
    const winCtx = { platform: 'win32' as const, home: 'C:\\Users\\alice' }

    expect(
      installMethodOf(
        installs,
        'C:\\Users\\alice\\.codex\\packages\\standalone\\releases\\0.178.0-x86_64-pc-windows-msvc\\bin\\codex.exe',
        winCtx,
      ),
    ).toBe('script')

    const nestedNpm =
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
    expect(installMethodOf(installs, nestedNpm, winCtx)).toBe('npm')
    expect(packageGlobalInstallOf(installs, nestedNpm, 'win32')).toEqual({
      manager: 'npm',
      dir: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
    })

    const hoistedNpm =
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
    expect(installMethodOf(installs, hoistedNpm, winCtx)).toBe('npm')
    expect(packageGlobalInstallOf(installs, hoistedNpm, 'win32')).toEqual({
      manager: 'npm',
      dir: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
    })

    const pnpmWin =
      'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@openai+codex@0.178.0-win32-x64\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
    expect(installMethodOf(installs, pnpmWin, winCtx)).toBe('pnpm')
    expect(packageGlobalInstallOf(installs, pnpmWin, 'win32')).toEqual({
      manager: 'pnpm',
      dir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
    })

    const bunWin =
      'C:\\Users\\alice\\.bun\\install\\global\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
    expect(installMethodOf(installs, bunWin, winCtx)).toBe('bun')

    const yarnWin =
      'C:\\Users\\alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe'
    expect(installMethodOf(installs, yarnWin, winCtx)).toBe('yarn')

    expect(
      installMethodOf(
        installs,
        'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
        winCtx,
      ),
    ).toBeNull()
  })

  it('distinguishes app-managed store/bundle binaries from standalone CLI paths', () => {
    expect(
      isAppManagedBinaryPath(
        'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
        'win32',
      ),
    ).toBe(true)
    expect(
      isAppManagedBinaryPath(
        '\\\\?\\C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
        'win32',
      ),
    ).toBe(true)
    expect(
      isAppManagedBinaryPath(
        'D:\\WindowsApps\\OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
        'win32',
      ),
    ).toBe(true)
    expect(
      isAppManagedBinaryPath(
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe',
        'win32',
      ),
    ).toBe(true)
    expect(
      isAppManagedBinaryPath(
        'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
        'win32',
      ),
    ).toBe(false)
    expect(
      isAppManagedBinaryPath(
        'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex\\codex.exe',
        'win32',
      ),
    ).toBe(false)
    expect(isAppManagedBinaryPath('D:\\tools\\codex.exe', 'win32')).toBe(false)

    expect(
      isAppManagedBinaryPath('/Applications/Codex.app/Contents/Resources/codex', 'darwin'),
    ).toBe(true)
    expect(
      isAppManagedBinaryPath(
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        'darwin',
      ),
    ).toBe(true)
    expect(isAppManagedBinaryPath('/Users/alice/.local/bin/codex', 'darwin')).toBe(false)
    expect(isAppManagedBinaryPath('/opt/custom/bin/codex', 'linux')).toBe(false)
  })
})

describe('Homebrew cask detection and updatePlan (#6829)', () => {
  it('extracts base and channel-variant cask tokens from /Caskroom/<cask>/', () => {
    const claudeInstalls = CLAUDE_CODE.installs!
    expect(
      brewCaskOf(claudeInstalls, '/opt/homebrew/Caskroom/claude-code/2.1.351/claude', 'darwin'),
    ).toBe('claude-code')
    expect(
      brewCaskOf(
        claudeInstalls,
        '/opt/homebrew/Caskroom/claude-code@latest/2.1.351/claude',
        'darwin',
      ),
    ).toBe('claude-code@latest')
    expect(
      brewCaskOf(claudeInstalls, '/usr/local/Caskroom/claude-code@latest/2.1.351/claude', 'darwin'),
    ).toBe('claude-code@latest')

    expect(
      installMethodOf(claudeInstalls, '/opt/homebrew/Caskroom/claude-code@latest/2.1.351/claude', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('brew')

    // Preserves tap prefix when declared on installs.brewCask.
    expect(
      brewCaskOf(
        { brewCask: 'vendor/tap/tool' },
        '/opt/homebrew/Caskroom/tool@beta/1.2.3/tool',
        'darwin',
      ),
    ).toBe('vendor/tap/tool@beta')

    // Rejects unrelated casks and malformed/flag-like variant suffixes.
    expect(
      brewCaskOf(
        CODEX.installs!,
        '/opt/homebrew/Caskroom/codex-app/1.0.0/Codex.app/Contents/Resources/codex',
        'darwin',
      ),
    ).toBeNull()
    expect(
      installMethodOf(
        CODEX.installs!,
        '/opt/homebrew/Caskroom/codex-app/1.0.0/Codex.app/Contents/Resources/codex',
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).toBeNull()
    expect(
      brewCaskOf(claudeInstalls, '/opt/homebrew/Caskroom/claude-code@--evil/1.0/claude', 'darwin'),
    ).toBeNull()
    expect(
      brewCaskOf(claudeInstalls, '/opt/homebrew/Caskroom/claude-code@/1.0/claude', 'darwin'),
    ).toBeNull()
    expect(
      brewCaskOf(claudeInstalls, 'C:\\Caskroom\\claude-code@latest\\2.1.351\\claude.exe', 'win32'),
    ).toBeNull()
  })

  it('uses the detected cask token in brew upgrade commands', async () => {
    const plan = await updatePlan(CLAUDE_CODE.installs!, 'brew', {
      ...planContext({
        platform: 'darwin',
        executables: ['/opt/homebrew/bin/brew'],
      }),
      program: '/opt/homebrew/bin/claude',
      brewCask: 'claude-code@latest',
    })
    expect(plan).toEqual({
      command: 'brew upgrade --cask claude-code@latest',
      run: {
        program: '/opt/homebrew/bin/brew',
        args: ['upgrade', '--cask', 'claude-code@latest'],
      },
    })

    const fallbackPlan = await updatePlan(CLAUDE_CODE.installs!, 'brew', {
      ...planContext({
        platform: 'darwin',
        executables: ['/opt/homebrew/bin/brew'],
      }),
      program: '/opt/homebrew/bin/claude',
    })
    expect(fallbackPlan).toEqual({
      command: 'brew upgrade --cask claude-code',
      run: {
        program: '/opt/homebrew/bin/brew',
        args: ['upgrade', '--cask', 'claude-code'],
      },
    })
  })
})

describe('pnpm 12 global install detection across Linux, macOS, and Windows (#7053)', () => {
  const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'

  it('parses pnpm 12 POSIX shell shims with # cmd-shim-target= and $basedir_abs across native and JS CLIs', () => {
    const linuxShim = '/home/alice/.local/share/pnpm/bin/opencode'
    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const pnpm12NativeShim = [
      '#!/bin/sh',
      'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
      'basedir="$basedir_abs"',
      'basedir_win="$basedir"',
      `export NODE_PATH='/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/.pnpm/node_modules'`,
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      'exit $?',
      `# cmd-shim-target=${linuxTarget}`,
      '',
    ].join('\n')

    expect(shellShimTarget(pnpm12NativeShim, linuxShim)).toBe(linuxTarget)
    // Also works when `# cmd-shim-target=` trailer is absent (relies on `$basedir_abs` single-quoted path).
    const withoutMarker = pnpm12NativeShim.replace(`# cmd-shim-target=${linuxTarget}\n`, '')
    expect(shellShimTarget(withoutMarker, linuxShim)).toBe(linuxTarget)

    // macOS pnpm 12 layout under ~/Library/pnpm.
    const macShim = '/Users/alice/Library/pnpm/bin/opencode'
    const macTarget = `/Users/alice/Library/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const macNativeShim = [
      '#!/bin/sh',
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      'exit $?',
      `# cmd-shim-target=${macTarget}`,
    ].join('\n')
    expect(shellShimTarget(macNativeShim, macShim)).toBe(macTarget)

    // JS CLI shim (e.g. codex/gemini/claude/pi): must ignore "$basedir/node.exe" and "$basedir/node".
    const jsShimPath = '/home/alice/.local/share/pnpm/bin/codex'
    const jsTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@openai/codex/bin/codex.js`
    const pnpm12JsShimWithoutMarker = [
      '#!/bin/sh',
      'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
      `  exec "$basedir/node.exe"  "$basedir_win"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'elif [ -x "$basedir/node" ]; then',
      `  exec "$basedir/node"  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'else',
      `  exec node  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
      'fi',
    ].join('\n')
    expect(shellShimTarget(pnpm12JsShimWithoutMarker, jsShimPath)).toBe(jsTarget)

    // Shell-script target shim (`#!/bin/sh` runtime): must ignore "$basedir//bin/sh.exe" and "$basedir//bin/sh".
    const shRuntimeShim = [
      '#!/bin/sh',
      'if [ -n "$exe" ] && [ -x "$basedir//bin/sh.exe" ]; then',
      `  exec "$basedir//bin/sh.exe"  "$basedir_win"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode' "$@"`,
      'elif [ -x "$basedir//bin/sh" ]; then',
      `  exec "$basedir//bin/sh"  "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode' "$@"`,
      'fi',
    ].join('\n')
    expect(shellShimTarget(shRuntimeShim, linuxShim)).toBe(
      `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode`,
    )

    // Relocatable shim: relative `# cmd-shim-target=` and relative `export NODE_PATH=`.
    const relocatableShim = [
      '#!/bin/sh',
      `export NODE_PATH="$basedir_abs"/'../global/v11/${hash}/node_modules/.pnpm/node_modules'`,
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
      `# cmd-shim-target=../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
    ].join('\n')
    expect(shellShimTarget(relocatableShim, linuxShim)).toBe(linuxTarget)

    // Paths containing spaces and single quotes (shell-escaped as '\'' in exec lines).
    const quotedShim = "/Users/alice/pnpm's home/bin/my-cli"
    const quotedTarget = `/Users/alice/pnpm's home/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode's.exe`
    const quotedShimText = [
      '#!/bin/sh',
      `exec node  "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode'\\''s.exe' "$@"`,
    ].join('\n')
    expect(shellShimTarget(quotedShimText, quotedShim)).toBe(quotedTarget)

    // Earlier pnpm 12 double-quoted "$basedir_abs/..." and legacy pnpm 10 "$basedir/..." shims.
    const doubleQuotedAbs = [
      '#!/bin/sh',
      `exec "$basedir_abs/../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe" "$@"`,
    ].join('\n')
    expect(shellShimTarget(doubleQuotedAbs, linuxShim)).toBe(linuxTarget)

    const legacyPnpm10 = [
      '#!/bin/sh',
      'if [ -x "$basedir/node" ]; then',
      '  exec "$basedir/node"  "$basedir/global/5/node_modules/@opencode/cli/bin/opencode" "$@"',
      'else',
      '  exec node  "$basedir/global/5/node_modules/@opencode/cli/bin/opencode" "$@"',
      'fi',
    ].join('\n')
    expect(shellShimTarget(legacyPnpm10, '/home/alice/.local/share/pnpm/opencode')).toBe(
      '/home/alice/.local/share/pnpm/global/5/node_modules/@opencode/cli/bin/opencode',
    )

    // Windows-generated pnpm 12 sh shim opened from WSL: skips `C:/...` marker and resolves `$basedir_abs`.
    const wslShim = '/mnt/c/Users/alice/AppData/Local/pnpm/bin/opencode'
    const winHostShShim = [
      '#!/bin/sh\r',
      `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"\r`,
      `# cmd-shim-target=C:/Users/alice/AppData/Local/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe\r`,
    ].join('\n')
    expect(shellShimTarget(winHostShShim, wslShim)).toBe(
      `/mnt/c/Users/alice/AppData/Local/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
    )

    // Cross-mount absolute exec target with `# cmd-shim-target=`.
    const absTarget = `/mnt/data/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const crossMountShim = [
      '#!/bin/sh',
      `exec '${absTarget}'  "$@"`,
      `# cmd-shim-target=${absTarget}`,
    ].join('\n')
    expect(shellShimTarget(crossMountShim, linuxShim)).toBe(absTarget)

    // Context-aware legacy shims: installed target resolves, virtual `pkg:` target returns null.
    const virtualContextShim = [
      '#!/bin/sh',
      '# pnpm-shim-style=context-aware',
      'exec "$basedir/.pnpm-shim-v1" --shim opencode "$0" "pkg:@opencode/cli" -- "$@"',
      '# cmd-shim-target=pkg:@opencode/cli',
    ].join('\n')
    expect(shellShimTarget(virtualContextShim, linuxShim)).toBeNull()

    const installedContextShim = [
      '#!/bin/sh',
      '# pnpm-shim-style=context-aware',
      `exec "$basedir/.pnpm-shim-v1" --shim opencode "$0" "${linuxTarget}" -- "$@"`,
      `# cmd-shim-target=${linuxTarget}`,
    ].join('\n')
    expect(shellShimTarget(installedContextShim, linuxShim)).toBe(linuxTarget)

    // Custom wrapper scripts and NODE_PATH-only `$basedir_abs` references must return null.
    expect(
      shellShimTarget(
        [
          '#!/bin/sh',
          `export NODE_PATH="$basedir_abs"/'../global/v11/${hash}/node_modules/.pnpm/node_modules'`,
          'exec /opt/custom/opencode "$@"',
        ].join('\n'),
        linuxShim,
      ),
    ).toBeNull()
    expect(
      shellShimTarget('#!/usr/bin/env bash\nexec /opt/custom/opencode "$@"\n', linuxShim),
    ).toBeNull()
  })

  it('decodes pnpm 12 native shim sidecar paths and payloads across POSIX and Windows', () => {
    const linuxBin = '/home/alice/.local/share/pnpm/bin/opencode'
    expect(pnpmNativeShimSidecars(linuxBin, 'linux')).toEqual({
      targetSidecar: '/home/alice/.local/share/pnpm/bin/.pnpm-shim-v1-opencode-target',
      exeLinkRecord: null,
      cmdSibling: null,
    })

    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    expect(decodePnpmNativeShimTarget(Buffer.from(linuxTarget, 'utf8'), linuxBin, 'linux')).toBe(
      linuxTarget,
    )
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(
          `exe:../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
          'utf8',
        ),
        linuxBin,
        'linux',
      ),
    ).toBe(linuxTarget)
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(`rustup:/home/alice/.rustup\0${linuxTarget}`, 'utf8'),
        linuxBin,
        'linux',
      ),
    ).toBe(linuxTarget)
    expect(
      decodePnpmNativeShimTarget(Buffer.from('pkg:@opencode/cli', 'utf8'), linuxBin, 'linux'),
    ).toBeNull()
    expect(decodePnpmNativeShimTarget(Buffer.alloc(0), linuxBin, 'linux')).toBeNull()

    const winBin = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.exe'
    expect(pnpmNativeShimSidecars(winBin, 'win32')).toEqual({
      targetSidecar: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\.pnpm-shim-v1-opencode-target',
      exeLinkRecord: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\.pnpm-exe-link-v1-opencode',
      cmdSibling: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.cmd',
    })
    expect(
      pnpmNativeShimSidecars('C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.cmd', 'win32'),
    ).toBeNull()

    const winTarget = `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`
    expect(
      decodePnpmNativeShimTarget(
        Buffer.from(
          `exe:..\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`,
          'utf16le',
        ),
        winBin,
        'win32',
      ),
    ).toBe(winTarget)
    // Strips Rust Windows verbatim `\\?\` prefix so `--global-dir` stays clean.
    expect(
      decodePnpmNativeShimTarget(Buffer.from(`\\\\?\\${winTarget}`, 'utf16le'), winBin, 'win32'),
    ).toBe(winTarget)
    expect(
      decodePnpmNativeShimTarget(Buffer.from('pkg:@opencode/cli', 'utf16le'), winBin, 'win32'),
    ).toBeNull()
    // Rejects odd-byte buffers on Windows (invalid UTF-16LE).
    expect(decodePnpmNativeShimTarget(Buffer.from([0x61, 0x00, 0x62]), winBin, 'win32')).toBeNull()
  })

  it('detects pnpm 12 global layouts and generates update/uninstall plans on Linux, macOS, and Windows', async () => {
    const linuxTarget = `/home/alice/.local/share/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const linuxRealTarget =
      '/home/alice/.local/share/pnpm/global/v11/1cbb-18f31ded22b54aa8-0/node_modules/.pnpm/@opencode+cli@2.5.1/node_modules/@opencode/cli/bin/opencode.exe'
    const macTarget = `/Users/alice/Library/pnpm/global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const winTarget = `C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`
    const customLinuxTarget = `/opt/pnpm-pkgs/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`
    const customWinTarget = `D:\\pnpm-pkgs\\v11\\${hash}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`

    expect(
      installMethodOf(OPENCODE.installs!, linuxTarget, { platform: 'linux', home: '/home/alice' }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, linuxTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/home/alice/.local/share/pnpm/global',
    })
    expect(packageGlobalInstallOf(OPENCODE.installs!, linuxRealTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/home/alice/.local/share/pnpm/global',
    })

    expect(
      installMethodOf(OPENCODE.installs!, macTarget, { platform: 'darwin', home: '/Users/alice' }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, macTarget, 'darwin')).toEqual({
      manager: 'pnpm',
      dir: '/Users/alice/Library/pnpm/global',
    })

    expect(
      installMethodOf(OPENCODE.installs!, winTarget, {
        platform: 'win32',
        home: 'C:\\Users\\alice',
      }),
    ).toBe('pnpm')
    expect(packageGlobalInstallOf(OPENCODE.installs!, winTarget, 'win32')).toEqual({
      manager: 'pnpm',
      dir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
    })

    // Custom --global-dir whose folder name is not literally `global`.
    expect(packageGlobalInstallOf(OPENCODE.installs!, customLinuxTarget, 'linux')).toEqual({
      manager: 'pnpm',
      dir: '/opt/pnpm-pkgs',
    })
    expect(packageGlobalInstallOf(OPENCODE.installs!, customWinTarget, 'win32')).toEqual({
      manager: 'pnpm',
      dir: 'D:\\pnpm-pkgs',
    })

    // Local project under a folder named `v11/app` must NOT be misclassified as pnpm global.
    expect(
      globalInstallOf(
        '/work/v11/my-app/node_modules/.pnpm/@opencode+cli@2.5.1/node_modules/@opencode/cli/bin/opencode.exe',
        '@opencode/cli',
        'linux',
      ),
    ).toEqual({ manager: 'npm', dir: null })

    // Sibling CLIs installed globally via pnpm 12 (including inside ~/.local/bin).
    for (const [installs, pkg, relBin] of [
      [CODEX.installs!, '@openai/codex', 'bin/codex.js'],
      [CLAUDE_CODE.installs!, '@anthropic-ai/claude-code', 'cli.js'],
      [GEMINI.installs!, '@google/gemini-cli', 'dist/index.js'],
      [PI.installs!, '@earendil-works/pi-coding-agent', 'dist/cli.js'],
    ] as const) {
      const target = `/home/alice/.local/bin/global/v11/${hash}/node_modules/${pkg}/${relBin}`
      expect(installMethodOf(installs, target, { platform: 'linux', home: '/home/alice' })).toBe(
        'pnpm',
      )
      expect(packageGlobalInstallOf(installs, target, 'linux')).toEqual({
        manager: 'pnpm',
        dir: '/home/alice/.local/bin/global',
      })
    }

    // Update plans work both when pnpm is found on PATH and when only manual commands can be shown.
    const linuxUpdateWithPnpm = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...planContext({
        platform: 'linux',
        env: { PATH: '/home/alice/.local/share/pnpm:/usr/bin' },
        executables: ['/home/alice/.local/share/pnpm/pnpm'],
      }),
      program: '/home/alice/.local/share/pnpm/bin/opencode',
      globalDir: '/home/alice/.local/share/pnpm/global',
    })
    expect(linuxUpdateWithPnpm).toEqual({
      command: 'pnpm add -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli@latest',
      run: {
        program: '/home/alice/.local/share/pnpm/pnpm',
        args: [
          'add',
          '-g',
          '--global-dir',
          '/home/alice/.local/share/pnpm/global',
          '@opencode/cli@latest',
        ],
      },
    })

    const linuxUpdateManualOnly = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...planContext({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        executables: [],
      }),
      program: '/home/alice/.local/share/pnpm/bin/opencode',
      globalDir: '/home/alice/.local/share/pnpm/global',
    })
    expect(linuxUpdateManualOnly).toEqual({
      command: 'pnpm add -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli@latest',
      run: null,
    })

    const winUpdate = await updatePlan(OPENCODE.installs!, 'pnpm', {
      ...planContext({
        platform: 'win32',
        env: {
          PATH: 'C:\\Users\\alice\\AppData\\Local\\pnpm',
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
        },
        executables: ['C:\\Users\\alice\\AppData\\Local\\pnpm\\pnpm.exe'],
      }),
      program: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\bin\\opencode.exe',
      globalDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
    })
    expect(winUpdate).toEqual({
      command:
        "pnpm add -g --global-dir C:\\Users\\alice\\AppData\\Local\\pnpm\\global '@opencode/cli@latest'",
      run: {
        program: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\pnpm.exe',
        args: [
          'add',
          '-g',
          '--global-dir',
          'C:\\Users\\alice\\AppData\\Local\\pnpm\\global',
          '@opencode/cli@latest',
        ],
      },
    })

    expect(
      uninstallPlan('pnpm', '@opencode/cli', '/home/alice/.local/share/pnpm/global', 'linux'),
    ).toEqual({
      command: 'pnpm remove -g --global-dir /home/alice/.local/share/pnpm/global @opencode/cli',
      tool: 'pnpm',
      args: [
        'remove',
        '-g',
        '--global-dir',
        '/home/alice/.local/share/pnpm/global',
        '@opencode/cli',
      ],
    })
  })
})

describe("installs no package manager of Kettu's updates (#6633)", () => {
  it('names the manager of a program it has no command for', () => {
    const cases: [string, 'darwin' | 'linux' | 'win32', string | null][] = [
      ['/Users/alice/.volta/bin/codex', 'darwin', 'Volta'],
      ['C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\codex.exe', 'win32', 'Volta'],
      ['/home/alice/.local/share/mise/shims/codex', 'linux', 'mise'],
      ['/home/alice/.asdf/shims/codex', 'linux', 'asdf'],
      ['/nix/store/abc-codex/bin/codex', 'linux', 'Nix'],
      ['C:\\Users\\alice\\scoop\\shims\\codex.exe', 'win32', 'Scoop'],
      [
        '/opt/homebrew/Cellar/other/1.0/libexec/lib/node_modules/@openai/codex/x',
        'darwin',
        'Homebrew',
      ],
      // npm's own prefixes under a version manager's Node.js stay npm's.
      [
        '/home/alice/.local/share/mise/installs/node/24/lib/node_modules/@openai/codex/x',
        'linux',
        null,
      ],
      ['/Users/alice/.nvm/versions/node/v24/lib/node_modules/@openai/codex/x', 'darwin', null],
      ['/opt/homebrew/lib/node_modules/@openai/codex/x', 'darwin', null],
      ['/opt/homebrew/bin/codex', 'darwin', null],
    ]
    for (const [file, platform, name] of cases) {
      expect(otherManagerOf(CODEX.installs!, file, platform), file).toBe(name)
    }
  })

  it('takes no npm prefix from a nested tree on Windows', () => {
    const nested =
      'C:\\work\\app\\node_modules\\.pnpm\\@openai+codex@1.0.0\\node_modules\\@openai\\codex\\bin\\codex.js'
    expect(globalInstallOf(nested, '@openai/codex', 'win32')).toEqual({ manager: 'npm', dir: null })
    const roaming = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
    expect(
      globalInstallOf(
        `${roaming}\\node_modules\\@openai\\codex\\bin\\codex.js`,
        '@openai/codex',
        'win32',
      ),
    ).toEqual({ manager: 'npm', dir: roaming })
  })
})

describe('GitLab Duo registry resolution and bare binary plans', () => {
  it.each([
    ['darwin', 'arm64', './duo-darwin-arm64'],
    ['darwin', 'x64', './duo-darwin-x64-baseline'],
    ['linux', 'arm64', './duo-linux-arm64'],
    ['linux', 'x64', './duo-linux-x64'],
    ['win32', 'arm64', './duo-windows-arm64.exe'],
    ['win32', 'x64', './duo-windows-x64-baseline.exe'],
  ] as const)(
    'resolves bare executable target and archive plan for %s/%s',
    async (platform, arch, expectedCmd) => {
      const listed = registryRelease(BUNDLED.registry, GITLAB_DUO, platform, arch)
      expect(listed).toMatchObject({
        kind: 'archive',
        version: '10.11.0',
        entry: {
          cmd: expectedCmd,
          args: ['acp'],
          bare: true,
        },
      })
      if ('reason' in listed || listed.kind !== 'archive') throw new Error('expected archive')
      expect(listed.entry.sha256).toMatch(/^[0-9a-f]{64}$/)

      const target = targetRelease(GITLAB_DUO, null, BUNDLED, platform, arch)
      expect(target).toEqual({ ...listed, source: 'bundled' })

      const plans = await installPlans(
        GITLAB_DUO.installs!,
        planContext({
          platform,
          agentId: 'gitlab-duo',
          archive: { version: listed.version, entry: listed.entry },
        }),
      )
      expect(plans).toHaveLength(1)
      expect(plans[0]).toMatchObject({
        id: 'archive',
        available: true,
        archive: {
          version: '10.11.0',
          cmd: expectedCmd,
          args: ['acp'],
          bare: true,
          folder:
            platform === 'win32'
              ? 'C:\\Users\\alice\\.kettu\\harnesses\\gitlab-duo\\10.11.0'
              : '/Users/alice/.kettu/harnesses/gitlab-duo/10.11.0',
        },
      })
    },
  )

  it('routes an archive-installed GitLab Duo binary through the per-session router', async () => {
    const dir = '/Users/alice/.kettu/harnesses/gitlab-duo/10.11.0'
    const binary = `${dir}/duo-darwin-arm64`
    const detected = await detectAgent(GITLAB_DUO, {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      binaryOverride: null,
      node: { nodePath: '/usr/local/bin/node', nodeVersion: '24.0.0', npmPath: null },
      adaptersDir: '/Users/alice/.kettu/harnesses',
      sessionRouterPath: '/app/session-router.mjs',
      versions: { wanted: '10.11.0' },
      installedArchives: async () => [
        {
          version: '10.11.0',
          dir,
          url: 'https://gitlab.example.com/duo-darwin-arm64',
          sha256: 'a'.repeat(64),
          cmd: './duo-darwin-arm64',
          args: ['acp'],
          bare: true,
          installedAt: 1,
        },
      ],
      isExecutable: async (file) => file === binary,
    })

    expect(detected.state).toBe('available')
    if (detected.state !== 'available') throw new Error('expected available')
    expect(detected.release).toEqual({ version: '10.11.0', dir })
    expect(detected.spec).toMatchObject({
      command: '/usr/local/bin/node',
      args: ['/app/session-router.mjs', '--folder-per-session', binary, 'acp'],
      program: binary,
      version: '10.11.0',
    })
  })
})

describe('Doubao CLI build matrix and global npm install plan', () => {
  it('allows only targets with native runtimes in @bytedance/doubao-cli', () => {
    expect(hasBuild(DOUBAO, 'darwin', 'arm64')).toBe(true)
    expect(hasBuild(DOUBAO, 'darwin', 'x64')).toBe(false)
    expect(hasBuild(DOUBAO, 'linux', 'arm64')).toBe(true)
    expect(hasBuild(DOUBAO, 'linux', 'x64')).toBe(true)
    expect(hasBuild(DOUBAO, 'win32', 'x64')).toBe(true)
    expect(hasBuild(DOUBAO, 'win32', 'arm64')).toBe(false)
  })

  it('installs globally through npm with scripts enabled and checks Node >=18', async () => {
    const plans = await installPlans(
      DOUBAO.installs!,
      planContext({ platform: 'darwin', agentId: 'doubao' }),
    )
    expect(plans).toHaveLength(1)
    expect(plans[0]?.id).toBe('npm')
    expect(plans[0]?.command).toBe('npm install -g @bytedance/doubao-cli')
    expect(plans[0]?.run?.args).not.toContain('--ignore-scripts')

    const offer = installOffer({
      def: DOUBAO,
      platform: 'darwin',
      home: '/Users/alice',
      root: '/Users/alice/.kettu/harnesses',
      plans,
      copy: null,
      node: {
        nodePath: '/usr/local/bin/node',
        nodeVersion: '20.0.0',
        npmPath: '/usr/local/bin/npm',
      },
      uv: false,
      npm: new Map([['prefix', '/usr/local']]),
    })
    expect(offer.routes).toHaveLength(1)
    expect(offer.routes[0]?.details.needs).toEqual([
      { kind: 'node', ok: true, minimum: '18', found: '20.0.0' },
      { kind: 'npm', ok: true },
    ])
  })
})

describe('ACP Registry migration for Muse Code, Autohand Code, and MiniMax Code', () => {
  it('follows the ACP Registry and ignores stale non-registry manifest recommendations', () => {
    expect(followsRegistry(MUSE)).toBe(true)
    expect(followsRegistry(AUTOHAND)).toBe(true)
    expect(followsRegistry(MINIMAX)).toBe(true)
    expect(BUNDLED.kettu.has('muse')).toBe(false)
    expect(BUNDLED.kettu.has('autohand')).toBe(false)

    // Muse Code: bare binary across all 6 platforms with SHA-256 and ./muse(./muse.exe).
    for (const [platform, arch, expectedCmd] of [
      ['darwin', 'arm64', './muse'],
      ['darwin', 'x64', './muse'],
      ['linux', 'arm64', './muse'],
      ['linux', 'x64', './muse'],
      ['win32', 'arm64', './muse.exe'],
      ['win32', 'x64', './muse.exe'],
    ] as const) {
      const release = registryRelease(BUNDLED.registry, MUSE, platform, arch)
      expect(release).toMatchObject({
        kind: 'archive',
        version: '1.5.5',
        entry: { cmd: expectedCmd, args: ['acp'], bare: true },
      })
      if ('entry' in release) expect(release.entry.sha256).toMatch(/^[0-9a-f]{64}$/)
    }

    const staleMuseRule = {
      kettu: '*',
      recommended: '1.5.5-R11585.1',
      broken: [],
      sha256: {},
    }
    expect(
      targetRelease(MUSE, BUNDLED.registry, BUNDLED, 'darwin', 'arm64', staleMuseRule),
    ).toMatchObject({
      kind: 'archive',
      version: '1.5.5',
      source: 'registry',
      entry: { cmd: './muse', args: ['acp'], bare: true },
    })

    // Autohand Code: native archive with SHA-256; ignores stale 0.2.1 adapter recommendation.
    const staleAutohandRule = {
      kettu: '*',
      recommended: '0.2.1',
      broken: [],
      sha256: {},
    }
    const autohandRelease = targetRelease(
      AUTOHAND,
      BUNDLED.registry,
      BUNDLED,
      'darwin',
      'arm64',
      staleAutohandRule,
    )
    expect(autohandRelease).toMatchObject({
      kind: 'archive',
      version: '0.9.16',
      source: 'registry',
      entry: { cmd: './autohand', args: ['--acp'] },
    })
    if (autohandRelease?.kind === 'archive') {
      expect(autohandRelease.entry.bare).toBeUndefined()
      expect(autohandRelease.entry.sha256).toMatch(/^[0-9a-f]{64}$/)
    }

    // MiniMax Code: @minimax-ai/code-acp package from ACP Registry.
    expect(targetRelease(MINIMAX, BUNDLED.registry, BUNDLED, 'darwin', 'arm64')).toEqual({
      kind: 'package',
      version: '0.9.2',
      source: 'registry',
    })
  })

  it('offers archive, brew and npm (never script) for Autohand Code and scopes Node need to npm', async () => {
    const release = targetRelease(AUTOHAND, BUNDLED.registry, BUNDLED, 'darwin', 'arm64')
    expect(release?.kind).toBe('archive')
    const archive =
      release?.kind === 'archive' ? { version: release.version, entry: release.entry } : null

    const plans = await installPlans(
      AUTOHAND.installs!,
      planContext({
        platform: 'darwin',
        agentId: 'autohand',
        archive,
        executables: ['/opt/homebrew/bin/brew', '/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(plans.map((plan) => plan.id)).toEqual(['archive', 'brew', 'npm'])
    expect(plans[0]?.archive?.folder).toBe('/Users/alice/.kettu/harnesses/autohand/0.9.16')
    expect(plans[1]?.command).toBe('brew install autohandai/code/autohand-code')
    expect(plans[2]?.command).toBe('npm install -g autohand-cli')

    const offer = installOffer({
      def: AUTOHAND,
      platform: 'darwin',
      home: '/Users/alice',
      root: '/Users/alice/.kettu/harnesses',
      plans,
      copy: null,
      node: {
        nodePath: '/opt/homebrew/bin/node',
        nodeVersion: '20.18.0',
        npmPath: '/opt/homebrew/bin/npm',
      },
      uv: false,
      npm: null,
    })
    expect(offer.routes.map((route) => route.id)).toEqual(['archive', 'brew', 'npm'])
    expect(offer.routes[0]?.details.source.kind).toBe('registry')
    expect(offer.routes[0]?.details.needs).toEqual([])
    expect(offer.routes[1]?.details.needs).toEqual([])
    expect(offer.routes[2]?.details.needs).toEqual([
      { kind: 'node', minimum: '22', found: '20.18.0', ok: false },
      { kind: 'npm', ok: true },
    ])

    expect(
      installMethodOf(
        AUTOHAND.installs!,
        '/opt/homebrew/Cellar/autohand-code/0.9.16/bin/autohand',
        {
          platform: 'darwin',
          home: '/Users/alice',
        },
      ),
    ).toBe('brew')
    expect(
      installMethodOf(
        AUTOHAND.installs!,
        '/opt/homebrew/lib/node_modules/autohand-cli/dist/index.js',
        {
          platform: 'darwin',
          home: '/Users/alice',
        },
      ),
    ).toBe('npm')
  })

  it('offers script and npm on Unix (npm only on Windows) and requires Node >=22.19.0 for copy and npm on MiniMax Code', async () => {
    const plans = await installPlans(
      MINIMAX.installs!,
      planContext({
        platform: 'darwin',
        agentId: 'minimax',
        executables: ['/bin/bash', '/usr/bin/curl'],
      }),
    )
    expect(plans.map((plan) => plan.id)).toEqual(['script', 'npm'])
    expect(plans[0]?.command).toBe(
      'curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash',
    )

    const winPlans = await installPlans(
      MINIMAX.installs!,
      planContext({ platform: 'win32', agentId: 'minimax' }),
    )
    expect(winPlans.map((plan) => plan.id)).toEqual(['npm'])

    const offer = installOffer({
      def: MINIMAX,
      platform: 'darwin',
      home: '/Users/alice',
      root: '/Users/alice/.kettu/harnesses',
      plans,
      copy: { version: '0.9.2', bytes: null },
      node: {
        nodePath: '/opt/homebrew/bin/node',
        nodeVersion: '22.18.0',
        npmPath: '/opt/homebrew/bin/npm',
      },
      uv: false,
      npm: null,
    })
    expect(offer.routes.map((route) => route.id)).toEqual(['copy', 'script', 'npm'])
    expect(offer.routes[0]?.details.what).toEqual({ kind: 'npm', name: '@minimax-ai/code-acp' })
    expect(offer.routes[0]?.details.needs).toEqual([
      { kind: 'node', minimum: '22.19.0', found: '22.18.0', ok: false },
      { kind: 'npm', ok: true },
    ])
    expect(offer.routes[1]?.details.needs).toEqual([])
    expect(offer.routes[2]?.details.needs).toEqual([
      { kind: 'node', minimum: '22.19.0', found: '22.18.0', ok: false },
      { kind: 'npm', ok: true },
    ])

    expect(
      installMethodOf(MINIMAX.installs!, '/Users/alice/.minimax-code/bin/mcode', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('script')
    expect(
      installMethodOf(MINIMAX.installs!, '/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', {
        platform: 'darwin',
        home: '/Users/alice',
      }),
    ).toBe('npm')
    expect(
      installMethodOf(
        MINIMAX.installs!,
        '/opt/homebrew/lib/node_modules/@minimax-ai/code-acp/acp.js',
        { platform: 'darwin', home: '/Users/alice' },
      ),
    ).toBeNull()
  })
})
