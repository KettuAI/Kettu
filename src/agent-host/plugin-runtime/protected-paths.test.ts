import { link, mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { Env } from '../find-command'
import { tempFolder } from '../testing/temp'
import { testPlatform } from '../testing/plugin-parts'
import { ProtectedPaths } from './protected-paths'

// Not below `/home`, which macOS mounts on demand: each look there takes long.
const homeOf = (platform: Platform): string =>
  platform === 'win32' ? 'C:\\Users\\me' : platform === 'darwin' ? '/Users/me' : '/srv/me'

function guard(
  platform: Platform,
  {
    home = homeOf(platform),
    env = {},
    agents = [],
    projects = [],
  }: { home?: string; env?: Env; agents?: string[]; projects?: string[] } = {},
) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const at = (relative: string): string =>
    p.isAbsolute(relative) ? relative : p.join(home, ...relative.split('/'))
  const paths = new ProtectedPaths({
    platform,
    home,
    userDataPath: p.join(home, 'kettu-data'),
    env: () => env,
    agentFolders: () => agents,
    projectFolders: () => projects.map(at),
  })
  return {
    at,
    look: () => paths.look(),
    closes: async (relative: string, own?: string) =>
      (await paths.look()).closes(at(relative), own ?? null),
    starts: async (relative: string, reach: readonly string[] | null = null) =>
      (await paths.look()).starts(at(relative), reach?.map(at) ?? null),
    decides: async (relative: string, reach: readonly string[] | null = null) =>
      (await paths.look()).decides(at(relative), reach?.map(at) ?? null),
    holds: async (relative: string, reach: readonly string[] | null = null) =>
      (await paths.look()).holds(at(relative), reach?.map(at) ?? null),
    texts: async (relative: string, reach: readonly string[] | null = null) => {
      const found = await (await paths.look()).texts(at(relative), reach?.map(at) ?? null)
      return [...new Set(found.map(({ kind }) => kind))].join()
    },
  }
}

const platforms = ['darwin', 'linux', 'win32'] as const

describe('the keys of agents', () => {
  it.each(platforms)('closes their settings and sign-ins on %s', async (platform) => {
    const { closes } = guard(platform)
    for (const at of [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/settings.json.bak.1',
      '.claude/.credentials.json',
      '.codex/config.toml',
      '.codex/work.config.toml',
      '.codex/auth.json',
      '.gemini/.env',
      '.gemini/settings.json',
      '.gemini/antigravity-cli/settings.json',
      '.gemini/config/mcp_config.json',
      '.pi/agent/models.json',
      '.config/opencode/opencode.jsonc',
      '.config/kilo/kilo.json',
      '.local/share/opencode/auth.json',
      '.copilot/config.json',
      '.minimax/config.yaml',
      '.hermes/.env',
      '.hermes/config.yaml',
      '.omp/agent/config.yml',
      '.dsh/.credentials.yaml',
      '.kimi-code/credentials/kimi-code.json',
      '.cline/data/settings/providers.json',
      '.cursor/mcp.json',
      '.zcode/v2/provider_config.json',
    ]) {
      expect(await closes(at), at).toBe(true)
    }
    expect(await closes('.env')).toBe(true)
  })

  it.each(platforms)('leaves open what plugins count and manage on %s', async (platform) => {
    const { closes } = guard(platform)
    for (const at of [
      '.claude/CLAUDE.md',
      '.claude/projects/-app/1.jsonl',
      '.claude/projects/-app/memory/MEMORY.md',
      '.claude/skills/pdf/SKILL.md',
      '.claude/skills/pdf/config.json',
      '.claude/commands/ship.md',
      '.codex/AGENTS.md',
      '.codex/sessions/2026/12/rollout-1.jsonl',
      '.gemini/commands/config.toml',
      '.local/share/opencode/storage/session/1.json',
      // The user's code, in a worktree the agent made.
      '.codex/worktrees/1/app/config.json',
      // A project's own settings of the same names.
      'app/.claude/settings.json',
      'app/.codex/config.toml',
      'app/.env',
    ]) {
      expect(await closes(at), at).toBe(false)
    }
  })

  it('follows a folder or a file that a variable or the settings of Kettu moved', async () => {
    const { closes } = guard('linux', {
      env: { CODEX_HOME: '/data/codex', OPENCODE_CONFIG: '/data/keys/oc.json' },
      agents: ['/data/second-claude', '/srv'],
    })
    expect(await closes('/data/codex/config.toml')).toBe(true)
    expect(await closes('/data/keys/oc.json')).toBe(true)
    expect(await closes('/data/second-claude/settings.json')).toBe(true)
    // An agent's folder that holds the home folder would close every project's files.
    expect(await closes('app/settings.json')).toBe(false)
  })
})

