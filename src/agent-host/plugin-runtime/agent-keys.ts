// Where the agents Kettu runs keep keys: their sign-ins, and the settings files that hold an API
// key or a server's token just as often. And where they keep code they run by themselves. Which
// files those are comes from what the rest of Kettu reads for each agent, so an agent added there
// is covered here.

import path from 'node:path'
import { HARNESS_IDS } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { configLocations } from '../agent-details'
import { mcpConfigPaths } from '../marketplace/mcp-config-paths'

type GetVariable = (name: string) => string | undefined

/** The folders of agents below the home folder, besides the ones the catalog names. */
const HOME_FOLDERS: readonly string[] = [
  '.claude',
  '.codex',
  '.gemini',
  '.cursor',
  '.pi',
  '.zcode',
  '.minion',
  '.minimax',
  '.qwen',
  '.kimi',
  '.cline',
  '.dimcode',
  '.dirac',
  '.snowflake',
  '.config/opencode',
  '.config/kilo',
  '.config/glm-acp-agent',
  '.gitlab',
  '.local/state/gitlab',
]

/** The folders agents have in the user's data folder, with a sign-in beside their sessions. */
const DATA_FOLDERS: readonly string[] = [
  'opencode',
  'kilo',
  'deveco',
  'devin',
  'doubao_cli',
  'amp',
  'goose',
  'kiro-cli',
  'amazon-q',
]
const WINDOWS_DATA_FOLDERS: readonly string[] = ['Cursor']

const SIGN_IN_FILES: readonly string[] = [
  '.credentials.json',
  '.credentials.yaml',
  'credentials.json',
  'credentials.yaml',
  'credentials.toml',
  'mcp_credentials.json',
  'gemini-credentials.json',
  'auth.json',
  'mcp-auth.json',
  'auth-state.json',
  'acp-auth-state.json',
  'local-runtime.auth.json',
  'auth.dpapi',
  'auth.encrypted',
  'auth.v2.file',
  'auth.v2.key',
  'oauth_creds.json',
  'google_accounts.json',
  'mcp-oauth-tokens.json',
  'mcp-oauth-tokens-v2.json',
  'antigravity-oauth-token',
  'antigravity-unified-session',
  'jetski-standalone-oauth-token',
  'secrets.json',
  'secrets.yaml',
  'storage.json',
  'data.sqlite3',
  'agent.db',
  '.claude.json',
  '.env',
]
const SIGN_IN_FOLDERS: ReadonlySet<string> = new Set([
  '.auth',
  'credentials',
  'antigravity-browser-profile',
])

/** Settings files besides the ones Kettu itself names for an agent. */
const MORE_SETTINGS: readonly string[] = [
  'settings.json',
  'settings.local.json',
  'settings.yaml',
  'settings.toml',
  'config.json',
  'config.toml',
  'config.yaml',
  'config.yml',
  'models.json',
  'models-store.json',
  'providers.json',
  'provider.json',
  'opencode.json',
  'opencode.jsonc',
  'kilo.json',
  'kilo.jsonc',
  'mcp.json',
  '.mcp.json',
  'cli.json',
  // What a command may do without asking, and in which folders an agent does what they say.
  'permissions.json',
  'sandbox.json',
  'trustedFolders.json',
  'trusted_folders.toml',
  '.workspace-trusted',
  // What is run to prepare a worktree.
  'environment.json',
  'worktrees.json',
  '.env',
]

/** Below these a file is what the user or a plugin wrote for the agent, whatever its name. */
const CONTENT_FOLDERS: ReadonlySet<string> = new Set(['skills', 'skill', 'commands', 'command'])
/** What an agent runs when it starts or acts, or lets run without asking, wherever it is. */
const CODE: ReadonlySet<string> = new Set([
  'hooks',
  'hooks.json',
  'extensions',
  'plugins',
  'plugin',
  'tools',
  'tool',
  'policies',
  'environments',
])
/**
 * What makes the folder of a skill a plugin of the agent, below the folder of skills, and what the
 * agent then runs of it.
 */
const PLUGIN_IN_SKILL =
  /(?:^|\/)(?:\.[a-z]+-plugin(?:\/.*)?|hooks\/hooks\.json|monitors\/monitors\.json|\.?mcp\.json|\.lsp\.json)$/i
/** The commands an agent may run without asking; rules that are text end otherwise. */
const COMMAND_RULES = /\.rules$/i
/** Some agents keep their worktrees in their own folder: the user's code. */
export const WORKTREES_FOLDER = 'worktrees'

