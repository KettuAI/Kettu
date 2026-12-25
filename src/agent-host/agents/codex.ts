import { CODEX_OPTIONS_FRESHNESS } from '../agent-manager/options-freshness'
import { parseJsonVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'
import { CONFIG_VARIABLES } from '@shared/settings'
import { CODEX_PLATFORM_PACKAGES } from '../codex-binary'
import { CODEX_CLI } from '../installed-cli'
import { normalizeVersion } from '../versions'

const CODEX_VERSION_URLS = [
  'https://releases.openai.com/codex/channels/latest',
  'https://registry.npmjs.org/@openai/codex/latest',
] as const

/** Extracts the Codex release version from OpenAI's channel metadata or npm registry JSON. */
export function parseCodexReleaseVersion(body: string): string | null {
  const direct = parseJsonVersion(body, ['version'])
  if (direct) return direct
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const tag = (parsed as Record<string, unknown>).tag_name
  if (typeof tag !== 'string') return null
  return normalizeVersion(tag.trim().replace(/^rust-v/i, ''))
}

// Only the user's own `codex` runs, as `codex app-server`; Kettu installs nothing for it.
export const CODEX: AgentDefinition = {
  id: 'codex',
  name: 'Codex',
  registryId: 'codex-acp',
  protocol: 'codex-app-server',
  launch: { kind: 'binary', command: 'codex', args: ['app-server'] },
  install: { hint: 'detect.hint.codex', url: 'https://developers.openai.com/codex/cli' },
  // The routes https://developers.openai.com/codex/cli lists, checked on 2026-10-31.
  installs: {
    script: 'https://chatgpt.com/codex/install.sh',
    scriptWin: 'https://chatgpt.com/codex/install.ps1',
    scriptShell: 'sh',
    scriptBin: ['.local', 'bin'],
    scriptHome: ['.codex', 'packages', 'standalone'],
    scriptHomeWin: ['AppData', 'Local', 'Programs', 'OpenAI', 'Codex', 'bin'],
    scriptExtraHomes: [
      ['.codex', 'packages', 'standalone'],
      ['.local', 'bin'],
    ],
    selfUpdate: ['update'],
    // The release channel the official install.sh reads, with npm registry JSON fallback when npm is absent.
    versionCheck: {
      urls: () => CODEX_VERSION_URLS,
      parse: parseCodexReleaseVersion,
    },
    brewCask: 'codex',
    npm: '@openai/codex',
    npmPlatformPackages: CODEX_PLATFORM_PACKAGES,
    order: ['script', 'brew', 'npm'],
  },
  reportsAccount: true,
  cli: CODEX_CLI,
  configVariable: CONFIG_VARIABLES.codex,
  mcpConfig: { project: '.codex/config.toml', listCommand: '/mcp' },
  // Codex lists each MCP server as a deferred namespace and loads its tools when the model asks.
  defersMcpTools: true,
  modelCatalogScope: 'agent',
  optionsFreshness: CODEX_OPTIONS_FRESHNESS,
  // No confirmed prices: the ranks follow the families' sizes, smallest first.
  modelNotes: [
    {
      match: ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-6-mini', 'gpt-5-mini', 'gpt-5-nano'],
      name: 'Luna and mini models',
      rank: 1,
      note: 'Small and fast; enough for mechanical steps.',
    },
    {
      match: ['gpt-5.6-terra'],
      name: 'Terra',
      rank: 2,
      note: 'Mid-size; fits routine coding.',
    },
    {
      match: ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-6'],
      name: 'Sol',
      rank: 3,
      note: 'Strong general coder; fits most building and reviewing.',
    },
    {
      match: ['gpt-6-astra', 'gpt-5.5-pro'],
      name: 'Astra',
      rank: 4,
      note: 'The strongest and slowest; keep it for the hardest steps.',
    },
  ],
}