describe("browsers' profiles", () => {
  it.each([
    [
      'darwin',
      [
        'Library/Application Support/Google/Chrome/Default/Cookies',
        'Library/Application Support/Chromium/Default/Cookies',
        'Library/Application Support/Microsoft Edge/Default/Cookies',
        'Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies',
        'Library/Application Support/Arc/User Data/Default/Cookies',
        'Library/Application Support/Vivaldi/Default/Cookies',
        'Library/Application Support/com.operasoftware.Opera/Cookies',
        'Library/Application Support/Firefox/Profiles/a.default/cookies.sqlite',
        'library/application support/firefox/profiles.ini',
        'Library/Safari/History.db',
        'Library/Cookies/Cookies.binarycookies',
        'Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies',
      ],
    ],
    [
      'linux',
      [
        '.config/google-chrome/Default/Cookies',
        '.config/chromium/Default/Cookies',
        '.config/microsoft-edge/Default/Cookies',
        '.config/BraveSoftware/Brave-Browser/Default/Cookies',
        '.config/vivaldi/Default/Cookies',
        '.config/opera/Default/Cookies',
        '.mozilla/firefox/a.default/cookies.sqlite',
        'snap/firefox/common/.mozilla/firefox/a.default/cookies.sqlite',
        '.var/app/org.mozilla.firefox/.mozilla/firefox/a.default/cookies.sqlite',
      ],
    ],
    [
      'win32',
      [
        'AppData/Local/Google/Chrome/User Data/Default/Network/Cookies',
        'AppData/Local/Chromium/User Data/Default/Network/Cookies',
        'AppData/Local/Microsoft/Edge/User Data/Default/Network/Cookies',
        'AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Network/Cookies',
        'AppData/Local/Vivaldi/User Data/Default/Network/Cookies',
        'AppData/Roaming/Opera Software/Opera Stable/Network/Cookies',
        'AppData/Roaming/Mozilla/Firefox/Profiles/a.default/cookies.sqlite',
        'appdata/roaming/mozilla/firefox/profiles.ini',
      ],
    ],
  ] as const)('are closed on %s', async (platform, files) => {
    const { closes } = guard(platform)
    for (const at of files) expect(await closes(at), at).toBe(true)
  })
})