/** A name of the list, or a copy of it such as `settings.json.bak`. */
const oneOf = (names: Iterable<string>): RegExp =>
  new RegExp(
    `^(?:${[...names].map((name) => name.replace(/[.]/g, '\\.')).join('|')})(?:[^a-z0-9].*)?$`,
    'i',
  )

const SIGN_INS = oneOf(SIGN_IN_FILES)
const SETTINGS = oneOf(settingsNames())

export interface AgentKeys {
  /** The agents' folders, in which `keepsKeys` says what is closed. */
  folders: string[]
  /** Their settings files, wherever a variable put them. */
  files: string[]
}

/** The agents' folders and settings files, where the user's environment and the defaults put them. */
export function agentKeys(platform: Platform, home: string, variable: GetVariable): AgentKeys {
  const p = platform === 'win32' ? path.win32 : path.posix
  const below = (base: string, relative: string): string => p.join(base, ...relative.split('/'))
  const moved = (name: string): string[] => {
    const value = variable(name)?.trim()
    return value ? [p.resolve(home, value)] : []
  }
  const data = [
    below(home, '.local/share'),
    ...moved('XDG_DATA_HOME'),
    ...(platform === 'darwin' ? [below(home, 'Library/Application Support')] : []),
    ...(platform === 'win32'
      ? [
          below(home, 'AppData/Roaming'),
          below(home, 'AppData/Local'),
          ...moved('APPDATA'),
          ...moved('LOCALAPPDATA'),
        ]
      : []),
  ]
  const names = platform === 'win32' ? [...DATA_FOLDERS, ...WINDOWS_DATA_FOLDERS] : DATA_FOLDERS
  const folders = [
    ...HOME_FOLDERS.map((folder) => below(home, folder)),
    ...data.flatMap((base) => names.map((name) => p.join(base, name))),
  ]
  const files: string[] = []
  // The variables count where Kettu starts an agent, the defaults where the user does elsewhere.
  for (const read of [variable, () => undefined]) {
    for (const location of locations(platform, home, read)) {
      if (location.id === 'folder') folders.push(...location.candidates)
      else if (location.id === 'settings') files.push(...location.candidates)
    }
    files.push(...mcpFiles(platform, home, read))
  }
  return { folders: [...new Set(folders)], files: [...new Set(files)] }
}

/** Whether what these names lead to, from an agent's folder down, holds a key or a sign-in. */
export function keepsKeys(names: readonly string[]): boolean {
  if (names.includes(WORKTREES_FOLDER)) return false
  return names.some((name) => SIGN_IN_FOLDERS.has(name) || SIGN_INS.test(name)) || isSettings(names)
}

/** Whether what these names lead to, from an agent's folder down, is a file of its settings. */
export function isSettings(names: readonly string[]): boolean {
  if (names.includes(WORKTREES_FOLDER)) return false
  if (names.slice(0, -1).some((above) => CONTENT_FOLDERS.has(above))) return false
  const name = names.at(-1) ?? ''
  // A profile of Codex is `<name>.config.toml`.
  return SETTINGS.test(name) || /\.config\.toml$/i.test(name)
}

/** Whether what these names lead to, from an agent's folder down, is code the agent runs by itself. */
export function runsByItself(names: readonly string[]): boolean {
  const at = names.findIndex(
    (name) => name === WORKTREES_FOLDER || CONTENT_FOLDERS.has(name) || CODE.has(name),
  )
  const first = names[at]
  if (first === undefined) return COMMAND_RULES.test(names.at(-1) ?? '')
  if (first === 'skills' || first === 'skill') {
    return PLUGIN_IN_SKILL.test(names.slice(at + 1).join('/'))
  }
  return CODE.has(first)
}

function locations(platform: Platform, home: string, variable: GetVariable) {
  return HARNESS_IDS.flatMap((id) => configLocations(id, variable, home, platform))
}

function mcpFiles(platform: Platform, home: string, variable: GetVariable): string[] {
  const agents = HARNESS_IDS.map((id) => ({ id, harness: id, folder: null }))
  return mcpConfigPaths(platform, home, agents, [], variable).map((file) => file.path)
}

function settingsNames(): Set<string> {
  const names = new Set(MORE_SETTINGS)
  const none = (): undefined => undefined
  for (const location of locations('linux', '/', none)) {
    if (location.id !== 'settings') continue
    for (const file of location.candidates) names.add(path.posix.basename(file).toLowerCase())
  }
  for (const file of mcpFiles('linux', '/', none)) {
    names.add(path.posix.basename(file).toLowerCase())
  }
  return names
}
