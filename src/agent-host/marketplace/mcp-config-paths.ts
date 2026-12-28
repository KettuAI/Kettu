import path from 'node:path'
import type { AgentId, HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { McpConfigFile } from './mcp-config'

interface AgentConfig {
  id: AgentId
  harness: HarnessId
  folder: string | null
}

export function mcpConfigPaths(
  platform: Platform,
  home: string,
  agents: readonly AgentConfig[],
  projects: readonly string[],
  getEnv: (key: string, agent?: AgentId) => string | undefined,
  agentOnly = false,
): McpConfigFile[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const files: McpConfigFile[] = []
  const userConfig = (key: string): string | undefined => {
    const value = getEnv(key)?.trim()
    return value ? p.resolve(home, value) : undefined
  }
  for (const { id: agentId, harness, folder } of agents) {
    const configured = (key: string): string | undefined => {
      const value = getEnv(key, agentId)?.trim()
      return value ? p.resolve(home, value) : undefined
    }
    const under = (fallback: string, variable?: string): string =>
      folder ?? (variable && configured(variable)) ?? p.join(home, fallback)
    const add = (file: string, layout: McpConfigFile['layout'] = 'standard', firstOf?: string) =>
      files.push({ path: file, agentId, layout, firstOf })
    switch (harness) {
      case 'claude-code':
        files.push({
          path: p.join(under('', 'CLAUDE_CONFIG_DIR'), '.claude.json'),
          agentId,
          layout: 'claude',
          projects,
        })
        break
      case 'codex':
        add(p.join(under('.codex', 'CODEX_HOME'), 'config.toml'), 'codex')
        break
      case 'opencode': {
        const dir =
          folder ??
          configured('OPENCODE_CONFIG_DIR') ??
          p.join(configured('XDG_CONFIG_HOME') ?? p.join(home, '.config'), 'opencode')
        const file = configured('OPENCODE_CONFIG')
        if (file) add(file, 'opencode')
        else {
          add(p.join(dir, 'opencode.json'), 'opencode')
          add(p.join(dir, 'opencode.jsonc'), 'opencode')
        }
        break
      }
      case 'deveco': {
        const config = p.join(configured('XDG_CONFIG_HOME') ?? p.join(home, '.config'), 'deveco')
        const moved = configured('DEVECO_CONFIG_DIR')
        const file = configured('DEVECO_CONFIG')
        for (const dir of [config, ...(moved ? [moved] : [])]) {
          add(p.join(dir, 'deveco.json'), 'opencode')
          add(p.join(dir, 'deveco.jsonc'), 'opencode')
        }
        if (file) add(file, 'opencode')
        break
      }
      case 'gemini':
        add(p.join(under('.gemini', 'GEMINI_CLI_HOME'), 'settings.json'))
        break
      case 'antigravity':
        add(
          p.join(
            folder ? p.join(folder, '.gemini') : p.join(home, '.gemini'),
            'config',
            'mcp_config.json',
          ),
        )
        break
      case 'pi':
        add(p.join(under('.pi/agent', 'PI_CODING_AGENT_DIR'), 'mcp.json'))
        break
      case 'deepseek': {
        const root = under('.dsh', 'DSH_HOME')
        add(p.join(root, 'cordis.patch.yml'), 'yaml')
        for (const profile of ['sdk', 'acp', 'cli']) {
          add(p.join(root, 'profiles', profile, 'cordis.patch.yml'), 'yaml')
        }
        break
      }
      case 'qwen':
        add(p.join(under('.qwen'), 'settings.json'))
        break
      case 'cursor':
        add(p.join(under('.cursor'), 'mcp.json'))
        break
      case 'copilot':
        add(p.join(under('.copilot', 'COPILOT_HOME'), 'mcp-config.json'))
        break
      case 'droid':
        add(p.join(under('.factory'), 'mcp.json'))
        break
      case 'kimi':
        add(p.join(under('.kimi', 'KIMI_HOME'), 'mcp.json'))
        break
      case 'qoder':
      case 'qoder-cn':
        add(p.join(under(harness === 'qoder' ? '.qoder' : '.qoder-cn'), 'settings.json'))
        break
      case 'codebuddy':
        for (const file of ['.mcp.json', 'mcp.json', '.codebuddy.json']) {
          add(p.join(under('.codebuddy', 'CODEBUDDY_CONFIG_DIR'), file), 'standard', agentId)
        }
        break
      case 'cline':
        add(
          configured('CLINE_MCP_SETTINGS_PATH') ??
            p.join(under('.cline'), 'data', 'settings', 'cline_mcp_settings.json'),
        )
        break
      case 'mistral-vibe':
        add(p.join(under('.vibe', 'VIBE_HOME'), 'config.toml'), 'codex')
        break
      case 'zcode': {
        const base = folder ?? configured('ZCODE_DATA_BASE_DIR') ?? home
        add(p.join(base, '.zcode', 'cli', 'config.json'), 'opencode')
        break
      }
      case 'kiro':
        add(p.join(under('.kiro', 'KIRO_HOME'), 'settings', 'mcp.json'))
        break
      case 'trae':
        add(p.join(under('.trae', 'TRAE_HOME'), 'traecli.toml'), 'codex')
        break
      case 'gitlab-duo': {
        const xdg = configured('XDG_CONFIG_HOME')
        const appData = platform === 'win32' ? configured('APPDATA') : undefined
        const dir = xdg
          ? p.join(xdg, 'gitlab', 'duo')
          : platform === 'win32'
            ? p.join(appData ?? p.join(home, 'AppData', 'Roaming'), 'GitLab', 'duo')
            : p.join(home, '.gitlab', 'duo')
        add(p.join(dir, 'mcp.json'))
        break
      }
    }
  }

  if (agentOnly) return files

  const config = userConfig('XDG_CONFIG_HOME') ?? p.join(home, '.config')
  const appData =
    platform === 'darwin'
      ? p.join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (userConfig('APPDATA') ?? p.join(home, 'AppData', 'Roaming'))
        : config
  const app = (name: string, file: string, layout: McpConfigFile['layout'] = 'standard') =>
    files.push({ app: name, path: file, layout })
  app('Claude Desktop', p.join(appData, 'Claude', 'claude_desktop_config.json'))
  app('Cursor', p.join(home, '.cursor', 'mcp.json'))
  app('VS Code', p.join(appData, 'Code', 'User', 'mcp.json'), 'vscode')
  app('VS Code Insiders', p.join(appData, 'Code - Insiders', 'User', 'mcp.json'), 'vscode')
  app(
    'GitHub Copilot',
    p.join(userConfig('COPILOT_HOME') ?? p.join(home, '.copilot'), 'mcp-config.json'),
  )
  app('Windsurf', p.join(home, '.codeium', 'windsurf', 'mcp_config.json'))
  app('Devin Desktop', p.join(platform === 'win32' ? appData : config, 'devin', 'mcp_config.json'))
  app('Zed', p.join(platform === 'win32' ? appData : config, 'zed', 'settings.json'), 'zed')

  for (const project of projects) files.push(...projectMcpConfigPaths(project, platform))
  return files
}

const DEVECO_PROJECT_FILES = [
  'deveco.json',
  'deveco.jsonc',
  '.deveco/deveco.json',
  '.deveco/deveco.jsonc',
]

const PROJECT_FILES: [string, McpConfigFile['layout'], string?][] = [
  ['.mcp.json', 'standard'],
  ['.codex/config.toml', 'codex'],
  ['.grok/config.toml', 'codex'],
  ['opencode.json', 'opencode'],
  ['opencode.jsonc', 'opencode'],
  ['kilo.json', 'opencode'],
  ['kilo.jsonc', 'opencode'],
  ...DEVECO_PROJECT_FILES.map((file): [string, 'opencode'] => [file, 'opencode']),
  ['.gemini/settings.json', 'standard'],
  ['.agents/mcp_config.json', 'standard'],
  ['.pi/mcp.json', 'standard'],
  ['.qwen/settings.json', 'standard'],
  ['.cursor/mcp.json', 'standard', 'Cursor'],
  ['.vscode/mcp.json', 'vscode', 'VS Code'],
  ['.factory/mcp.json', 'standard'],
  ['.qoder/settings.json', 'standard'],
  ['.kiro/settings/mcp.json', 'standard'],
  ['.trae/traecli.toml', 'codex'],
  ['.gitlab/duo/mcp.json', 'standard'],
  ['mcp.json', 'standard'],
  ['.zed/settings.json', 'zed', 'Zed'],
]

/** The MCP config files a project folder itself may hold, for each harness and app that reads one. */
export function projectMcpConfigPaths(project: string, platform: Platform): McpConfigFile[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  return PROJECT_FILES.map(([file, layout, name]) => ({
    path: p.join(project, file),
    layout,
    project,
    ...(name ? { app: name } : {}),
  }))
}

/**
 * The `.mcp.json` files Claude Code loads for `cwd`, ordered from farthest ancestor to `cwd` so
 * nearer declarations win when read in sequence.
 */
export function claudeProjectMcpPaths(cwd: string, platform: Platform): McpConfigFile[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const files: McpConfigFile[] = []
  let dir = p.resolve(cwd)
  for (;;) {
    files.push({ path: p.join(dir, '.mcp.json'), layout: 'standard', project: dir })
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return files.reverse()
}

/**
 * The `.codex/config.toml` files Codex loads for a trusted folder across `roots` (ordered from the
 * repository root down to `cwd`).
 */
export function codexProjectMcpPaths(
  roots: readonly string[],
  platform: Platform,
): McpConfigFile[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  return roots.map((root) => ({
    path: p.join(root, '.codex', 'config.toml'),
    layout: 'codex',
    project: root,
  }))
}

/**
 * The project MCP files `harness` itself starts servers from for a session in `cwd`, which it must
 * not start once Kettu runs them; none for a harness Kettu does not hold them for this way.
 */
export function harnessProjectMcpPaths(
  harness: HarnessId,
  cwd: string,
  platform: Platform,
): McpConfigFile[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const own = (file: string, layout: McpConfigFile['layout']): McpConfigFile => ({
    path: p.join(cwd, file),
    layout,
    project: cwd,
  })
  switch (harness) {
    case 'claude-code':
      return claudeProjectMcpPaths(cwd, platform)
    case 'codex':
      return [own('.codex/config.toml', 'codex')]
    case 'opencode':
      return [own('opencode.json', 'opencode'), own('opencode.jsonc', 'opencode')]
    case 'grok':
      // Read at the repository's root, which the caller passes as `cwd`.
      return [
        own('.mcp.json', 'standard'),
        own('.cursor/mcp.json', 'standard'),
        own('.grok/config.toml', 'codex'),
      ]
    case 'kilo':
      return ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'].map((file) =>
        own(file, 'opencode'),
      )
    case 'deveco':
      return DEVECO_PROJECT_FILES.map((file) => own(file, 'opencode'))
    case 'kiro':
      return [own('.kiro/settings/mcp.json', 'standard')]
    default:
      return []
  }
}