describe('what starts programs by itself', () => {
  const SHELLS = [
    '.zshrc',
    '.zshrc.zwc',
    '.zshenv',
    '.zprofile',
    '.zlogin',
    '.bashrc',
    '.bash_profile',
    '.bash_login',
    '.profile',
    '.config/fish/conf.d/x.fish',
    '.gitconfig',
  ]
  it.each([
    [
      'darwin',
      [
        'Library/LaunchAgents/x.plist',
        'library/launchagents/x.plist',
        '/Library/LaunchAgents/x.plist',
        '/Library/LaunchDaemons/x.plist',
      ],
    ],
    [
      'linux',
      [
        '.config/autostart/x.desktop',
        '.config/systemd/user/x.service',
        '.local/share/systemd/user/x.service',
        '.config/environment.d/x.conf',
        '.config/powershell/profile.ps1',
      ],
    ],
    [
      'win32',
      [
        'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.cmd',
        'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\x.cmd',
        'Documents/PowerShell/Microsoft.PowerShell_profile.ps1',
        'Documents/WindowsPowerShell/profile.ps1',
        'documents/powershell/PROFILE.PS1',
      ],
    ],
  ] as const)('is open to reading and not to changes on %s', async (platform, files) => {
    const { starts, closes } = guard(platform)
    for (const at of [...SHELLS, ...files]) {
      expect(await starts(at), at).toBe(true)
      expect(await closes(at), at).toBe(false)
      // Also when the home folder itself is the project.
      expect(await starts(at, ['']), at).toBe(true)
    }
    for (const at of ['.config/app/x.json', 'dotfiles/.zshrc', 'app/.config/autostart/x', 'x']) {
      expect(await starts(at), at).toBe(false)
    }
  })

  it.each(platforms)(
    'is also the code an agent runs, not what it is told, on %s',
    async (platform) => {
      const { starts, closes } = guard(platform)
      for (const at of [
        '.claude/hooks/check.sh',
        '.claude/plugins/cache/x/skills/x/SKILL.md',
        '.cursor/hooks.json',
        '.gemini/config/hooks.json',
        '.gemini/extensions/x/index.js',
        '.pi/agent/extensions/x.ts',
        '.config/opencode/plugin/x.js',
        '.config/opencode/tool/x.ts',
        // Which commands run without asking.
        '.codex/rules/default.rules',
      ]) {
        expect(await starts(at), at).toBe(true)
        expect(await closes(at), at).toBe(false)
      }
      for (const at of [
        '.claude/skills/pdf/hooks/x.sh',
        '.claude/commands/plugins/ship.md',
        '.claude/agents/reviewer.md',
        '.claude/CLAUDE.md',
        '.claude/projects/-app/memory/MEMORY.md',
        '.codex/worktrees/1/app/plugins/x.ts',
        'app/plugins/x.ts',
      ]) {
        expect(await starts(at), at).toBe(false)
      }
    },
  )

  it('follows ZDOTDIR and XDG_CONFIG_HOME, but leaves a project of dotfiles open', async () => {
    const { starts } = guard('linux', {
      env: { ZDOTDIR: '/srv/me/dotfiles/zsh', XDG_CONFIG_HOME: '/data/config' },
    })
    for (const at of [
      'dotfiles/zsh/.zshrc',
      '/data/config/fish/config.fish',
      '/data/config/autostart/x.desktop',
      '/data/config/systemd/user/x.service',
    ]) {
      expect(await starts(at), at).toBe(true)
      expect(await starts(at, ['']), at).toBe(true)
    }
    expect(await starts('dotfiles/zsh/.zshrc', ['dotfiles'])).toBe(false)
    expect(await starts('.zshrc', ['dotfiles'])).toBe(true)
  })

  it('finds the Windows folders where variables put them', async () => {
    const { starts } = guard('win32', {
      env: { AppData: 'D:\\Roaming', ProgramData: 'D:\\All', OneDrive: 'D:\\One' },
    })
    for (const at of [
      'D:\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.cmd',
      'D:\\All\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.cmd',
      'D:\\One\\Documents\\PowerShell\\profile.ps1',
    ]) {
      expect(await starts(at), at).toBe(true)
    }
  })
})

describe('what an agent reads by itself in a project', () => {
  it.each(platforms)('is open to reading and not to changes on %s', async (platform) => {
    const { decides, closes } = guard(platform)
    for (const at of [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/hooks',
      '.claude/hooks/check.sh',
      '.claude/plugins/x/index.js',
      '.codex/config.toml',
      '.codex/work.config.toml',
      '.codex/hooks.json',
      '.codex/rules/default.rules',
      '.gemini/settings.json',
      '.gemini/.env',
      '.gemini/policies/x.toml',
      '.gemini/extensions/x/a.js',
      '.cursor/mcp.json',
      '.cursor/hooks.json',
      '.cursor/cli.json',
      '.cursor/worktrees.json',
      '.opencode/plugin/x.ts',
      '.opencode/opencode.jsonc',
      '.kilo/tool/x.ts',
      '.deveco/deveco.json',
      '.agents/hooks.json',
      '.agents/mcp_config.json',
      '.pi/settings.json',
      '.pi/extensions/x.ts',
      '.qwen/settings.json',
      '.factory/settings.json',
      '.qoder/settings.json',
      '.kiro/settings/mcp.json',
      '.kiro/settings/cli.json',
      '.kiro/hooks/x.json',
      '.trae/traecli.toml',
      '.grok/config.toml',
      '.cline/plugins/x.js',
      '.clinerules/hooks/x',
      '.github/hooks/x.json',
      // What makes a skill a plugin of the agent, and what is then run.
      '.claude/skills/kit/.claude-plugin/plugin.json',
      '.claude/skills/kit/hooks/hooks.json',
      '.claude/skills/kit/.mcp.json',
      '.github/copilot/settings.json',
      '.vscode/mcp.json',
      '.zed/settings.json',
      '.mcp.json',
      'opencode.json',
      'kilo.jsonc',
      'deveco.json',
      // An agent can be started in a folder of the project, and in a worktree.
      'packages/web/.claude/settings.json',
      '.claude/worktrees/1/.claude/settings.json',
      // Whether a disk tells these apart is not known from the platform.
      '.CLAUDE/Settings.JSON',
      '.claude/\u017fettings.json',
      '.Mcp.json',
    ]) {
      expect(await decides(`app/${at}`), at).toBe(true)
      expect(await decides(`app/${at}`, ['app']), at).toBe(true)
      expect(await closes(`app/${at}`), at).toBe(false)
    }
    for (const at of [
      '.claude',
      '.claude/CLAUDE.md',
      '.claude/skills/pdf/SKILL.md',
      '.claude/skills/pdf/config.json',
      '.claude/skills/pdf/hooks/x.sh',
      '.claude/commands/ship.md',
      '.claude/agents/reviewer.md',
      '.claude/rules/style.md',
      '.claude/worktrees/1/config.json',
      '.opencode/skill/pdf/config.json',
      '.cursor/rules/style.mdc',
      '.clinerules/style.md',
      '.codex/AGENTS.md',
      '.github/workflows/ci.yml',
      '.vscode/settings.json',
      '.env',
      'settings.json',
      'config.toml',
      'hooks/x.ts',
      'plugins/x.ts',
      'node_modules/x/.claude/settings.json',
    ]) {
      expect(await decides(`app/${at}`), at).toBe(false)
    }
  })

  it.skipIf(testPlatform === 'win32')(
    'is found where a link or a second name puts it',
    async () => {
      const home = await realpath(await tempFolder('kettu-decides-'))
      const put = async (at: string): Promise<void> => {
        await mkdir(path.dirname(path.join(home, at)), { recursive: true })
        await writeFile(path.join(home, at), 'x')
      }
      for (const at of [
        'app/config/claude/settings.json',
        'app/config/claude/notes.md',
        'app/config/servers.json',
        'app/config/open.json',
        'app/scripts/check.sh',
        'app/scripts/build/other.sh',
        'app/.codex/hooks/own.sh',
        'app/docs/a.md',
        'shared/gemini/settings.json',
      ]) {
        await put(at)
      }
      const app = (at: string): string => path.join(home, 'app', at)
      await symlink('config/claude', app('.claude'))
      await symlink('config/servers.json', app('.mcp.json'))
      await link(app('config/open.json'), app('opencode.json'))
      await symlink('../../scripts/check.sh', app('.codex/hooks/check.sh'))
      // Nothing is there yet.
      await symlink('config/later', app('.cursor'))
      await symlink('../shared/gemini', app('.gemini'))

      const { decides, holds } = guard(testPlatform, { home, projects: ['app'] })
      for (const reach of [['app'], null]) {
        for (const at of [
          'app/config/claude/settings.json',
          'app/config/claude/hooks/x.sh',
          'app/config/servers.json',
          'app/config/open.json',
          'app/scripts/check.sh',
          'app/config/later/mcp.json',
        ]) {
          expect(await decides(at, reach), at).toBe(true)
        }
        for (const at of ['app/config/claude/notes.md', 'app/scripts/build/other.sh', 'app/docs']) {
          expect(await decides(at, reach), at).toBe(false)
        }
        for (const at of ['app/config', 'app/config/claude', 'app/scripts', 'app/.codex']) {
          expect(await holds(at, reach), at).toBe('starts')
        }
        for (const at of ['app/docs', 'app/scripts/build']) {
          expect(await holds(at, reach), at).toBeNull()
        }
      }
      // Outside the project, by a path of its own.
      expect(await decides('shared/gemini/settings.json')).toBe(true)
      expect(await holds('shared')).toBe('starts')
      const stranger = guard(testPlatform, { home })
      expect(await stranger.decides('shared/gemini/settings.json')).toBe(false)
    },
  )
})

describe('the skills, commands and roles of agents', () => {
  it.each(platforms)('are found in a project and in the home folder on %s', async (platform) => {
    const second = platform === 'win32' ? 'D:\\second' : '/data/second'
    const { texts } = guard(platform, { env: { CODEX_HOME: 'moved' }, agents: [second] })
    for (const [at, kind] of [
      ['app/.claude/skills/pdf/SKILL.md', 'skill'],
      ['app/web/.claude/agents/a.md', 'role'],
      ['app/.CLAUDE/Commands/A.MD', 'command'],
      ['app/.claude/worktrees/1/.agents/skills/pdf/SKILL.md', 'skill'],
      ['app/.github/agents/a.agent.md', 'role'],
      ['app/.qoder/agents/a.md', 'role'],
      ['app/.kiro/agents/a.json', 'role'],
      ['app/.kilo/command/a.md', 'command'],
      ['app/.factory/droids/a.md', 'role'],
      ['app/.vibe/agents/a.toml', 'role'],
      ['app/.devin/skills/a/SKILL.md', 'skill'],
      ['app/.windsurf/workflows/a.md', 'command'],
      ['.claude/skills/pdf/SKILL.md', 'skill'],
      ['.config/opencode/agent/a.md', 'role'],
      ['.pi/agent/prompts/a.md', 'command'],
      ['.gemini/antigravity/global_workflows/a.md', 'command'],
      ['moved/prompts/a.md', 'command'],
      ['app/skills/pdf/SKILL.md', ''],
      ['app/opencode/agent/a.md', ''],
      ['app/.github/workflows/agents/a.md', ''],
      ['app/node_modules/x/.claude/skills/pdf/SKILL.md', ''],
      ['app/.claude/worktrees/1/skills/pdf/SKILL.md', ''],
    ] as const) {
      expect(await texts(at), at).toBe(kind)
    }
    const { join } = platform === 'win32' ? path.win32 : path.posix
    expect(await texts(join(second, 'commands', 'a.md'))).toBe('command')
  })

  it.skipIf(testPlatform === 'win32')('are found where a link puts them', async () => {
    const home = await realpath(await tempFolder('kettu-texts-'))
    const to = async (at: string, target: string): Promise<void> => {
      await mkdir(path.dirname(path.join(home, at)), { recursive: true })
      await symlink(target, path.join(home, at))
    }
    for (const at of ['app/shared/one', 'app/docs', 'app/roles', 'dotfiles/open/pdf']) {
      await mkdir(path.join(home, at), { recursive: true })
    }
    await writeFile(path.join(home, 'app/docs/ship.md'), 'x')
    await to('app/.claude/skills', '../shared')
    await to('app/.agents/skills/two', '../../later/two')
    await to('app/.opencode/skills/three/SKILL.md', '../../../docs/three.md')
    await to('app/.opencode/command/team/ship.md', '../../../docs/ship.md')
    await to('app/.github/agents', '../roles')
    await to('.config/opencode/skills', '../../dotfiles/open')
    const { texts } = guard(testPlatform, { home, projects: ['app', 'dotfiles'] })
    for (const [at, reach, kind] of [
      ['app/shared/one/SKILL.md', 'app', 'skill'],
      ['app/later/two/SKILL.md', 'app', 'skill'],
      ['app/docs/three.md', 'app', 'skill'],
      ['app/docs/ship.md', 'app', 'command'],
      ['app/roles/a.md', 'app', 'role'],
      ['dotfiles/open/pdf/SKILL.md', 'dotfiles', 'skill'],
      ['app/shared/one/notes.md', 'app', ''],
      ['app/docs/a.md', 'app', ''],
      ['dotfiles/other/SKILL.md', 'dotfiles', ''],
    ] as const) {
      expect(await texts(at, [reach]), at).toBe(kind)
      expect(await texts(at), at).toBe(kind)
    }
  })
})

describe('a folder with a second name', () => {
  async function user() {
    const home = await realpath(await tempFolder('kettu-closed-'))
    const put = async (at: string): Promise<void> => {
      await mkdir(path.dirname(path.join(home, at)), { recursive: true })
      await writeFile(path.join(home, at), 'key')
    }
    for (const at of [
      '.ssh/id_ed25519',
      '.netrc',
      '.codex/auth.json',
      '.codex/sessions/1.jsonl',
      '.config/gh/hosts.yml',
      '.config/app/x.json',
      '.zshrc',
      'app/a.txt',
    ]) {
      await put(at)
    }
    return home
  }

  async function check(home: string, second: string, platform: Platform) {
    const { look } = guard(platform, { home })
    const { closes, closesName, starts, holds } = await look().then((one) => ({
      closes: (at: string) => one.closes(path.join(second, at)),
      closesName: (at: string) => one.closesName(path.join(second, at)),
      starts: (at: string) => one.starts(path.join(second, at), null),
      holds: (at: string) => one.holds(path.join(second, at)),
    }))
    for (const at of ['.ssh/id_ed25519', '.netrc', '.codex/auth.json', '.config/gh/hosts.yml']) {
      expect(await closes(at), at).toBe(true)
      expect(await closesName(at), at).toBe(true)
    }
    // One that is not there yet has the name of the folder it would be in.
    for (const at of ['.npmrc', '.codex/config.toml', '.aws/credentials']) {
      expect(await closes(at), at).toBe(true)
    }
    for (const at of ['.codex/sessions/1.jsonl', '.config/app/x.json', 'app/a.txt']) {
      expect(await closes(at), at).toBe(false)
      expect(await closesName(at), at).toBe(false)
    }
    expect(await starts('.zshrc')).toBe(true)
    expect(await starts('.config/fish/config.fish')).toBe(true)
    for (const at of ['.config', '.codex', '']) expect(await holds(at), at).toBe('closed')
    expect(await holds('app')).toBeNull()
  }

  it.skipIf(testPlatform === 'win32')('is compared by which folder it is', async () => {
    const home = await user()
    // A link that is not resolved stands for a mount, whose names the system keeps apart too.
    const elsewhere = await realpath(await tempFolder('kettu-mount-'))
    const second = path.join(elsewhere, 'home')
    await symlink(home, second)
    await check(home, second, testPlatform)
    // Also one folder of it alone.
    await symlink(path.join(home, '.codex'), path.join(elsewhere, 'agent'))
    const one = await guard(testPlatform, { home }).look()
    expect(await one.closes(path.join(elsewhere, 'agent', 'auth.json'))).toBe(true)
    expect(await one.closes(path.join(elsewhere, 'agent', 'sessions', '1.jsonl'))).toBe(false)
  })

  it.skipIf(testPlatform !== 'darwin')('is found below the name of the disk on macOS', async () => {
    const home = await user()
    const second = path.join('/System/Volumes/Data', home)
    expect(await realpath(second)).toBe(second)
    // By the rules of a system without `/System/Volumes`, so that the inode alone finds it.
    await check(home, second, 'linux')

    const { closes } = guard('darwin', { home })
    expect(await closes(path.join(second, 'app/a.txt'))).toBe(true)
    // A project the user opened by that name works, and what is closed in it stays so.
    expect(await closes(path.join(second, 'app/a.txt'), path.join(second, 'app'))).toBe(false)
    expect(await closes(path.join(second, 'app/a.txt'), second)).toBe(false)
    expect(await closes(path.join(second, '.codex/auth.json'), second)).toBe(true)
  })

  it.skipIf(testPlatform === 'win32')('is found when the home folder is a link', async () => {
    const home = await user()
    const link = path.join(await realpath(await tempFolder('kettu-link-')), 'me')
    await symlink(home, link)
    const { look } = guard(testPlatform, { home: link })
    const one = await look()
    for (const at of ['.ssh/id_ed25519', '.codex/auth.json', '.aws/credentials']) {
      expect(await one.closes(path.join(home, at)), at).toBe(true)
    }
    expect(await one.starts(path.join(home, '.zshrc'), [home])).toBe(true)
    expect(await one.closes(path.join(home, '.kettu', 'worktrees', 'app', 'a.txt'))).toBe(false)
  })
})
